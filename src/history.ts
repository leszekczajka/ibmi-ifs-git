import * as vscode from "vscode";
import * as posix from "path/posix";
import { CommitFile, CommitInfo, Git } from "./git";
import { toGitUri } from "./content";
import { Repository } from "./repository";

const PAGE = 50;
const FILE_SCHEME = "ifsgit-history";

export interface HistoryHost {
  readonly currentRepository: Repository | undefined;
  readonly onDidChangeCurrent: vscode.Event<void>;
  readonly gitClient: Git;
}

type Node =
  | { kind: "commit"; repo: Repository; commit: CommitInfo; outgoing: boolean }
  | { kind: "file"; repo: Repository; commit: CommitInfo; file: CommitFile }
  | { kind: "more" };

const STATUS_TEXT: Record<string, string> = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" };
const STATUS_COLOR: Record<string, string> = {
  A: "gitDecoration.addedResourceForeground",
  M: "gitDecoration.modifiedResourceForeground",
  D: "gitDecoration.deletedResourceForeground",
  R: "gitDecoration.renamedResourceForeground",
  C: "gitDecoration.addedResourceForeground",
  T: "gitDecoration.modifiedResourceForeground",
};

/**
 * "IFS Git: History" view in the Source Control container: commits of the repository shown in the
 * status bar, their changed files, and a diff on click. (VS Code's own Graph view needs the
 * proposed scmHistoryProvider API, which Marketplace extensions cannot use.)
 */
export class HistoryView implements vscode.TreeDataProvider<Node>, vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly view: vscode.TreeView<Node>;
  private readonly disposables: vscode.Disposable[] = [];

  private repo: Repository | undefined;
  private commits: CommitInfo[] = [];
  private outgoing = new Set<string>();
  private exhausted = true;
  /** What the loaded list reflects: repository + HEAD + upstream state. */
  private loadedKey = "";
  private loading: Promise<void> | undefined;
  private readonly fileCache = new Map<string, Promise<CommitFile[]>>();
  private statusSubscription: vscode.Disposable | undefined;

  constructor(private readonly host: HistoryHost) {
    this.view = vscode.window.createTreeView("ifsGit.history", { treeDataProvider: this, showCollapseAll: true });
    this.disposables.push(
      this.view,
      this.emitter,
      vscode.window.registerFileDecorationProvider(this),
      host.onDidChangeCurrent(() => this.follow()),
      this.view.onDidChangeVisibility(e => { if (e.visible) this.reload(false); }),
      vscode.commands.registerCommand("ifsGit.history.refresh", () => this.reload(true)),
      vscode.commands.registerCommand("ifsGit.history.loadMore", () => this.loadMore()),
      vscode.commands.registerCommand("ifsGit.history.copyHash", (node?: Node) => {
        if (node?.kind === "commit") return vscode.env.clipboard.writeText(node.commit.hash);
      }),
    );
    this.follow();
  }

  /** Follow the repository shown in the status bar. */
  private follow() {
    const repo = this.host.currentRepository;
    if (repo === this.repo && this.statusSubscription) return;
    this.repo = repo;
    this.statusSubscription?.dispose();
    this.statusSubscription = repo?.onDidChangeStatus(() => this.reload(false));
    this.reload(true);
  }

  private keyOf(repo: Repository | undefined): string {
    const b = repo?.status?.branch;
    return repo ? [repo.root, b?.oid ?? "", b?.head ?? "", b?.upstream ?? "", b?.ahead ?? 0, b?.behind ?? 0].join("|") : "";
  }

  /** Reload when the repository, HEAD or upstream changed (or always when forced). */
  reload(force: boolean): Promise<void> {
    const repo = this.repo;
    const key = this.keyOf(repo);
    if (!force && key === this.loadedKey) return this.loading ?? Promise.resolve();
    if (!this.view.visible && !force) return Promise.resolve();
    this.loading = (async () => {
      this.updateHeader();
      if (!repo) {
        this.commits = [];
        this.outgoing = new Set();
        this.exhausted = true;
      } else {
        const git = this.host.gitClient;
        const [commits, outgoing] = await Promise.all([
          git.log(repo.root, 0, PAGE + 1).catch(() => [] as CommitInfo[]),
          git.outgoing(repo.root).catch(() => new Set<string>()),
        ]);
        if (repo !== this.repo) return; // switched meanwhile
        this.exhausted = commits.length <= PAGE;
        this.commits = commits.slice(0, PAGE);
        this.outgoing = outgoing;
      }
      this.loadedKey = key;
      this.fileCache.clear();
      this.updateHeader();
      this.emitter.fire(undefined);
    })().finally(() => { this.loading = undefined; });
    return this.loading;
  }

  private async loadMore() {
    const repo = this.repo;
    if (!repo || this.exhausted) return;
    const more = await this.host.gitClient.log(repo.root, this.commits.length, PAGE + 1);
    if (repo !== this.repo) return;
    this.exhausted = more.length <= PAGE;
    this.commits.push(...more.slice(0, PAGE));
    this.emitter.fire(undefined);
  }

  private updateHeader() {
    const repo = this.repo;
    if (!repo) {
      this.view.description = undefined;
      this.view.message = "Open a git repository in the IFS (IFS Git: Open Git Repository...) to see its history.";
      return;
    }
    const b = repo.status?.branch;
    this.view.description = `${posix.basename(repo.root)} · ${b?.head ?? b?.oid?.substring(0, 8) ?? ""}`;
    this.view.message = this.commits.length === 0 && this.loadedKey ? "No commits yet." : undefined;
  }

  // ---- tree ---------------------------------------------------------------------

  async getChildren(element?: Node): Promise<Node[]> {
    if (!element) {
      if (this.loading) await this.loading;
      else if (this.loadedKey !== this.keyOf(this.repo)) await this.reload(true);
      const repo = this.repo;
      if (!repo) return [];
      const nodes: Node[] = this.commits.map(commit => ({ kind: "commit" as const, repo, commit, outgoing: this.outgoing.has(commit.hash) }));
      if (!this.exhausted) nodes.push({ kind: "more" });
      return nodes;
    }
    if (element.kind === "commit") {
      const { repo, commit } = element;
      let files = this.fileCache.get(commit.hash);
      if (!files) {
        files = this.host.gitClient.commitFiles(repo.root, commit.hash, commit.parents);
        this.fileCache.set(commit.hash, files);
        files.catch(() => this.fileCache.delete(commit.hash));
      }
      const list = await files;
      return [...list].sort((a, b) => a.path.localeCompare(b.path)).map(file => ({ kind: "file" as const, repo, commit, file }));
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "more") {
      const item = new vscode.TreeItem("Load more commits...", vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon("ellipsis");
      item.command = { title: "Load more", command: "ifsGit.history.loadMore" };
      return item;
    }
    if (node.kind === "commit") {
      const c = node.commit;
      const item = new vscode.TreeItem(c.subject || c.shortHash, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `${node.repo.root}@${c.hash}`;
      const refs = formatRefs(c.refs);
      item.description = `${refs ? `[${refs}] ` : ""}${c.author}, ${relativeDate(c.date)}`;
      item.iconPath = node.outgoing
        ? new vscode.ThemeIcon("arrow-up", new vscode.ThemeColor("gitDecoration.addedResourceForeground"))
        : new vscode.ThemeIcon("git-commit");
      const md = new vscode.MarkdownString(undefined, true);
      md.appendMarkdown(`**${escapeMd(c.subject)}**\n\n`);
      md.appendMarkdown(`$(git-commit) \`${c.shortHash}\` · ${escapeMd(c.author)} · ${new Date(c.date).toLocaleString()}\n\n`);
      if (c.refs) md.appendMarkdown(`$(tag) ${escapeMd(c.refs)}\n\n`);
      if (node.outgoing) md.appendMarkdown(`$(arrow-up) Not pushed yet\n\n`);
      item.tooltip = md;
      item.contextValue = node.outgoing ? "commit-outgoing" : "commit";
      return item;
    }
    const { repo, commit, file } = node;
    const name = posix.basename(file.path);
    const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
    // Own scheme: file-type icon from the theme + the status letter from provideFileDecoration,
    // without picking up the working-tree decorations of the real file.
    item.resourceUri = vscode.Uri.from({ scheme: FILE_SCHEME, path: posix.join(repo.root, file.path), query: file.status });
    const dir = posix.dirname(file.path);
    item.description = file.origPath ? `${dir === "." ? "" : dir} ← ${file.origPath}`.trim() : (dir === "." ? "" : dir);
    item.tooltip = `${file.path} · ${STATUS_TEXT[file.status] ?? file.status} in ${commit.shortHash}`;
    item.contextValue = "commit-file";
    const left = toGitUri(repo.root, file.origPath ?? file.path, `${commit.hash}^`);
    const right = toGitUri(repo.root, file.path, commit.hash);
    item.command = file.status === "A"
      ? { title: "Open", command: "vscode.open", arguments: [right] }
      : file.status === "D"
        ? { title: "Open", command: "vscode.open", arguments: [left] }
        : { title: "Open Changes", command: "vscode.diff", arguments: [left, right, `${name} (${commit.shortHash})`] };
    return item;
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== FILE_SCHEME) return undefined;
    const status = uri.query;
    const color = STATUS_COLOR[status];
    return new vscode.FileDecoration(status, STATUS_TEXT[status], color ? new vscode.ThemeColor(color) : undefined);
  }

  dispose() {
    this.statusSubscription?.dispose();
    this.disposables.forEach(d => d.dispose());
  }
}

/**
 * Compact form of `%D` ref names for the commit list:
 * "HEAD -> main, tag: v1.0.2, origin/main, origin/HEAD" → "main ☁, tag: v1.0.2".
 * A branch that is at the same commit locally and on a remote is shown once with ☁;
 * remote HEAD pointers are left out. (The tooltip keeps the full list.)
 */
export function formatRefs(raw: string): string {
  const entries = raw.split(",").map(r => r.trim()).filter(Boolean);
  const tags: string[] = [];
  const locals: string[] = [];
  const remotes: string[] = [];
  for (const e of entries) {
    if (e.startsWith("tag: ")) tags.push(e);
    else if (e === "HEAD") continue; // detached HEAD marker
    else if (e.startsWith("HEAD -> ")) locals.push(e.substring(8));
    else if (e.endsWith("/HEAD")) continue; // origin/HEAD
    else remotes.push(e); // local or remote; sorted out below
  }
  // Names that are not "HEAD -> x" are either local branches or remote-tracking refs ("origin/x").
  // A ref "r/x" is treated as the remote copy of local "x" when x is also in the list.
  const all = new Set([...locals, ...remotes]);
  const shown: string[] = [];
  const synced = new Set<string>();
  for (const name of [...locals, ...remotes]) {
    const slash = name.indexOf("/");
    if (slash > 0 && all.has(name.substring(slash + 1))) {
      synced.add(name.substring(slash + 1));
      continue;
    }
    if (!shown.includes(name)) shown.push(name);
  }
  return [...shown.map(n => (synced.has(n) ? `${n} ☁` : n)), ...tags].join(", ");
}

export function relativeDate(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const s = Math.max(0, Math.round((now - then) / 1000));
  const units: [number, string][] = [[31536000, "year"], [2592000, "month"], [604800, "week"], [86400, "day"], [3600, "hour"], [60, "minute"]];
  for (const [size, name] of units) {
    const n = Math.floor(s / size);
    if (n >= 1) return `${n} ${name}${n > 1 ? "s" : ""} ago`;
  }
  return "just now";
}

function escapeMd(text: string): string {
  return text.replace(/[\\`*_{}\[\]()#+\-.!|<>]/g, m => `\\${m}`);
}
