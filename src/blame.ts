import * as vscode from "vscode";
import * as posix from "path/posix";
import { BlameCommit, BlameInfo, Git } from "./git";
import { toGitUri } from "./content";
import { Repository } from "./repository";
import { relativeDate } from "./history";

export interface BlameHost {
  findByPath(path: string): Repository | undefined;
  readonly gitClient: Git;
  /** Fires after a status refresh of any repository (HEAD may have moved). */
  readonly onDidChangeRepositoryStatus: vscode.Event<Repository>;
}

/** Files longer than this are not blamed automatically (one SSH command returns all lines). */
const MAX_LINES = 20000;
const OPEN_COMMIT = "ifsGit.blame.openCommit";
const COPY_HASH = "ifsGit.blame.copyHash";

interface Entry {
  key: string;
  info: Promise<BlameInfo | undefined>;
  result?: BlameInfo;
  /** Shifted locally after an edit; git has not blamed this text yet. */
  provisional?: boolean;
}

const UNCOMMITTED_HASH = "0".repeat(40);

/**
 * Blame for IFS stream files: who last changed the line with the cursor (at the end of the line,
 * details on hover) and, on demand, the author of every line ("IFS Git: Toggle File Blame").
 * VS Code's own Git blame works only for repositories of the built-in Git extension.
 *
 * Blame runs once per file version (one SSH command); moving the cursor uses the cached result.
 * Unsaved changes are blamed with `--contents -`, so line numbers match the editor.
 */
export class BlameController implements vscode.Disposable {
  private readonly lineType: vscode.TextEditorDecorationType;
  private readonly fileType: vscode.TextEditorDecorationType;
  /** Thin line above the first line of each block from a different commit. */
  private readonly separatorType: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly cache = new Map<string, Entry>();
  /** Documents (uri strings) with the file blame switched on. */
  private readonly fileBlame = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly host: BlameHost) {
    this.lineType = vscode.window.createTextEditorDecorationType({
      after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), fontStyle: "italic", margin: "0 0 0 3em" },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    this.fileType = vscode.window.createTextEditorDecorationType({
      before: { color: new vscode.ThemeColor("editorCodeLens.foreground"), margin: "0 1.5em 0 0" },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    this.separatorType = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderWidth: "1px 0 0 0",
      borderStyle: "solid",
      borderColor: new vscode.ThemeColor("editorIndentGuide.background1"),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    this.disposables.push(
      this.lineType,
      this.fileType,
      this.separatorType,
      vscode.window.onDidChangeActiveTextEditor(editor => {
        // VS Code drops an editor's decorations when its tab is hidden. Draw the cached blame at
        // once, so switching back to a file does not show it without blame first and then shift the code.
        if (editor) this.render(editor);
        this.schedule(50);
      }),
      vscode.window.onDidChangeTextEditorSelection(e => {
        if (e.textEditor === vscode.window.activeTextEditor) this.render(e.textEditor);
      }),
      vscode.workspace.onDidChangeTextDocument(e => {
        const editor = vscode.window.activeTextEditor;
        if (editor && e.document === editor.document && e.contentChanges.length > 0) {
          // Shift the previous result by the edit right away, so the blame stays in place
          // (removing it would move the code left and back), then blame the new text with git.
          this.shift(editor, e.contentChanges);
          this.schedule(1500);
        }
      }),
      vscode.workspace.onDidSaveTextDocument(() => this.schedule(300)),
      vscode.workspace.onDidCloseTextDocument(doc => {
        this.cache.delete(doc.uri.toString());
        this.fileBlame.delete(doc.uri.toString());
      }),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration("ifsGit.blame")) this.schedule(0);
      }),
      host.onDidChangeRepositoryStatus(repo => {
        const editor = vscode.window.activeTextEditor;
        if (editor && repo.contains(editor.document.uri.path)) this.schedule(300);
      }),
      vscode.commands.registerCommand("ifsGit.blame.toggleFile", () => this.toggleFile()),
      vscode.commands.registerCommand(OPEN_COMMIT, (args: OpenCommitArgs) => openCommit(args)),
      vscode.commands.registerCommand(COPY_HASH, (hash: string) => {
        if (hash) vscode.env.clipboard.writeText(hash);
      }),
    );
    this.schedule(0);
  }

  private get currentLineEnabled(): boolean {
    return vscode.workspace.getConfiguration("ifsGit").get<boolean>("blame.currentLine", true);
  }

  private schedule(delayMs: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.update().catch(() => undefined);
    }, delayMs);
  }

  private target(editor: vscode.TextEditor | undefined): { repo: Repository; path: string } | undefined {
    const doc = editor?.document;
    if (!doc || doc.uri.scheme !== "streamfile" || doc.lineCount > MAX_LINES) return undefined;
    const repo = this.host.findByPath(doc.uri.path);
    if (!repo || !repo.hasHead) return undefined;
    return { repo, path: repo.relativePath(doc.uri.path) };
  }

  private wanted(editor: vscode.TextEditor): boolean {
    return this.currentLineEnabled || this.fileBlame.has(editor.document.uri.toString());
  }

  /** Blame the active editor's file if its cached result is out of date, then draw. */
  async update(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const target = this.target(editor);
    if (!target || !this.wanted(editor)) {
      this.clear(editor);
      return;
    }
    const doc = editor.document;
    const id = doc.uri.toString();
    const key = this.keyFor(target.repo, doc);
    let entry = this.cache.get(id);
    if (!entry || entry.key !== key || entry.provisional) {
      const info = this.host.gitClient.blame(target.repo.root, target.path, doc.isDirty ? doc.getText() : undefined).catch(() => undefined);
      // Keep showing the shifted result for this text while git works, so nothing disappears.
      const keep = entry?.key === key ? entry.result : undefined;
      entry = { key, info, result: keep, provisional: !!keep };
      this.cache.set(id, entry);
    }
    const result = await entry.info;
    if (this.cache.get(id) !== entry) return; // superseded
    entry.result = result;
    entry.provisional = false;
    if (vscode.window.activeTextEditor === editor) this.render(editor);
  }

  /**
   * Identifies the text a blame result belongs to. The dirty flag is not part of it: VS Code
   * reports the first edit before the document becomes dirty, and saving changes no line.
   */
  private keyFor(repo: Repository, doc: vscode.TextDocument): string {
    return [repo.root, repo.status?.branch.oid ?? "", doc.version].join("|");
  }

  /** Apply an edit to the cached blame: replaced and inserted lines become uncommitted. */
  private shift(editor: vscode.TextEditor, changes: readonly vscode.TextDocumentContentChangeEvent[]) {
    const target = this.target(editor);
    const entry = this.cache.get(editor.document.uri.toString());
    if (!target || !entry?.result) {
      this.clear(editor);
      return;
    }
    const info = shiftBlame(entry.result, changes);
    this.cache.set(editor.document.uri.toString(), {
      key: this.keyFor(target.repo, editor.document), info: Promise.resolve(info), result: info, provisional: true,
    });
    this.render(editor);
  }

  private resultFor(editor: vscode.TextEditor): { repo: Repository; path: string; info: BlameInfo } | undefined {
    const target = this.target(editor);
    const entry = this.cache.get(editor.document.uri.toString());
    if (!target || !entry?.result) return undefined;
    // Only a result for the current text: after an edit, lines may have moved.
    if (entry.key !== this.keyFor(target.repo, editor.document)) return undefined;
    return { ...target, info: entry.result };
  }

  private render(editor: vscode.TextEditor) {
    const found = this.resultFor(editor);
    if (!found) {
      this.clear(editor);
      return;
    }
    const { repo, path, info } = found;
    const now = Date.now();

    const lineOptions: vscode.DecorationOptions[] = [];
    if (this.currentLineEnabled && editor.selections.length === 1) {
      const line = editor.selection.active.line;
      const commit = info.commits.get(info.lines[line] ?? "");
      if (commit && line < editor.document.lineCount) {
        const end = editor.document.lineAt(line).range.end;
        lineOptions.push({
          range: new vscode.Range(end, end),
          hoverMessage: blameHover(commit, repo.root, path, now),
          renderOptions: { after: { contentText: currentLineText(commit, now) } },
        });
      }
    }
    editor.setDecorations(this.lineType, lineOptions);

    const fileOptions: vscode.DecorationOptions[] = [];
    const separators: vscode.Range[] = [];
    if (this.fileBlame.has(editor.document.uri.toString())) {
      const lineCount = Math.min(editor.document.lineCount, info.lines.length);
      const labels = fileBlameLabels(info, now).slice(0, lineCount);
      // As wide as the longest label in this file, so the code moves no further than needed.
      const width = `${Math.max(1, ...labels.map(l => l.length))}ch`;
      for (let line = 0; line < lineCount; line++) {
        if (line > 0 && info.lines[line] !== info.lines[line - 1]) {
          separators.push(new vscode.Range(line, 0, line, 0));
        }
        const commit = info.commits.get(info.lines[line] ?? "");
        if (!commit) continue;
        const start = new vscode.Position(line, 0);
        fileOptions.push({
          range: new vscode.Range(start, start),
          hoverMessage: blameHover(commit, repo.root, path, now),
          // An empty label would not reserve the column; a no-break space keeps the code aligned.
          renderOptions: { before: { contentText: labels[line] || "\u00a0", width } },
        });
      }
    }
    editor.setDecorations(this.fileType, fileOptions);
    editor.setDecorations(this.separatorType, separators);
  }

  private clear(editor: vscode.TextEditor) {
    editor.setDecorations(this.lineType, []);
    editor.setDecorations(this.fileType, []);
    editor.setDecorations(this.separatorType, []);
  }

  private async toggleFile() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.target(editor)) {
      vscode.window.showInformationMessage("IFS Git: open a committed file from an IFS git repository to see its blame.");
      return;
    }
    const id = editor.document.uri.toString();
    if (this.fileBlame.has(id)) this.fileBlame.delete(id);
    else this.fileBlame.add(id);
    await this.update();
    if (this.fileBlame.has(id) && !this.resultFor(editor)) {
      vscode.window.showWarningMessage("IFS Git: git could not blame this file (see IFS Git: Show Git Output).");
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach(d => d.dispose());
  }
}

interface OpenCommitArgs {
  root: string;
  hash: string;
  path: string;
  previous?: { hash: string; path: string };
}

/** Changes made to the file by the commit (or the file as added by it). */
async function openCommit(args: OpenCommitArgs) {
  if (!args?.root || !args.hash) return;
  const name = posix.basename(args.path);
  const short = args.hash.substring(0, 8);
  const right = toGitUri(args.root, args.path, args.hash);
  if (!args.previous) {
    await vscode.commands.executeCommand("vscode.open", right);
    return;
  }
  const left = toGitUri(args.root, args.previous.path, args.previous.hash);
  await vscode.commands.executeCommand("vscode.diff", left, right, `${name} (${short})`);
}

/**
 * The blame of a document after edits, before git has blamed the new text: the lines an edit
 * changed or inserted are uncommitted, the others keep their commit and move with the text.
 * Each change's range refers to the text before the edits, so they are applied bottom-up.
 */
export function shiftBlame(info: BlameInfo, changes: readonly { range: { start: { line: number; character: number }; end: { line: number; character: number } }; text: string }[]): BlameInfo {
  const lines = [...info.lines];
  const sorted = [...changes].sort((a, b) => b.range.start.line - a.range.start.line);
  for (const change of sorted) {
    const { start, end } = change.range;
    const newLines = change.text.split("\n").length - 1;
    if (start.character === 0 && end.character === 0 && (change.text === "" || change.text.endsWith("\n"))) {
      // Whole lines inserted before / removed above line `end`: that line itself is unchanged.
      lines.splice(start.line, end.line - start.line, ...new Array<string>(newLines).fill(UNCOMMITTED_HASH));
    } else {
      lines.splice(start.line, end.line - start.line + 1, ...new Array<string>(newLines + 1).fill(UNCOMMITTED_HASH));
    }
  }
  const commits = new Map(info.commits);
  if (!commits.has(UNCOMMITTED_HASH)) {
    commits.set(UNCOMMITTED_HASH, {
      hash: UNCOMMITTED_HASH, author: "", authorMail: "", authorTime: Date.now() / 1000, summary: "", path: "", uncommitted: true,
    });
  }
  return { lines, commits };
}

/** Text at the end of the cursor line, as VS Code's own Git blame: "summary, Author (3 days ago)". */
export function currentLineText(commit: BlameCommit, now = Date.now()): string {
  if (commit.uncommitted) return "Uncommitted changes";
  return `${truncate(commit.summary, 60)}, ${commit.author} (${relativeDate(new Date(commit.authorTime * 1000).toISOString(), now)})`;
}

/**
 * Labels for the file blame column: "date author" on the first line of each block of lines
 * from the same commit, empty on the following lines of the block.
 */
export function fileBlameLabels(info: BlameInfo, now = Date.now()): string[] {
  const labels: string[] = [];
  let previous: string | undefined;
  for (const hash of info.lines) {
    if (hash === undefined || hash === previous) {
      labels.push("");
    } else {
      const c = info.commits.get(hash);
      labels.push(c ? fileBlameLabel(c, now) : "");
    }
    previous = hash;
  }
  return labels;
}

function fileBlameLabel(commit: BlameCommit, now: number): string {
  if (commit.uncommitted) return "Uncommitted changes";
  const date = new Date(commit.authorTime * 1000);
  const days = (now - date.getTime()) / 86400000;
  const when = days < 30 ? relativeDate(date.toISOString(), now) : date.toISOString().substring(0, 10);
  return truncate(`${when}  ${commit.author}`, 40);
}

function blameHover(commit: BlameCommit, root: string, path: string, now: number): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  const settings = `command:workbench.action.openSettings?${encodeURIComponent(JSON.stringify(["ifsGit.blame"]))}`;
  md.isTrusted = { enabledCommands: [OPEN_COMMIT, COPY_HASH, "workbench.action.openSettings"] };
  if (commit.uncommitted) {
    md.appendMarkdown(`$(git-commit) **Uncommitted changes**\n\n---\n\n[$(gear)](${settings} "Blame settings")`);
    return md;
  }
  // Same layout as the hover of VS Code's own Git blame
  const date = new Date(commit.authorTime * 1000);
  const exact = date.toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" });
  md.appendMarkdown(`$(account) **${escapeMd(commit.author)}**, $(history) ${relativeDate(date.toISOString(), now)} (${escapeMd(exact)})\n\n`);
  md.appendMarkdown(`${escapeMd(commit.summary)}\n\n---\n\n`);
  const args: OpenCommitArgs = { root, hash: commit.hash, path: commit.path || path, previous: commit.previous };
  const open = `command:${OPEN_COMMIT}?${encodeURIComponent(JSON.stringify([args]))}`;
  const copy = `command:${COPY_HASH}?${encodeURIComponent(JSON.stringify([commit.hash]))}`;
  md.appendMarkdown(`$(git-commit) \`${commit.hash.substring(0, 7)}\` [$(copy)](${copy} "Copy Commit Hash")`);
  md.appendMarkdown(`&nbsp;|&nbsp;[Open Changes](${open} "Changes to this file in the commit")`);
  md.appendMarkdown(`&nbsp;|&nbsp;[$(gear)](${settings} "Blame settings")`);
  return md;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.substring(0, max - 1)}…` : text;
}

function escapeMd(text: string): string {
  return text.replace(/[\\`*_{}\[\]()#+\-.!|<>]/g, m => `\\${m}`);
}
