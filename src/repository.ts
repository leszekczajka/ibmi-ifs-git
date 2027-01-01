import * as vscode from "vscode";
import * as posix from "path/posix";
import { Credentials, Git, RefInfo } from "./git";
import { CredentialManager } from "./credentials";
import { GitContentProvider, toGitUri } from "./content";
import { FileStatus, GroupId, groupStatus, RepoStatus } from "./status";

export const SCM_ID = "ifsgit";

type ReloadSpec = "head" | "changes-before" | "changes-after" | string[];

/**
 * Query Code for IBM i puts on URIs of writable stream files it opens (from the IFS Browser,
 * "Open file" etc.). VS Code treats URIs with different queries as different files, so we use
 * the same one to avoid opening a second editor for the same file.
 */
export const C4I_WRITABLE_QUERY = "readonly=false";

export function streamfileUri(path: string, query = ""): vscode.Uri {
  return vscode.Uri.from({ scheme: "streamfile", path, query });
}

/** All URI variants under which an IFS file may be open (used to refresh decorations). */
export function streamfileUriVariants(path: string): vscode.Uri[] {
  return ["", C4I_WRITABLE_QUERY, "readonly=true"].map(q => streamfileUri(path, q));
}

/** URI of an already open document for this IFS path (any query), or the Code for IBM i style URI. */
export function editorUriFor(path: string): vscode.Uri {
  const lower = path.toLowerCase();
  const open = vscode.workspace.textDocuments.find(d => d.uri.scheme === "streamfile" && d.uri.path.toLowerCase() === lower);
  return open?.uri ?? streamfileUri(path, C4I_WRITABLE_QUERY);
}

const LETTER_TOOLTIP: Record<string, string> = {
  M: "Modified",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  T: "Type changed",
  U: "Untracked",
  "!": "Conflict",
};

export function letterDecoration(letter: string): vscode.FileDecoration {
  const color = LETTER_COLOR[letter];
  const decoration = new vscode.FileDecoration(letter, LETTER_TOOLTIP[letter] ?? letter, color ? new vscode.ThemeColor(color) : undefined);
  // Like VS Code's Git: folders containing changes get the colour (and a dot) too.
  decoration.propagate = true;
  return decoration;
}

const LETTER_COLOR: Record<string, string> = {
  M: "gitDecoration.modifiedResourceForeground",
  A: "gitDecoration.addedResourceForeground",
  D: "gitDecoration.deletedResourceForeground",
  R: "gitDecoration.renamedResourceForeground",
  C: "gitDecoration.addedResourceForeground",
  T: "gitDecoration.modifiedResourceForeground",
  U: "gitDecoration.untrackedResourceForeground",
  "!": "gitDecoration.conflictingResourceForeground",
};

export class Resource implements vscode.SourceControlResourceState {
  readonly resourceUri: vscode.Uri;
  readonly command: vscode.Command;
  readonly decorations: vscode.SourceControlResourceDecorations;
  readonly contextValue: string;

  constructor(
    readonly repository: Repository,
    readonly group: GroupId,
    readonly file: FileStatus,
    readonly letter: string,
  ) {
    this.resourceUri = streamfileUri(posix.join(repository.root, file.path), C4I_WRITABLE_QUERY);
    this.contextValue = letter;
    const deleted = letter === "D";
    this.decorations = {
      strikeThrough: deleted,
      faded: false,
      tooltip: LETTER_TOOLTIP[letter] ?? letter,
    };
    this.command = { title: "Open", command: "ifsGit.openResource", arguments: [this] };
  }

  get relPath(): string {
    return this.file.path;
  }
}

/** One git repository living in the IFS. */
export class Repository implements vscode.Disposable {
  readonly sourceControl: vscode.SourceControl;
  private readonly mergeGroup: vscode.SourceControlResourceGroup;
  private readonly indexGroup: vscode.SourceControlResourceGroup;
  private readonly workingTreeGroup: vscode.SourceControlResourceGroup;
  private readonly untrackedGroup: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly statusEmitter = new vscode.EventEmitter<void>();
  /** Fires after every successful status refresh. */
  readonly onDidChangeStatus = this.statusEmitter.event;

  status: RepoStatus | undefined;
  /**
   * Branch and sync entries for the status bar. They are shown by the extension's own status bar
   * items (not SourceControl.statusBarCommands): VS Code selects the "active" repository from the
   * active editor only for file:// and vscode-remote:// files, never for IFS stream files.
   */
  get statusCommands(): vscode.Command[] {
    const status = this.status;
    if (!status) return [];
    const branch = status.branch;
    const head = branch.head ?? (branch.oid ? branch.oid.substring(0, 8) : "(no commits)");
    const name = posix.basename(this.root);
    const busy = this.running > 0;
    const counts = `${branch.behind}↓ ${branch.ahead}↑`;
    const syncItem: vscode.Command = branch.upstream
      ? {
          title: `$(${busy ? "sync~spin" : "sync"}) ${counts}`,
          command: "ifsGit.sync",
          tooltip: busy ? `${name}: ${this.runningTitle}...` : `${name}: pull and push (${branch.upstream})`,
          arguments: [this],
        }
      : {
          title: busy ? `$(sync~spin) Publish` : `$(cloud-upload) Publish`,
          command: "ifsGit.publish",
          tooltip: busy ? `${name}: ${this.runningTitle}...` : `${name}: push '${head}' to the remote`,
          arguments: [this],
        };
    const dirty = status.files.some(f => f.kind !== "ignored") ? "*" : "";
    return [
      { title: `$(repo) IFS: ${name}`, command: "ifsGit.statusBar.selectRepository", tooltip: `IFS repository shown in the status bar: ${this.root}\nClick to choose another one` },
      { title: `$(git-branch) ${head}${dirty}`, command: "ifsGit.checkout", tooltip: `${name}: ${head}${dirty ? " (uncommitted changes)" : ""} — checkout branch...\n${this.root}`, arguments: [this] },
      syncItem,
    ];
  }
  /** Number of git operations queued or running, and the title of the current one (spinning sync icon). */
  private running = 0;
  private runningTitle = "";
  private refreshing: Promise<void> | undefined;
  private refreshPending = false;
  private queue: Promise<unknown> = Promise.resolve();
  lastRefresh = 0;

  constructor(
    readonly root: string,
    private readonly git: Git,
    private readonly content: GitContentProvider,
    private readonly output: vscode.OutputChannel,
    private readonly credentials: CredentialManager,
  ) {
    const name = posix.basename(root) || root;
    // No rootUri on purpose: VS Code matches quick diff (gutter) providers to editors by rootUri
    // including the URI query, and Code for IBM i opens files with varying queries
    // (e.g. "?readonly=false"). provideOriginalResource filters by path itself.
    this.sourceControl = vscode.scm.createSourceControl(SCM_ID, `IFS: ${name}`);
    this.sourceControl.inputBox.placeholder = "Message (Ctrl+Enter to commit)";
    this.sourceControl.acceptInputCommand = { title: "Commit", command: "ifsGit.commit", arguments: [this] };
    this.sourceControl.quickDiffProvider = {
      provideOriginalResource: (uri: vscode.Uri) => {
        if (uri.scheme !== "streamfile" || !this.contains(uri.path)) return undefined;
        const rel = this.relativePath(uri.path);
        const tracked = this.status?.files.find(f => f.path === rel);
        if (tracked && (tracked.kind === "untracked" || tracked.kind === "ignored")) return undefined;
        return toGitUri(this.root, rel, "");
      },
    };

    this.mergeGroup = this.sourceControl.createResourceGroup("merge", "Merge Changes");
    this.indexGroup = this.sourceControl.createResourceGroup("index", "Staged Changes");
    this.workingTreeGroup = this.sourceControl.createResourceGroup("workingTree", "Changes");
    this.untrackedGroup = this.sourceControl.createResourceGroup("untracked", "Untracked Changes");
    for (const g of [this.mergeGroup, this.indexGroup, this.workingTreeGroup, this.untrackedGroup]) {
      g.hideWhenEmpty = true;
    }
    this.disposables.push(this.sourceControl, this.statusEmitter);
  }

  /**
   * Whether `path` is inside this repository. The IFS "root" file system is case-insensitive,
   * so paths typed by the user or opened from the IFS Browser may differ in case from git's root.
   */
  contains(path: string): boolean {
    const p = path.toLowerCase();
    const r = this.root.toLowerCase().replace(/\/+$/, "");
    return p === r || p.startsWith(r + "/");
  }

  /** Path relative to the repository root (call only when {@link contains} is true). */
  relativePath(path: string): string {
    return path.substring(this.root.replace(/\/+$/, "").length + 1);
  }

  get hasHead(): boolean {
    return !!this.status?.branch.oid;
  }

  get branchName(): string | undefined {
    return this.status?.branch.head;
  }

  /** Re-read `git status`. Concurrent calls are coalesced. */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshPending = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        do {
          this.refreshPending = false;
          const status = await this.git.status(this.root);
          this.apply(status);
        } while (this.refreshPending);
      } catch (e) {
        this.output.appendLine(`Refresh failed for ${this.root}: ${errorText(e)}`);
        throw e;
      } finally {
        this.lastRefresh = Date.now();
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  private apply(status: RepoStatus) {
    this.status = status;
    const groups: Record<GroupId, Resource[]> = { merge: [], index: [], workingTree: [], untracked: [] };
    for (const entry of groupStatus(status.files)) {
      groups[entry.group].push(new Resource(this, entry.group, entry.file, entry.letter));
    }
    const byPath = (a: Resource, b: Resource) => a.relPath.localeCompare(b.relPath);
    this.mergeGroup.resourceStates = groups.merge.sort(byPath);
    this.indexGroup.resourceStates = groups.index.sort(byPath);
    this.workingTreeGroup.resourceStates = groups.workingTree.sort(byPath);
    this.untrackedGroup.resourceStates = groups.untracked.sort(byPath);
    this.sourceControl.count = groups.merge.length + groups.index.length + groups.workingTree.length + groups.untracked.length;

    const branch = status.branch;
    const head = branch.head ?? (branch.oid ? branch.oid.substring(0, 8) : "(no commits)");
    this.sourceControl.inputBox.placeholder = `Message (Ctrl+Enter to commit on '${head}')`;
    this.content.invalidate(this.root);
    this.statusEmitter.fire();
  }

  /** Which of our groups is `group`, if any (VS Code passes the group object to group commands). */
  groupIdOf(group: unknown): GroupId | undefined {
    if (group === this.mergeGroup) return "merge";
    if (group === this.indexGroup) return "index";
    if (group === this.workingTreeGroup) return "workingTree";
    if (group === this.untrackedGroup) return "untracked";
    return undefined;
  }

  groupResources(id: GroupId): Resource[] {
    const group = { merge: this.mergeGroup, index: this.indexGroup, workingTree: this.workingTreeGroup, untracked: this.untrackedGroup }[id];
    return group.resourceStates as Resource[];
  }

  /**
   * Run a git operation: serialized per repository, with progress in the SCM view,
   * followed by a status refresh.
   */
  /**
   * Which open editors to reload after an operation, as paths relative to the root:
   * "head" = files that differ between HEAD before and after (checkout, pull, sync);
   * "changes-before" / "changes-after" = files with local changes before / after (stash, stash pop);
   * an array = exactly those files (discard).
   */
  private async changedPaths(spec: ReloadSpec, before: { head?: string; changes: string[] }): Promise<string[]> {
    if (Array.isArray(spec)) return spec;
    if (spec === "changes-before") return before.changes;
    if (spec === "changes-after") return this.localChangePaths();
    const after = await this.git.head(this.root).catch(() => undefined);
    if (!before.head || !after) return [];
    return this.git.changedBetween(this.root, before.head, after);
  }

  private localChangePaths(): string[] {
    const paths = new Set<string>();
    for (const f of this.status?.files ?? []) {
      if (f.kind === "ignored") continue;
      paths.add(f.path);
      if (f.origPath) paths.add(f.origPath);
    }
    return [...paths];
  }

  run<T>(title: string, op: () => Promise<T>, opts: { reloadEditors?: ReloadSpec } = {}): Promise<T> {
    this.running++;
    this.runningTitle = title;
    this.statusEmitter.fire();
    const task = this.queue.then(() =>
      vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl, title }, async () => {
        this.runningTitle = title;
        this.statusEmitter.fire();
        const spec = opts.reloadEditors;
        const before = {
          head: spec === "head" ? await this.git.head(this.root).catch(() => undefined) : undefined,
          changes: spec === "changes-before" ? this.localChangePaths() : [],
        };
        try {
          return await op();
        } finally {
          await this.refresh().catch(() => undefined);
          if (spec) {
            const changed = await this.changedPaths(spec, before).catch(() => [] as string[]);
            await reloadOpenEditors(this.root, changed);
          }
          this.running--;
          this.statusEmitter.fire();
        }
      }),
    );
    this.queue = task.catch(() => undefined);
    return task;
  }

  // ---- operations -------------------------------------------------------

  stage(resources: Resource[]) {
    return this.run("Staging", () => this.git.add(this.root, uniquePaths(resources)));
  }

  unstage(resources: Resource[]) {
    return this.run("Unstaging", () => this.git.unstage(this.root, uniquePaths(resources), this.hasHead));
  }

  discard(resources: Resource[]) {
    const untracked = resources.filter(r => r.file.kind === "untracked").map(r => r.relPath);
    const tracked = resources.filter(r => r.file.kind !== "untracked").map(r => r.relPath);
    return this.run("Discarding changes", async () => {
      await this.git.discardTracked(this.root, tracked);
      await this.git.cleanUntracked(this.root, untracked);
    }, { reloadEditors: tracked });
  }

  commit(message: string, opts: { amend?: boolean; all?: boolean }) {
    return this.run("Committing", () => this.git.commit(this.root, message, opts));
  }

  lastCommitMessage() {
    return this.git.lastCommitMessage(this.root);
  }

  refs(): Promise<RefInfo[]> {
    return this.git.refs(this.root);
  }

  checkout(ref: string) {
    return this.run(`Checking out ${ref}`, () => this.git.checkout(this.root, ref), { reloadEditors: "head" });
  }

  checkoutTracking(remoteRef: string, localName: string) {
    return this.run(`Checking out ${localName}`, () => this.git.checkoutTracking(this.root, remoteRef, localName), { reloadEditors: "head" });
  }

  createBranch(name: string) {
    return this.run(`Creating branch ${name}`, () => this.git.createBranch(this.root, name, true));
  }

  /** Files with unresolved merge conflicts. */
  get conflictCount(): number {
    return this.mergeGroup.resourceStates.length;
  }

  async merge(ref: string): Promise<{ conflicts: boolean }> {
    const result = await this.run(`Merging ${ref}`, () => this.git.merge(this.root, ref), { reloadEditors: "head" });
    // With conflicts HEAD stays put, but merged files (with conflict markers) changed on disk
    if (result.conflicts) await reloadOpenEditors(this.root, this.localChangePaths()).catch(() => undefined);
    return result;
  }

  mergeInProgress(): Promise<boolean> {
    return this.git.mergeInProgress(this.root);
  }

  mergeAbort() {
    return this.run("Aborting merge", () => this.git.mergeAbort(this.root), { reloadEditors: "changes-before" });
  }

  upstreamOf(branch: string) {
    return this.git.upstreamOf(this.root, branch);
  }

  remotes(): Promise<string[]> {
    return this.git.remotes(this.root);
  }

  renameBranch(from: string, to: string) {
    return this.run(`Renaming branch ${from} to ${to}`, () => this.git.renameBranch(this.root, from, to));
  }

  deleteBranch(name: string, force: boolean) {
    return this.run(`Deleting branch ${name}`, () => this.git.deleteBranch(this.root, name, force));
  }

  deleteRemoteBranch(remote: string, branch: string) {
    return this.run(`Deleting ${remote}/${branch}`, () => this.remote(c => this.git.deleteRemoteBranch(this.root, remote, branch, c)));
  }

  /** Push a local branch to `remote` under the same name and make it track it. */
  pushBranch(remote: string, branch: string) {
    return this.run(`Pushing ${branch} to ${remote}`, () => this.remote(c => this.git.push(this.root, { remote, branch }, c)));
  }

  private remote<T>(op: (creds?: Credentials) => Promise<T>): Promise<T> {
    return this.credentials.withCredentials(this.root, op);
  }

  /** A git operation is queued or running. */
  get busy(): boolean {
    return this.running > 0;
  }

  /**
   * Background fetch: only with credentials already known (never asks); an authentication
   * failure is thrown to the caller, which stops automatic fetching for this repository.
   */
  async autoFetch(): Promise<void> {
    const creds = await this.credentials.known(this.root);
    await this.run("Fetching (auto)", () => this.git.fetch(this.root, creds));
  }

  fetch() {
    return this.run("Fetching", () => this.remote(c => this.git.fetch(this.root, c)));
  }

  pull() {
    return this.run("Pulling", () => this.remote(c => this.git.pull(this.root, c)), { reloadEditors: "head" });
  }

  push() {
    return this.run("Pushing", () => this.remote(c => this.git.push(this.root, undefined, c)));
  }

  async publish() {
    const branch = this.branchName;
    if (!branch) throw new Error("HEAD is detached; check out a branch first.");
    const remotes = await this.git.remotes(this.root);
    if (remotes.length === 0) throw new Error("The repository has no remote.");
    let remote = remotes[0];
    if (remotes.length > 1) {
      const picked = await vscode.window.showQuickPick(remotes, { placeHolder: `Publish '${branch}' to remote...` });
      if (!picked) return;
      remote = picked;
    }
    return this.run(`Publishing ${branch}`, () => this.remote(c => this.git.push(this.root, { remote, branch }, c)));
  }

  sync() {
    return this.run("Synchronizing", async () => {
      await this.remote(c => this.git.pull(this.root, c));
      await this.remote(c => this.git.push(this.root, undefined, c));
    }, { reloadEditors: "head" });
  }

  stash(includeUntracked: boolean) {
    return this.run("Stashing", () => this.git.stash(this.root, includeUntracked), { reloadEditors: "changes-before" });
  }

  stashPop() {
    return this.run("Applying stash", () => this.git.stashPop(this.root), { reloadEditors: "changes-after" });
  }

  dispose() {
    this.disposables.forEach(d => d.dispose());
  }
}

function uniquePaths(resources: Resource[]): string[] {
  const set = new Set<string>();
  for (const r of resources) {
    set.add(r.relPath);
    if (r.file.origPath) set.add(r.file.origPath);
  }
  return [...set];
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Code for IBM i does not notify VS Code about files changed on the server, so after
 * operations that rewrite the work tree we reload open, unmodified editors of the repository.
 */
async function reloadOpenEditors(root: string, relPaths: string[]) {
  if (relPaths.length === 0) return;
  if (!vscode.workspace.getConfiguration("ifsGit").get<boolean>("reloadOpenEditors", true)) return;
  const prefix = root.endsWith("/") ? root : root + "/";
  // Only editors of files the operation actually changed: reloading means activating each tab.
  const wanted = new Set(relPaths.map(p => (prefix + p).toLowerCase()));
  const tabs = vscode.window.tabGroups.all.flatMap(g => g.tabs.map(tab => ({ tab, group: g })));
  const targets = tabs.filter(({ tab }) =>
    tab.input instanceof vscode.TabInputText &&
    tab.input.uri.scheme === "streamfile" &&
    wanted.has(tab.input.uri.path.toLowerCase()) &&
    !tab.isDirty);
  if (targets.length === 0) return;

  const previous = vscode.window.activeTextEditor;
  for (const { tab, group } of targets) {
    const uri = (tab.input as vscode.TabInputText).uri;
    try {
      await vscode.window.showTextDocument(uri, { viewColumn: group.viewColumn, preview: false, preserveFocus: false });
      await vscode.commands.executeCommand("workbench.action.files.revert");
    } catch {
      // File may have been deleted by the operation; leave the tab alone.
    }
  }
  if (previous) {
    await vscode.window.showTextDocument(previous.document, { viewColumn: previous.viewColumn, preserveFocus: false });
  }
}
