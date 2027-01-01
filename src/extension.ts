import * as vscode from "vscode";
import * as posix from "path/posix";
import { CodeForIBMi, ConnectionLostError } from "./c4i";
import { GitContentProvider, toGitUri } from "./content";
import { Git, GitError, RootLookup, repositoryNameOf } from "./git";
import { CredentialManager } from "./credentials";
import { HistoryView } from "./history";
import { BlameController } from "./blame";
import { pickDirectory } from "./pickDirectory";
import { ConflictController, hasConflictMarkers } from "./conflicts";
import { editorUriFor, errorText, letterDecoration, Repository, Resource, streamfileUri, streamfileUriVariants } from "./repository";
import { GroupId } from "./status";

const STATE_KEY = "ifsGit.repositories";

let manager: RepositoryManager | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("IFS Git for IBM i");
  context.subscriptions.push(output);

  const c4i = await CodeForIBMi.load();
  if (!c4i) {
    output.appendLine("Code for IBM i is not available - IFS Git is inactive.");
    vscode.window.showWarningMessage("IFS Git needs the Code for IBM i extension.");
    return;
  }

  const mgr = new RepositoryManager(context, c4i, output);
  manager = mgr;
  const conflicts = new ConflictController(path => !!mgr.findByPath(path));
  context.subscriptions.push(mgr, new HistoryView(mgr), new BlameController(mgr), conflicts,
    mgr.onDidChangeRepositoryStatus(() => conflicts.refresh()));
  registerCommands(context, manager, output);

  c4i.onEvent(context, "connected", "IFS Git: open repositories", () => {
    manager?.onConnected().catch(e => output.appendLine(`Restore failed: ${errorText(e)}`));
  });
  c4i.onEvent(context, "disconnected", "IFS Git: close repositories", () => manager?.onDisconnected());

  // Code for IBM i may already be connected (extension activated late).
  if (c4i.isConnected) {
    manager.onConnected().catch(e => output.appendLine(`Restore failed: ${errorText(e)}`));
  }
}

/** For tests only. */
export function managerForTests(): RepositoryManager | undefined {
  return manager;
}

export function deactivate() {
  manager = undefined;
}

class RepositoryManager implements vscode.Disposable, vscode.FileDecorationProvider {
  readonly repositories = new Map<string, Repository>();
  readonly content: GitContentProvider;
  readonly credentials: CredentialManager;
  private git: Git;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly checkedDirs = new Set<string>();
  /** Problems already reported during this connection (automatic detection reports each once). */
  private readonly reportedOnce = new Set<string>();
  /** lower-cased path -> decoration (IFS paths are case-insensitive) */
  private decorated = new Map<string, { path: string; decoration: vscode.FileDecoration }>();
  private readonly decorationEmitter = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.decorationEmitter.event;
  private autoRefreshTimer: NodeJS.Timeout | undefined;
  private autoFetchTimer: NodeJS.Timeout | undefined;
  /** A fetch round was skipped while the window was not focused. */
  private autoFetchPending = false;
  /** Per repository root: auto fetch off for this session (auth failed), or the next allowed time after errors. */
  private readonly autoFetchState = new Map<string, { disabled?: boolean; failures: number; notBefore: number }>();
  private autoFetchAsked = false;
  private readonly statusItems: vscode.StatusBarItem[];
  /** Repository whose branch is shown in the status bar. */
  private current: Repository | undefined;

  constructor(private readonly context: vscode.ExtensionContext, readonly c4i: CodeForIBMi, readonly output: vscode.OutputChannel) {
    this.git = this.createGit();
    this.content = new GitContentProvider(() => (this.c4i.isConnected ? this.git : undefined));
    this.credentials = new CredentialManager(context, () => this.git);
    this.disposables.push(
      // New credentials entered (Fetch/Pull/Push): background fetches may work again
      this.credentials.onDidEnterCredentials(() => {
        for (const state of this.autoFetchState.values()) state.disabled = false;
      }),
      this.content,
      this.decorationEmitter,
      vscode.window.registerFileDecorationProvider(this),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration("ifsGit")) {
          this.git = this.createGit();
          this.setupAutoRefresh();
          this.setupAutoFetch();
        }
      }),
      vscode.workspace.onDidSaveTextDocument(doc => this.onSaved(doc.uri)),
      vscode.workspace.onDidOpenTextDocument(doc => this.autoDetect(doc.uri)),
      vscode.window.onDidChangeWindowState(state => {
        if (!state.focused) return;
        this.refreshAll(5000);
        if (this.autoFetchPending) this.autoFetchAll();
      }),
    );
    this.statusItems = [
      // Kept together and in front of VS Code's own source control items (priority 10000).
      vscode.window.createStatusBarItem("ifsGit.repository", vscode.StatusBarAlignment.Left, 10003),
      vscode.window.createStatusBarItem("ifsGit.branch", vscode.StatusBarAlignment.Left, 10002),
      vscode.window.createStatusBarItem("ifsGit.sync", vscode.StatusBarAlignment.Left, 10001),
    ];
    this.statusItems[0].name = "IFS Git: Repository";
    this.statusItems[1].name = "IFS Git: Branch";
    this.statusItems[2].name = "IFS Git: Sync";
    this.statusItems[0].command = "ifsGit.statusBar.selectRepository";
    this.statusItems[1].command = "ifsGit.statusBar.checkout";
    this.statusItems[2].command = "ifsGit.statusBar.sync";
    this.disposables.push(
      ...this.statusItems,
      vscode.window.onDidChangeActiveTextEditor(editor => {
        const uri = editor?.document.uri;
        if (uri?.scheme === "streamfile") {
          const repo = this.findByPath(uri.path);
          if (repo) this.select(repo);
        }
      }),
    );
    this.setupAutoRefresh();
  }

  /** Repository shown in the status bar. */
  get currentRepository(): Repository | undefined {
    return this.current;
  }

  /** Make `repo` the repository shown in the status bar. */
  select(repo: Repository | undefined) {
    if (repo && !this.repositories.has(repo.root)) return;
    const changed = this.current !== repo;
    this.current = repo;
    this.updateStatusBar();
    if (changed) this.currentEmitter.fire();
  }

  private readonly repoStatusEmitter = new vscode.EventEmitter<Repository>();
  /** Fires after a status refresh of any open repository. */
  readonly onDidChangeRepositoryStatus = this.repoStatusEmitter.event;

  private readonly currentEmitter = new vscode.EventEmitter<void>();
  /** Fires when the repository shown in the status bar changes. */
  readonly onDidChangeCurrent = this.currentEmitter.event;

  /** Keep the `ifsGit.hasRepositories` context key (used by the History view) in sync. */
  private updateContext() {
    vscode.commands.executeCommand("setContext", "ifsGit.hasRepositories", this.repositories.size > 0);
  }

  private updateStatusBar() {
    const repo = this.current;
    this.statusItems.forEach((item, i) => {
      const cmd = repo?.statusCommands[i];
      if (!cmd) {
        item.hide();
        return;
      }
      // The item's command is a fixed id set once (see constructor). Assigning a Command object
      // with arguments on every update makes VS Code register a new internal command each time,
      // and a click that races an update fails with "Actual command not found".
      if (item.text !== cmd.title) item.text = cmd.title;
      if (item.tooltip !== cmd.tooltip) item.tooltip = cmd.tooltip;
      item.show();
    });
  }

  private config() {
    return vscode.workspace.getConfiguration("ifsGit");
  }

  private createGit(): Git {
    const cfg = this.config();
    return new Git(this.c4i.createRunner(), {
      gitPath: cfg.get<string>("gitPath", "/QOpenSys/pkgs/bin/git"),
      extraPath: cfg.get<string[]>("extraPath", ["/QOpenSys/pkgs/bin"]),
      log: message => this.output.appendLine(`${new Date().toLocaleTimeString()} ${message}`),
    });
  }

  private setupAutoRefresh() {
    if (this.autoRefreshTimer) clearInterval(this.autoRefreshTimer);
    this.autoRefreshTimer = undefined;
    const seconds = this.config().get<number>("autoRefreshInterval", 0);
    if (seconds > 0) {
      this.autoRefreshTimer = setInterval(() => this.refreshAll(seconds * 1000 - 500), seconds * 1000);
    }
  }

  private autoFetchEnabled(): boolean {
    return this.config().get<boolean>("autofetch", false);
  }

  private setupAutoFetch() {
    if (this.autoFetchTimer) clearInterval(this.autoFetchTimer);
    this.autoFetchTimer = undefined;
    if (!this.autoFetchEnabled() || !this.c4i.isConnected) return;
    const seconds = Math.max(30, this.config().get<number>("autofetchPeriod", 180));
    this.autoFetchTimer = setInterval(() => this.autoFetchAll(), seconds * 1000);
  }

  /** One round of background fetches (see ifsGit.autofetch). */
  async autoFetchAll(): Promise<void> {
    if (!this.autoFetchEnabled() || !this.c4i.isConnected) return;
    if (!vscode.window.state.focused) {
      this.autoFetchPending = true; // done when the window is focused again
      return;
    }
    this.autoFetchPending = false;
    const period = Math.max(30, this.config().get<number>("autofetchPeriod", 180)) * 1000;
    for (const repo of [...this.repositories.values()]) {
      const state = this.autoFetchState.get(repo.root) ?? { failures: 0, notBefore: 0 };
      this.autoFetchState.set(repo.root, state);
      if (state.disabled || Date.now() < state.notBefore) continue;
      if (!repo.status?.branch.upstream || repo.busy) continue;
      try {
        await repo.autoFetch();
        state.failures = 0;
        state.notBefore = 0;
      } catch (e) {
        if (e instanceof ConnectionLostError) {
          return; // not the repository's fault; tried again after reconnecting
        }
        if (e instanceof GitError && e.isAuthError) {
          state.disabled = true;
          this.output.appendLine(`Auto fetch paused for ${repo.root}: the server needs credentials that are not saved (or were rejected). ` +
            "Run Fetch, Pull or Push once to enter them; auto fetch then resumes.");
        } else {
          state.failures++;
          // Back off after repeated errors (server unreachable...): 2, 4, 8, 16 periods
          state.notBefore = Date.now() + period * 2 ** Math.min(state.failures, 4);
          this.output.appendLine(`Auto fetch failed for ${repo.root} (${state.failures}x): ${errorText(e)}`);
        }
      }
    }
  }

  /** Ask once whether to fetch automatically, like VS Code's Git does. */
  private async offerAutoFetch(repo: Repository) {
    if (this.autoFetchAsked || !repo.status?.branch.upstream) return;
    const setting = this.config().inspect<boolean>("autofetch");
    if (setting?.globalValue !== undefined || setting?.workspaceValue !== undefined) return;
    if (this.context.globalState.get<boolean>("ifsGit.autofetchAsked")) return;
    this.autoFetchAsked = true;
    const answer = await vscode.window.showInformationMessage(
      "Would you like IFS Git to periodically run 'git fetch' in IFS repositories, to show new commits on the server?",
      "Yes", "No", "Ask Me Later");
    if (answer === "Yes" || answer === "No") {
      await this.config().update("autofetch", answer === "Yes", vscode.ConfigurationTarget.Global);
      await this.context.globalState.update("ifsGit.autofetchAsked", true);
    }
  }

  // ---- lifecycle ----------------------------------------------------------

  async onConnected() {
    this.checkedDirs.clear();
    this.reportedOnce.clear();
    const roots = new Set<string>(this.persisted());
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme === "streamfile") roots.add(folder.uri.path);
    }
    for (const root of roots) {
      await this.open(root, { persist: false, silent: true });
    }
    for (const doc of vscode.workspace.textDocuments) this.autoDetect(doc.uri);
    this.setupAutoFetch();
  }

  onDisconnected() {
    if (this.autoFetchTimer) clearInterval(this.autoFetchTimer);
    this.autoFetchTimer = undefined;
    this.autoFetchState.clear();
    for (const repo of this.repositories.values()) repo.dispose();
    this.repositories.clear();
    this.updateContext();
    this.select(undefined);
    this.updateDecorations();
  }

  private persisted(): string[] {
    const key = this.c4i.connectionKey;
    if (!key) return [];
    const all = this.context.globalState.get<Record<string, string[]>>(STATE_KEY, {});
    return all[key] ?? [];
  }

  private async setPersisted(roots: string[]) {
    const key = this.c4i.connectionKey;
    if (!key) return;
    const all = { ...this.context.globalState.get<Record<string, string[]>>(STATE_KEY, {}) };
    all[key] = roots;
    await this.context.globalState.update(STATE_KEY, all);
  }

  /** Open the repository containing `path` (a directory in the IFS). */
  async open(path: string, opts: { persist: boolean; silent: boolean }): Promise<Repository | undefined> {
    if (!this.c4i.isConnected) {
      if (!opts.silent) vscode.window.showErrorMessage("Connect to IBM i with Code for IBM i first.");
      return undefined;
    }
    // Only an exact match: a folder inside an open repository can be a nested repository of its own
    // (git decides below). Automatic detection skips files of open repositories before calling this.
    const existing = this.repositories.get(path);
    if (existing) return existing;

    let found: RootLookup;
    try {
      found = await this.git.locateRoot(path);
    } catch (e) {
      if (!opts.silent) vscode.window.showErrorMessage(`IFS Git: ${errorText(e)}`);
      return undefined;
    }
    if (found.kind === "not-repo") {
      if (!opts.silent) {
        vscode.window.showWarningMessage(`IFS Git: '${path}' is not inside a git repository.`, "Initialize Repository")
          .then(choice => { if (choice) vscode.commands.executeCommand("ifsGit.initRepository", path); });
      }
      return undefined;
    }
    if (found.kind === "git-not-found") {
      // Shown even for automatic detection (once per connection): otherwise nothing would ever work, silently.
      if (!opts.silent || !this.reportedOnce.has("git-not-found")) {
        this.reportedOnce.add("git-not-found");
        this.output.appendLine(`git not found at ${found.gitPath}: ${found.message}`);
        showGitNotFound(found.gitPath);
      }
      return undefined;
    }
    if (found.kind === "error") {
      // Git's own message, e.g. "detected dubious ownership in repository ..." with its suggested fix.
      if (!opts.silent || !this.reportedOnce.has(found.message)) {
        this.reportedOnce.add(found.message);
        this.output.appendLine(`git error for ${path}: ${found.message}`);
        vscode.window.showErrorMessage(`IFS Git: git reported an error for '${path}':\n${found.message}`, "Show Output")
          .then(choice => { if (choice) this.output.show(); });
      }
      return undefined;
    }
    const root = found.root;
    const again = this.repositories.get(root);
    if (again) return again;

    const repo = new Repository(root, this.git, this.content, this.output, this.credentials);
    this.repositories.set(root, repo);
    repo.onDidChangeStatus(() => {
      this.updateDecorations();
      if (repo === this.current) this.updateStatusBar();
      this.repoStatusEmitter.fire(repo);
    });
    this.updateContext();
    if (!this.current) this.select(repo);
    try {
      await repo.refresh();
      this.offerAutoFetch(repo).catch(() => undefined);
    } catch (e) {
      vscode.window.showErrorMessage(`IFS Git: cannot read status of ${root}: ${errorText(e)}`);
    }
    if (opts.persist) {
      const roots = this.persisted();
      if (!roots.includes(root)) await this.setPersisted([...roots, root]);
    }
    this.output.appendLine(`Opened repository ${root}`);
    return repo;
  }

  async close(repo: Repository) {
    repo.dispose();
    this.repositories.delete(repo.root);
    this.updateContext();
    if (this.current === repo) this.select(this.repositories.values().next().value);
    await this.setPersisted(this.persisted().filter(r => r !== repo.root));
    this.updateDecorations();
  }

  findByPath(path: string): Repository | undefined {
    let best: Repository | undefined;
    for (const repo of this.repositories.values()) {
      if (repo.contains(path) && (!best || repo.root.length > best.root.length)) best = repo;
    }
    return best;
  }

  private onSaved(uri: vscode.Uri) {
    if (uri.scheme !== "streamfile") return;
    const repo = this.findByPath(uri.path);
    if (repo) repo.refresh().catch(() => undefined);
  }

  /** When a stream file is opened, check (once per directory) whether it belongs to a repository. */
  private autoDetect(uri: vscode.Uri) {
    if (uri.scheme !== "streamfile" || !this.c4i.isConnected) return;
    if (!this.config().get<boolean>("autoDetect", true)) return;
    if (this.findByPath(uri.path)) return;
    const dir = posix.dirname(uri.path);
    if (this.checkedDirs.has(dir)) return;
    this.checkedDirs.add(dir);
    this.open(dir, { persist: true, silent: true }).catch(() => undefined);
  }

  get gitClient(): Git {
    return this.git;
  }

  refreshAll(minAgeMs = 0) {
    const now = Date.now();
    for (const repo of this.repositories.values()) {
      if (now - repo.lastRefresh >= minAgeMs) repo.refresh().catch(() => undefined);
    }
  }

  // ---- decorations (explorer, editor tabs, SCM view) ------------------------

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== "streamfile") return undefined;
    return this.decorated.get(uri.path.toLowerCase())?.decoration;
  }

  private updateDecorations() {
    const next = new Map<string, { path: string; decoration: vscode.FileDecoration }>();
    // Working tree state wins over index state, like VS Code's Git.
    const order: GroupId[] = ["index", "untracked", "workingTree", "merge"];
    for (const repo of this.repositories.values()) {
      for (const group of order) {
        for (const r of repo.groupResources(group)) {
          next.set(r.resourceUri.path.toLowerCase(), { path: r.resourceUri.path, decoration: letterDecoration(r.letter) });
        }
      }
    }
    const changed = new Set<string>([...this.decorated.values(), ...next.values()].map(e => e.path));
    this.decorated = next;
    if (changed.size > BULK_DECORATION_CHANGE) {
      // E.g. thousands of untracked files under node_modules disappearing after a .gitignore change:
      // VS Code can keep stale (propagated) decorations from such a large list, so ask it to
      // re-read all IFS Git decorations instead.
      this.decorationEmitter.fire(undefined);
    } else if (changed.size > 0) {
      this.decorationEmitter.fire([...changed].flatMap(streamfileUriVariants));
    }
  }

  dispose() {
    if (this.autoRefreshTimer) clearInterval(this.autoRefreshTimer);
    if (this.autoFetchTimer) clearInterval(this.autoFetchTimer);
    for (const repo of this.repositories.values()) repo.dispose();
    this.repositories.clear();
    this.disposables.forEach(d => d.dispose());
  }
}

/** Above this many changed files, decorations are refreshed as a whole. */
export const BULK_DECORATION_CHANGE = 500;

// ---- commands ---------------------------------------------------------------

function registerCommands(context: vscode.ExtensionContext, mgr: RepositoryManager, output: vscode.OutputChannel) {
  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, async (...args: any[]) => {
      try {
        await fn(...args);
      } catch (e) {
        const lock = e instanceof GitError ? e.staleLockFile : undefined;
        if (lock && e instanceof GitError && await mgr.gitClient.lockFileExists(e.cwd, lock).catch(() => false)) {
          await offerLockRemoval(mgr, e.cwd, lock);
          return;
        }
        const choice = await vscode.window.showErrorMessage(`IFS Git: ${errorText(e)}`, "Show Output");
        if (choice) output.show();
      }
    }));

  /** Resolve the repository from a command argument (Repository, SourceControl, resource group or URI). */
  const pickRepo = async (arg?: unknown): Promise<Repository | undefined> => {
    const repo = await resolveRepo(arg);
    if (repo) mgr.select(repo);
    return repo;
  };

  const resolveRepo = async (arg?: unknown): Promise<Repository | undefined> => {
    if (arg instanceof Repository) return arg;
    if (arg instanceof Resource) return arg.repository;
    for (const repo of mgr.repositories.values()) {
      if (arg === repo.sourceControl || repo.groupIdOf(arg)) return repo;
    }
    if (arg instanceof vscode.Uri && arg.scheme === "streamfile") {
      const repo = mgr.findByPath(arg.path);
      if (repo) return repo;
    }
    const active = vscode.window.activeTextEditor?.document.uri;
    const repos = [...mgr.repositories.values()];
    if (repos.length === 0) {
      vscode.window.showInformationMessage("No IFS git repository is open. Use 'IFS Git: Open Git Repository...'.");
      return undefined;
    }
    if (repos.length === 1) return repos[0];
    if (active?.scheme === "streamfile") {
      const repo = mgr.findByPath(active.path);
      if (repo) return repo;
    }
    const picked = await vscode.window.showQuickPick(repos.map(r => ({ label: posix.basename(r.root), description: r.root, repo: r })), { placeHolder: "Choose a repository" });
    return picked?.repo;
  };

  /** Resources from a resource-state command: VS Code passes (clicked, ...selected) or (clicked, selected[]). */
  const resourcesFrom = (args: unknown[]): Resource[] => {
    const result: Resource[] = [];
    for (const a of args) {
      if (a instanceof Resource) result.push(a);
      else if (Array.isArray(a)) result.push(...a.filter((x): x is Resource => x instanceof Resource));
    }
    if (result.length > 0) mgr.select(result[0].repository);
    return [...new Set(result)];
  };

  const byRepo = (resources: Resource[]) => {
    const map = new Map<Repository, Resource[]>();
    for (const r of resources) map.set(r.repository, [...(map.get(r.repository) ?? []), r]);
    return map;
  };

  const withSlash = (p: string) => (p.endsWith("/") ? p : p + "/");

  /** A directory from an IFS Browser node, a streamfile: URI or a plain path. */
  const directoryArg = (arg?: any): string | undefined => {
    if (typeof arg === "string") return arg;
    if (arg && typeof arg.path === "string" && !(arg instanceof vscode.Uri)) return arg.path; // IFS Browser node
    if (arg instanceof vscode.Uri && arg.scheme === "streamfile") return arg.path;
    return undefined;
  };

  reg("ifsGit.initRepository", async (arg?: any) => {
    if (!mgr.c4i.isConnected) {
      vscode.window.showErrorMessage("Connect to IBM i with Code for IBM i first.");
      return;
    }
    let path = directoryArg(arg);
    if (!path) {
      path = await pickDirectory({
        title: "IFS Git: Initialize Git Repository",
        acceptLabel: "Initialize repository in",
        initial: withSlash(mgr.c4i.homeDirectory ?? "/home"),
        list: dir => mgr.gitClient.listDirectories(dir),
        repositoriesAccept: false,
      });
    }
    path = path?.trim().replace(/(.)\/+$/, "$1");
    if (!path) return;

    const found = await mgr.gitClient.locateRoot(path).catch(() => undefined);
    if (found?.kind === "repo" && found.root === path) {
      vscode.window.showInformationMessage(`IFS Git: '${path}' is already a git repository.`);
    } else {
      if (found?.kind === "repo") {
        const answer = await vscode.window.showWarningMessage(
          `'${path}' is inside the git repository '${found.root}'. Create a separate repository in it anyway?`,
          { modal: true }, "Initialize");
        if (answer !== "Initialize") return;
      }
      try {
        await mgr.gitClient.init(path);
      } catch (e) {
        vscode.window.showErrorMessage(`IFS Git: ${errorText(e)}`);
        return;
      }
      // Show the new .git directory: refresh just the folder when the command came from the
      // IFS Browser (keeps the tree expanded), else the whole browser.
      const fromBrowser = arg && typeof arg === "object" && !(arg instanceof vscode.Uri) && typeof arg.path === "string";
      Promise.resolve(fromBrowser
        ? vscode.commands.executeCommand("code-for-ibmi.refreshIFSBrowserItem", arg)
        : vscode.commands.executeCommand("code-for-ibmi.refreshIFSBrowser")).catch(() => undefined);
    }
    const repo = await mgr.open(path, { persist: true, silent: false });
    if (repo) {
      mgr.select(repo);
      vscode.commands.executeCommand("workbench.view.scm");
    }
  });

  reg("ifsGit.cloneRepository", async (arg?: any) => {
    if (!mgr.c4i.isConnected) {
      vscode.window.showErrorMessage("Connect to IBM i with Code for IBM i first.");
      return;
    }
    const clip = (await Promise.resolve(vscode.env.clipboard.readText()).catch(() => "")).trim();
    const url = (await vscode.window.showInputBox({
      title: "IFS Git: Clone Repository",
      prompt: "URL of the git repository to clone into the IFS (e.g. the HTTPS address from Azure DevOps' Clone dialog)",
      value: /^(https?:\/\/|ssh:\/\/|git@)\S+$/.test(clip) ? clip : "",
      ignoreFocusOut: true,
    }))?.trim();
    if (!url) return;
    const name = repositoryNameOf(url);
    if (!name) {
      vscode.window.showErrorMessage(`IFS Git: cannot tell the repository name from '${url}'.`);
      return;
    }
    let parent = directoryArg(arg);
    if (!parent) {
      parent = await pickDirectory({
        title: `IFS Git: Clone '${name}' into`,
        acceptLabel: "Clone into",
        initial: withSlash(mgr.c4i.homeDirectory ?? "/home"),
        list: dir => mgr.gitClient.listDirectories(dir),
        repositoriesAccept: false,
      });
    }
    parent = parent?.trim().replace(/(.)\/+$/, "$1");
    if (!parent) return;
    const target = posix.join(parent, name);

    mgr.credentials.setOrigin(target, url);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `IFS Git: cloning ${name} into ${parent}...` },
        () => mgr.credentials.withCredentials(target, creds => mgr.gitClient.clone(parent!, url, name, creds)));
    } catch (e) {
      vscode.window.showErrorMessage(`IFS Git: clone failed. ${errorText(e)}`);
      return;
    }
    const fromBrowser = arg && typeof arg === "object" && !(arg instanceof vscode.Uri) && typeof arg.path === "string";
    Promise.resolve(fromBrowser
      ? vscode.commands.executeCommand("code-for-ibmi.refreshIFSBrowserItem", arg)
      : vscode.commands.executeCommand("code-for-ibmi.refreshIFSBrowser")).catch(() => undefined);
    const repo = await mgr.open(target, { persist: true, silent: false });
    if (repo) {
      mgr.select(repo);
      vscode.commands.executeCommand("workbench.view.scm");
    }
  });

  reg("ifsGit.openRepository", async (arg?: any) => {
    let path = directoryArg(arg);
    if (!path) {
      const active = vscode.window.activeTextEditor?.document.uri;
      const suggestion = active?.scheme === "streamfile" ? posix.dirname(active.path) : mgr.c4i.homeDirectory ?? "/home";
      path = await pickDirectory({
        title: "IFS Git: Open Git Repository",
        acceptLabel: "Open",
        initial: withSlash(suggestion),
        list: dir => mgr.gitClient.listDirectories(dir),
        repositoriesAccept: true,
      });
    }
    if (!path) return;
    const repo = await mgr.open(path.trim(), { persist: true, silent: false });
    if (repo) {
      mgr.select(repo);
      vscode.commands.executeCommand("workbench.view.scm");
    }
  });

  reg("ifsGit.closeRepository", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (repo) await mgr.close(repo);
  });

  reg("ifsGit.refresh", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (repo) await repo.refresh();
  });

  reg("ifsGit.showOutput", () => output.show());

  // Status bar items: act on the repository they show.
  reg("ifsGit.statusBar.selectRepository", async () => {
    const repos = [...mgr.repositories.values()];
    if (repos.length === 0) return;
    const picked = await vscode.window.showQuickPick(
      repos.map(r => ({ label: `$(repo) ${posix.basename(r.root)}`, description: r.root, detail: r.branchName ? `$(git-branch) ${r.branchName}` : undefined, repo: r })),
      { placeHolder: "IFS repository to show in the status bar" });
    if (picked) mgr.select(picked.repo);
  });
  reg("ifsGit.statusBar.checkout", () => {
    const repo = mgr.currentRepository;
    return repo ? vscode.commands.executeCommand("ifsGit.checkout", repo) : undefined;
  });
  reg("ifsGit.statusBar.sync", () => {
    const repo = mgr.currentRepository;
    if (!repo) return;
    return vscode.commands.executeCommand(repo.status?.branch.upstream ? "ifsGit.sync" : "ifsGit.publish", repo);
  });

  reg("ifsGit.forgetCredentials", async () => {
    const count = await mgr.credentials.forgetAll();
    vscode.window.showInformationMessage(count > 0
      ? `IFS Git: removed saved credentials for ${count} remote(s).`
      : "IFS Git: there are no saved credentials.");
  });

  // -- opening files / diffs
  reg("ifsGit.openResource", async (resource: Resource) => {
    const repo = resource.repository;
    mgr.select(repo);
    const rel = resource.relPath;
    const name = posix.basename(rel);
    const fileUri = editorUriFor(resource.resourceUri.path);
    const letter = resource.letter;
    switch (resource.group) {
      case "index": {
        if (letter === "A" || letter === "C") {
          return vscode.commands.executeCommand("vscode.open", toGitUri(repo.root, rel, ""));
        }
        if (letter === "D") {
          return vscode.commands.executeCommand("vscode.open", toGitUri(repo.root, rel, "HEAD"));
        }
        const leftRel = resource.file.origPath ?? rel;
        return vscode.commands.executeCommand("vscode.diff",
          toGitUri(repo.root, leftRel, "HEAD"), toGitUri(repo.root, rel, ""), `${name} (Index)`);
      }
      case "workingTree": {
        if (letter === "D") {
          return vscode.commands.executeCommand("vscode.open", toGitUri(repo.root, rel, ""));
        }
        return vscode.commands.executeCommand("vscode.diff",
          toGitUri(repo.root, rel, ""), fileUri, `${name} (Working Tree)`);
      }
      default:
        if (resource.group === "merge" && vscode.workspace.getConfiguration("ifsGit").get<boolean>("mergeEditor", false)) {
          return vscode.commands.executeCommand("ifsGit.openMergeEditor", resource);
        }
        return vscode.commands.executeCommand("vscode.open", fileUri);
    }
  });

  reg("ifsGit.openMergeEditor", async (arg?: unknown) => {
    const path = arg instanceof Resource ? arg.resourceUri.path
      : arg instanceof vscode.Uri ? arg.path
      : vscode.window.activeTextEditor?.document.uri.scheme === "streamfile" ? vscode.window.activeTextEditor.document.uri.path : undefined;
    const repo = path ? mgr.findByPath(path) : undefined;
    if (!path || !repo) {
      vscode.window.showInformationMessage("IFS Git: open a file with merge conflicts from an IFS repository first.");
      return;
    }
    const rel = repo.relativePath(path);
    const [head, incoming] = await Promise.all([
      mgr.gitClient.commitSummary(repo.root, "HEAD"),
      mgr.gitClient.commitSummary(repo.root, "MERGE_HEAD"),
    ]);
    const input = (stage: string, title: string, commit?: { hash: string; refs: string }) => ({
      uri: toGitUri(repo.root, rel, stage, title),
      title,
      description: commit ? `$(git-commit) ${commit.hash}` : undefined,
      detail: commit?.refs.replace(/^HEAD -> /, "") || undefined,
    });
    try {
      // VS Code's 3-way merge editor, opened the way its own Git extension does (internal command)
      await vscode.commands.executeCommand("_open.mergeEditor", {
        base: toGitUri(repo.root, rel, ":1", "Base"),
        input1: input(":3", "Incoming", incoming),
        input2: input(":2", "Current", head),
        output: editorUriFor(path),
      });
    } catch (e) {
      vscode.window.showErrorMessage("IFS Git: this VS Code cannot open the merge editor for IFS files. " +
        `Use Accept Current / Incoming / Both above each conflict instead. (${errorText(e)})`);
    }
  });

  reg("ifsGit.openFile", async (...args: unknown[]) => {
    for (const r of resourcesFrom(args)) {
      if (r.letter !== "D") await vscode.commands.executeCommand("vscode.open", editorUriFor(r.resourceUri.path));
    }
  });

  reg("ifsGit.openHeadFile", async (...args: unknown[]) => {
    for (const r of resourcesFrom(args)) {
      await vscode.commands.executeCommand("vscode.open", toGitUri(r.repository.root, r.file.origPath ?? r.relPath, "HEAD"));
    }
  });

  // -- staging
  /** Ask before staging conflicted files whose text still has conflict markers, like VS Code's Git. */
  const confirmResolved = async (resources: Resource[]): Promise<boolean> => {
    const unresolved: string[] = [];
    for (const r of resources.filter(r => r.group === "merge")) {
      const doc = await Promise.resolve(vscode.workspace.openTextDocument(editorUriFor(r.resourceUri.path))).catch(() => undefined);
      if (doc && hasConflictMarkers(doc.getText())) unresolved.push(r.relPath);
    }
    if (unresolved.length === 0) return true;
    const what = unresolved.length === 1 ? `'${unresolved[0]}' still contains` : `${unresolved.length} files still contain`;
    const answer = await vscode.window.showWarningMessage(`${what} conflict markers. Stage anyway?`, { modal: true }, "Stage");
    return answer === "Stage";
  };

  reg("ifsGit.stage", async (...args: unknown[]) => {
    for (const [repo, list] of byRepo(resourcesFrom(args))) {
      if (await confirmResolved(list)) await repo.stage(list);
    }
  });
  reg("ifsGit.stageAll", async (group?: unknown) => {
    const repo = await pickRepo(group);
    if (!repo) return;
    const id = repo.groupIdOf(group);
    const resources = id ? repo.groupResources(id)
      : [...repo.groupResources("workingTree"), ...repo.groupResources("untracked"), ...repo.groupResources("merge")];
    if (await confirmResolved(resources)) await repo.stage(resources);
  });
  reg("ifsGit.unstage", async (...args: unknown[]) => {
    for (const [repo, list] of byRepo(resourcesFrom(args))) await repo.unstage(list);
  });
  reg("ifsGit.unstageAll", async (group?: unknown) => {
    const repo = await pickRepo(group);
    if (repo) await repo.unstage(repo.groupResources("index"));
  });

  const confirmDiscard = async (resources: Resource[]): Promise<boolean> => {
    if (resources.length === 0) return false;
    const untracked = resources.filter(r => r.file.kind === "untracked").length;
    const what = resources.length === 1 ? `'${resources[0].relPath}'` : `${resources.length} files`;
    const msg = untracked > 0
      ? `Are you sure you want to DELETE ${what}? Untracked files are removed from the IFS and cannot be restored.`
      : `Are you sure you want to discard changes in ${what}? This cannot be undone.`;
    const ok = untracked > 0 ? "Delete" : "Discard Changes";
    return (await vscode.window.showWarningMessage(msg, { modal: true }, ok)) === ok;
  };

  reg("ifsGit.discard", async (...args: unknown[]) => {
    const resources = resourcesFrom(args);
    if (!(await confirmDiscard(resources))) return;
    for (const [repo, list] of byRepo(resources)) await repo.discard(list);
  });
  reg("ifsGit.discardAll", async (group?: unknown) => {
    const repo = await pickRepo(group);
    if (!repo) return;
    const id = repo.groupIdOf(group) ?? "workingTree";
    const resources = repo.groupResources(id);
    if (!(await confirmDiscard(resources))) return;
    await repo.discard(resources);
  });

  // -- commit
  const doCommit = async (arg: unknown, amend: boolean) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    let message = repo.sourceControl.inputBox.value.trim();
    if (amend && !message) message = await repo.lastCommitMessage();
    if (!message) {
      message = (await vscode.window.showInputBox({ prompt: "Commit message", ignoreFocusOut: true }))?.trim() ?? "";
      if (!message) return;
    }

    const staged = repo.groupResources("index");
    const unstaged = [...repo.groupResources("workingTree"), ...repo.groupResources("untracked")];
    if (staged.length === 0 && !amend) {
      if (unstaged.length === 0) {
        vscode.window.showInformationMessage("There are no changes to commit.");
        return;
      }
      const smart = vscode.workspace.getConfiguration("ifsGit").get<boolean>("enableSmartCommit", false);
      if (!smart) {
        const choice = await vscode.window.showWarningMessage(
          "There are no staged changes to commit. Stage all your changes and commit them directly?",
          { modal: true }, "Yes", "Always");
        if (!choice) return;
        if (choice === "Always") {
          await vscode.workspace.getConfiguration("ifsGit").update("enableSmartCommit", true, vscode.ConfigurationTarget.Global);
        }
      }
      await repo.stage(unstaged);
    }
    await repo.commit(message, { amend });
    repo.sourceControl.inputBox.value = "";
  };
  reg("ifsGit.commit", (arg?: unknown) => doCommit(arg, false));
  reg("ifsGit.commitAmend", (arg?: unknown) => doCommit(arg, true));

  // -- branches
  reg("ifsGit.checkout", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const refs = await repo.refs();
    const localNames = new Set(refs.filter(r => r.type === "local").map(r => r.name));
    type Item = vscode.QuickPickItem & { action?: "create"; ref?: { name: string; type: string } };
    const items: Item[] = [
      { label: "$(plus) Create new branch...", action: "create", alwaysShow: true },
      { label: "", kind: vscode.QuickPickItemKind.Separator },
      ...refs.map(r => ({
        label: `${r.type === "local" ? "$(git-branch)" : r.type === "remote" ? "$(cloud)" : "$(tag)"} ${r.name}`,
        description: r.type === "local" ? (r.name === repo.branchName ? "current" : "") : r.type === "remote" ? "remote branch" : "tag",
        ref: r,
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `Select a branch or tag to checkout (${repo.root})` });
    if (!picked) return;
    if (picked.action === "create") return vscode.commands.executeCommand("ifsGit.createBranch", repo);
    const ref = picked.ref!;
    if (ref.type === "remote") {
      const localName = ref.name.substring(ref.name.indexOf("/") + 1);
      if (localNames.has(localName)) await repo.checkout(localName);
      else await repo.checkoutTracking(ref.name, localName);
    } else {
      await repo.checkout(ref.name);
    }
  });

  reg("ifsGit.createBranch", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const name = await vscode.window.showInputBox({
      prompt: "New branch name (created from the current HEAD)",
      ignoreFocusOut: true,
      validateInput: v => branchNameValid(v.trim()),
    });
    if (name) await repo.createBranch(name.trim());
  });

  const branchNameValid = (v: string) =>
    (/^[^\s~^:?*\[\\]+$/.test(v) && !v.includes("..") && !v.startsWith("-") && !v.endsWith("/") && !v.endsWith(".lock")
      ? undefined : "Invalid branch name");

  /** Split "origin/feature/x" into the remote and branch, using the repository's remote names. */
  const splitRemoteRef = (name: string, remotes: string[]) => {
    const remote = [...remotes].sort((a, b) => b.length - a.length).find(r => name.startsWith(r + "/"));
    return remote ? { remote, branch: name.substring(remote.length + 1) } : undefined;
  };

  reg("ifsGit.merge", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const current = repo.branchName;
    const refs = (await repo.refs()).filter(r => r.type !== "tag" && !(r.type === "local" && r.name === current));
    if (refs.length === 0) {
      vscode.window.showInformationMessage("IFS Git: there is no other branch to merge.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      refs.map(r => ({ label: `${r.type === "local" ? "$(git-branch)" : "$(cloud)"} ${r.name}`, description: r.type === "remote" ? "remote branch" : "", ref: r.name })),
      { placeHolder: `Select a branch to merge into '${current ?? "HEAD"}'` });
    if (!picked) return;
    const { conflicts } = await repo.merge(picked.ref);
    if (conflicts) {
      const n = repo.conflictCount;
      const choice = await vscode.window.showWarningMessage(
        `IFS Git: merging '${picked.ref}' left conflicts in ${n} file${n === 1 ? "" : "s"} (Merge Changes). ` +
        "Resolve them, stage the files and commit, or abort the merge.", "Abort Merge");
      if (choice) await repo.mergeAbort();
    }
  });

  reg("ifsGit.mergeAbort", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    if (!(await repo.mergeInProgress())) {
      vscode.window.showInformationMessage("IFS Git: no merge is in progress.");
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      "Abort the merge? Changes made while resolving conflicts are lost.", { modal: true }, "Abort Merge");
    if (answer) await repo.mergeAbort();
  });

  reg("ifsGit.renameBranch", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const from = repo.branchName;
    if (!from) throw new Error("HEAD is detached; check out a branch first.");
    const to = (await vscode.window.showInputBox({
      prompt: `New name for branch '${from}'`, value: from, ignoreFocusOut: true, validateInput: branchNameValid,
    }))?.trim();
    if (!to || to === from) return;
    const upstream = await repo.upstreamOf(from);
    await repo.renameBranch(from, to);
    if (!upstream) return;
    const answer = await vscode.window.showInformationMessage(
      `Rename '${upstream.branch}' on ${upstream.remote} too? This pushes '${to}' to ${upstream.remote} and deletes '${upstream.branch}' there.`,
      { modal: true }, "Rename on Server", "Only Locally");
    if (answer !== "Rename on Server") return;
    await repo.pushBranch(upstream.remote, to);
    await repo.deleteRemoteBranch(upstream.remote, upstream.branch);
  });

  reg("ifsGit.deleteBranch", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const current = repo.branchName;
    const locals = (await repo.refs()).filter(r => r.type === "local" && r.name !== current);
    if (locals.length === 0) {
      vscode.window.showInformationMessage("IFS Git: there is no other local branch to delete.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      locals.map(r => ({ label: `$(git-branch) ${r.name}`, name: r.name })), { placeHolder: "Select a branch to delete" });
    if (!picked) return;
    const upstream = await repo.upstreamOf(picked.name);
    try {
      await repo.deleteBranch(picked.name, false);
    } catch (e) {
      if (!(e instanceof GitError) || !e.isNotFullyMerged) throw e;
      const force = await vscode.window.showWarningMessage(
        `The branch '${picked.name}' is not fully merged. Delete it anyway? Its commits that are not on another branch will be lost.`,
        { modal: true }, "Force Delete");
      if (!force) return;
      await repo.deleteBranch(picked.name, true);
    }
    if (!upstream) return;
    const remoteRefs = (await repo.refs()).filter(r => r.type === "remote").map(r => r.name);
    if (!remoteRefs.includes(`${upstream.remote}/${upstream.branch}`)) return;
    const answer = await vscode.window.showInformationMessage(
      `Delete '${upstream.branch}' on ${upstream.remote} too?`, { modal: true }, "Delete on Server", "Only Locally");
    if (answer === "Delete on Server") await repo.deleteRemoteBranch(upstream.remote, upstream.branch);
  });

  reg("ifsGit.deleteRemoteBranch", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    const remotes = await repo.remotes();
    const items = (await repo.refs()).filter(r => r.type === "remote")
      .map(r => ({ r, split: splitRemoteRef(r.name, remotes) }))
      .filter(x => x.split)
      .map(x => ({ label: `$(cloud) ${x.r.name}`, ...x.split! }));
    if (items.length === 0) {
      vscode.window.showInformationMessage("IFS Git: there are no remote branches (try Fetch first).");
      return;
    }
    const picked = await vscode.window.showQuickPick(items, { placeHolder: "Select a remote branch to delete" });
    if (!picked) return;
    const answer = await vscode.window.showWarningMessage(
      `Delete the branch '${picked.branch}' on ${picked.remote}? It is removed for everyone using the repository.`,
      { modal: true }, "Delete");
    if (answer) await repo.deleteRemoteBranch(picked.remote, picked.branch);
  });

  // -- remotes
  reg("ifsGit.fetch", async (arg?: unknown) => (await pickRepo(arg))?.fetch());
  reg("ifsGit.pull", async (arg?: unknown) => (await pickRepo(arg))?.pull());
  reg("ifsGit.push", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    if (!repo.status?.branch.upstream) return repo.publish();
    return repo.push();
  });
  reg("ifsGit.publish", async (arg?: unknown) => (await pickRepo(arg))?.publish());
  reg("ifsGit.sync", async (arg?: unknown) => {
    const repo = await pickRepo(arg);
    if (!repo) return;
    if (!repo.status?.branch.upstream) return repo.publish();
    return repo.sync();
  });

  // -- stash
  reg("ifsGit.stash", async (arg?: unknown) => (await pickRepo(arg))?.stash(false));
  reg("ifsGit.stashIncludeUntracked", async (arg?: unknown) => (await pickRepo(arg))?.stash(true));
  reg("ifsGit.stashPop", async (arg?: unknown) => (await pickRepo(arg))?.stashPop());
}

/** A git lock file blocked the operation: explain, and offer to delete it. */
async function offerLockRemoval(mgr: RepositoryManager, root: string, lock: string) {
  const remove = "Delete Lock File";
  const choice = await vscode.window.showErrorMessage(
    `IFS Git: git could not run because the lock file '${lock}' exists. ` +
    "It is usually left behind by an interrupted git command. Delete it if no other git command is running in this repository.",
    remove, "Show Output");
  if (choice === "Show Output") {
    mgr.output.show();
    return;
  }
  if (choice !== remove) return;
  try {
    await mgr.gitClient.removeLockFile(root, lock);
    vscode.window.showInformationMessage(`IFS Git: deleted ${lock}. Run the operation again.`);
    await mgr.findByPath(root)?.refresh();
  } catch (e) {
    vscode.window.showErrorMessage(`IFS Git: ${errorText(e)}`);
  }
}

/** git is not installed where ifsGit.gitPath points: offer the two ways out. */
async function showGitNotFound(gitPath: string) {
  const install = "How to Install git";
  const settings = "Set Path to git";
  const choice = await vscode.window.showErrorMessage(
    `IFS Git: git was not found on the IBM i at '${gitPath}'. ` +
    "Install it from IBM i Open Source (yum install git), or set 'ifsGit.gitPath' to the place where git is installed.",
    install, settings);
  if (choice === install) {
    vscode.env.openExternal(vscode.Uri.parse("https://ibmi-oss-docs.readthedocs.io/en/latest/yum/README.html"));
  } else if (choice === settings) {
    vscode.commands.executeCommand("workbench.action.openSettings", "ifsGit.gitPath");
  }
}
