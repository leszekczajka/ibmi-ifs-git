import * as vscode from "vscode";

/** One `<<<<<<< … ======= … >>>>>>>` block; line numbers are 0-based and inclusive. */
export interface Conflict {
  start: number;          // <<<<<<< line
  /** ||||||| line (diff3 style), if any */
  base?: number;
  separator: number;      // ======= line
  end: number;            // >>>>>>> line
  currentLabel: string;   // text after <<<<<<<
  incomingLabel: string;  // text after >>>>>>>
}

/** Find conflict blocks written by git in a text (line endings \n or \r\n). */
export function parseConflicts(text: string): Conflict[] {
  const lines = text.split(/\r?\n/);
  const result: Conflict[] = [];
  let open: Partial<Conflict> | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("<<<<<<<") && (line.length === 7 || line[7] === " ")) {
      open = { start: i, currentLabel: line.substring(8).trim() };
    } else if (open && open.separator === undefined && line.startsWith("|||||||") && (line.length === 7 || line[7] === " ")) {
      open.base = i;
    } else if (open && open.separator === undefined && line === "=======") {
      open.separator = i;
    } else if (open && open.separator !== undefined && line.startsWith(">>>>>>>") && (line.length === 7 || line[7] === " ")) {
      open.end = i;
      open.incomingLabel = line.substring(8).trim();
      result.push(open as Conflict);
      open = undefined;
    }
  }
  return result;
}

export type Choice = "current" | "incoming" | "both";

/** Lines that replace a conflict block for a choice. */
export function resolvedLines(lines: string[], c: Conflict, choice: Choice): string[] {
  const current = lines.slice(c.start + 1, c.base ?? c.separator);
  const incoming = lines.slice(c.separator + 1, c.end);
  return choice === "current" ? current : choice === "incoming" ? incoming : [...current, ...incoming];
}

/** True when the text still has a conflict block. */
export function hasConflictMarkers(text: string): boolean {
  return parseConflicts(text).length > 0;
}

/**
 * VS Code's own "Merge Conflict" extension colours conflict blocks in any editor, but its
 * Accept Current / Incoming / Both buttons only appear for local files. This adds the buttons
 * (and Open in Merge Editor) for IFS stream files; the colouring stays VS Code's.
 */
export class ConflictController implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changeEmitter = new vscode.EventEmitter<void>();

  constructor(private readonly inRepository: (path: string) => boolean) {
    this.disposables.push(
      this.changeEmitter,
      vscode.languages.registerCodeLensProvider({ scheme: "streamfile" }, {
        onDidChangeCodeLenses: this.changeEmitter.event,
        provideCodeLenses: doc => this.codeLenses(doc),
      }),
      vscode.commands.registerCommand("ifsGit.conflict.accept", (uri: vscode.Uri, start: number, choice: Choice) =>
        this.accept(uri, start, choice)),
    );
  }

  private applies(doc: vscode.TextDocument): boolean {
    return doc.uri.scheme === "streamfile" && this.inRepository(doc.uri.path);
  }

  /** Repositories opened or refreshed: lenses may apply to more documents now. */
  refresh() {
    this.changeEmitter.fire();
  }

  private codeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.applies(doc)) return [];
    const lenses: vscode.CodeLens[] = [];
    for (const c of parseConflicts(doc.getText())) {
      const range = new vscode.Range(c.start, 0, c.start, 0);
      const cmd = (title: string, choice: Choice) => new vscode.CodeLens(range, {
        title, command: "ifsGit.conflict.accept", arguments: [doc.uri, c.start, choice],
      });
      lenses.push(cmd("Accept Current Change", "current"), cmd("Accept Incoming Change", "incoming"), cmd("Accept Both Changes", "both"));
      lenses.push(new vscode.CodeLens(range, { title: "Open in Merge Editor", command: "ifsGit.openMergeEditor", arguments: [doc.uri] }));
    }
    return lenses;
  }

  private async accept(uri: vscode.Uri, start: number, choice: Choice) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const text = doc.getText();
    const conflict = parseConflicts(text).find(c => c.start === start);
    if (!conflict) return;
    const lines = text.split(/\r?\n/);
    const eol = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const replacement = resolvedLines(lines, conflict, choice);
    const range = new vscode.Range(conflict.start, 0, conflict.end + 1, 0);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, range, replacement.length ? replacement.join(eol) + eol : "");
    await vscode.workspace.applyEdit(edit);
  }

  dispose() {
    this.disposables.forEach(d => d.dispose());
  }
}
