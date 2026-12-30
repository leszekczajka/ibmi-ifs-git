import { Runner, RunResult, shellQuote } from "./runner";
import { parseStatusV2, RepoStatus } from "./status";

export interface Credentials {
  username: string;
  password: string;
}

/** Name of the askpass helper created in the user's home directory on the remote system. */
export const ASKPASS_FILE = ".ifsgit-askpass-v1";

export class GitError extends Error {
  constructor(public readonly command: string, public readonly result: RunResult, public readonly cwd = "") {
    super(GitError.describe(result));
  }

  /**
   * Absolute path of a lock file that blocked the command ("index.lock", "config.lock", ...),
   * typically left behind by an interrupted git process.
   */
  get staleLockFile(): string | undefined {
    const text = this.result.stderr;
    const m = /Unable to create '([^']+\.lock)': File exists/.exec(text)
      ?? /could not lock config file (.+?): File exists/.exec(text)
      // Some git versions (e.g. in PASE) leave out the reason; whether the lock file really
      // exists is checked before offering to delete it (see lockFileExists).
      ?? /could not lock config file (\S+?\.git\/config|\.git\/config)\s*$/m.exec(text);
    if (!m) return undefined;
    let file = m[1].trim();
    if (!file.endsWith(".lock")) file += ".lock";
    if (!file.startsWith("/")) file = (this.cwd.replace(/\/+$/, "") + "/" + file).replace(/\/\.\//g, "/");
    return file;
  }

  /** `git branch -d` refused a branch whose commits are not merged anywhere. */
  get isNotFullyMerged(): boolean {
    return /not fully merged/i.test(this.result.stderr);
  }

  /** True when git failed because it had no (valid) credentials for the remote. */
  get isAuthError(): boolean {
    return isAuthFailure(this.result.stderr);
  }

  /** "https://host[:port]" of the remote that refused the credentials, if git reported it. */
  get remoteOrigin(): string | undefined {
    const m = /'(https?:\/\/[^'\s]+)'/i.exec(this.result.stderr);
    return m ? originOf(m[1]) : undefined;
  }

  static describe(result: RunResult): string {
    const text = (result.stderr || result.stdout).trim();
    const lines = text.split("\n").filter(l => l.trim().length > 0);
    // Last meaningful lines of git output are usually the most informative.
    return lines.slice(-4).join("\n") || `git exited with code ${result.code}`;
  }
}

export interface GitOptions {
  /** Full path of the git executable on the remote system. */
  gitPath: string;
  /** Extra directories prepended to PATH (git needs its helpers, e.g. ssh, on PATH). */
  extraPath: string[];
  /** Called for every executed command (logging). */
  log?: (message: string) => void;
}

export type RootLookup =
  | { kind: "repo"; root: string }
  | { kind: "not-repo" }
  | { kind: "git-not-found"; gitPath: string; message: string }
  | { kind: "error"; message: string };

export interface RefInfo {
  name: string;
  type: "local" | "remote" | "tag";
}

/**
 * Thin, stateless wrapper around git commands executed through a {@link Runner}.
 * All paths passed in are relative to the repository root.
 */
export class Git {
  constructor(private readonly runner: Runner, private readonly options: GitOptions) {}

  private prefix(): string {
    // Assignment + separate export works in bash and in the Bourne/Korn shells used by PASE.
    const assignments: string[] = [];
    const names: string[] = [];
    if (this.options.extraPath.length > 0) {
      assignments.push(`PATH=${this.options.extraPath.map(shellQuote).join(":")}:"$PATH"`);
      names.push("PATH");
    }
    for (const [name, value] of [["GIT_TERMINAL_PROMPT", "0"], ["GIT_OPTIONAL_LOCKS", "0"], ["GIT_PAGER", "cat"], ["PAGER", "cat"]]) {
      assignments.push(`${name}=${value}`);
      names.push(name);
    }
    return `${assignments.join("; ")}; export ${names.join(" ")}; ${shellQuote(this.options.gitPath)} -c core.quotepath=off -c color.ui=false`;
  }

  /**
   * Shell snippet that reads credentials from stdin into environment variables and points
   * GIT_ASKPASS at a small helper script that prints them. The helper contains no secrets;
   * secrets never appear in the command line or in any file.
   */
  private askpassPrefix(): string {
    const lines = [
      `#!$(command -v sh || echo /QOpenSys/usr/bin/sh)`,
      `case "$1" in`,
      `  *[Uu]sername*) printf '%s\\n' "$IFSGIT_USER" ;;`,
      `  *) printf '%s\\n' "$IFSGIT_PASS" ;;`,
      `esac`,
    ];
    // printf arguments are double-quoted so $(command -v sh) expands; the rest is literal.
    const script = lines.map(l => `"${l.replace(/"/g, '\\"').replace(/\$(?!\(command)/g, "\\$")}"`).join(" ");
    const file = `"$HOME/${ASKPASS_FILE}"`;
    return [
      `IFS= read -r IFSGIT_USER`,
      `IFS= read -r IFSGIT_PASS`,
      `export IFSGIT_USER IFSGIT_PASS`,
      `[ -x ${file} ] || { printf '%s\\n' ${script} > ${file} && chmod 700 ${file}; }`,
      `GIT_ASKPASS=${file}`,
      `export GIT_ASKPASS`,
    ].join("; ") + "; ";
  }

  /** Run a git sub-command. `args` are already shell-quoted where needed. */
  async exec(cwd: string, args: string, opts: { stdin?: string; allowFailure?: boolean; credentials?: Credentials; quiet?: boolean } = {}): Promise<RunResult> {
    let command = `${this.prefix()} ${args}`;
    let stdin = opts.stdin;
    if (opts.credentials) {
      if (stdin !== undefined) throw new Error("stdin and credentials cannot be combined");
      command = this.askpassPrefix() + command;
      stdin = `${opts.credentials.username}\n${opts.credentials.password}\n`;
    }
    const result = await this.runner.run({ command, cwd, stdin, sensitive: !!opts.credentials, quiet: opts.quiet });
    this.options.log?.(`[${cwd}] git ${args}${opts.credentials ? ` (as ${opts.credentials.username})` : ""}  → exit ${result.code} (${result.durationMs} ms)` +
      (result.code !== 0 && result.stderr ? `\n${result.stderr.trim()}` : ""));
    if (result.code !== 0 && !opts.allowFailure) {
      throw new GitError(`git ${args}`, result, cwd);
    }
    return result;
  }

  /**
   * Find the repository containing a directory, telling apart "not a repository",
   * "git is not installed at gitPath" and any other git error (with git's own message).
   */
  async locateRoot(directory: string): Promise<RootLookup> {
    const result = await this.exec(directory, "rev-parse --show-toplevel", { allowFailure: true });
    const root = result.stdout.trim();
    if (result.code === 0 && root.length > 0) return { kind: "repo", root };
    const stderr = result.stderr;
    const gitPath = this.options.gitPath;
    const mentionsGit = stderr.includes(gitPath) || result.code === 127;
    if (mentionsGit && (result.code === 126 || result.code === 127 || /not found|No such file or directory|cannot execute|Permission denied/i.test(stderr))) {
      return { kind: "git-not-found", gitPath, message: GitError.describe(result) };
    }
    if (/not a git repository/i.test(stderr)) return { kind: "not-repo" };
    return { kind: "error", message: GitError.describe(result) };
  }

  /**
   * Create an empty repository in `directory` (`git init`). Unless git is configured with
   * init.defaultBranch, the first branch is named `main`, like VS Code's own Git does; older PASE
   * git versions would otherwise use `master` and do not know `git init -b`.
   */
  async init(directory: string): Promise<void> {
    await this.exec(directory, "init");
    const configured = await this.exec(directory, "config --get init.defaultBranch", { allowFailure: true });
    if (!configured.stdout.trim()) await this.exec(directory, "symbolic-ref HEAD refs/heads/main");
  }

  /**
   * Subdirectories of an IFS directory (hidden ones left out), each marked when it holds a git
   * repository (has a .git entry). Empty when the directory does not exist. Plain shell, no git.
   */
  async listDirectories(directory: string, limit = 500): Promise<{ name: string; repo: boolean }[]> {
    const script = `cd ${shellQuote(directory)} 2>/dev/null || exit 0; ` +
      `for d in */; do [ -d "$d" ] || continue; n="\${d%/}"; ` +
      `if [ -e "$n/.git" ]; then echo "R $n"; else echo "D $n"; fi; done | head -n ${limit}`;
    const result = await this.runner.run({ command: script, cwd: "/" });
    return result.stdout.split("\n").filter(l => /^[RD] ./.test(l))
      .map(l => ({ name: l.substring(2), repo: l[0] === "R" }));
  }

  /** Returns the repository root for a directory, or undefined if it is not inside a work tree. */
  async findRoot(directory: string): Promise<string | undefined> {
    const found = await this.locateRoot(directory);
    return found.kind === "repo" ? found.root : undefined;
  }

  async version(cwd: string): Promise<string> {
    const result = await this.exec(cwd, "--version");
    return result.stdout.trim();
  }

  async status(root: string): Promise<RepoStatus> {
    const result = await this.exec(root, "status --porcelain=v2 --branch -z --untracked-files=all");
    return parseStatusV2(result.stdout);
  }

  /**
   * Content of a file at a given ref. `ref` = "HEAD" or "" for the index.
   * Returns undefined if the file does not exist in that ref.
   */
  /** Short hash and ref names of a commit ("HEAD", "MERGE_HEAD", ...), if it exists. */
  async commitSummary(root: string, ref: string): Promise<{ hash: string; refs: string } | undefined> {
    const result = await this.exec(root, `log -1 --format=%h%x1f%D ${shellQuote(ref)} --`, { allowFailure: true });
    if (result.code !== 0 || !result.stdout.trim()) return undefined;
    const [hash, refs = ""] = result.stdout.trim().split("\x1f");
    return { hash, refs };
  }

  async show(root: string, ref: string, path: string): Promise<string | undefined> {
    const spec = `${ref}:${path}`;
    const result = await this.exec(root, `show ${shellQuote(spec)}`, { allowFailure: true });
    if (result.code !== 0) return undefined;
    return result.stdout;
  }

  async add(root: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.exec(root, `add -A -- ${quoteAll(paths)}`);
  }

  async unstage(root: string, paths: string[], hasHead: boolean): Promise<void> {
    if (paths.length === 0) return;
    if (hasHead) {
      await this.exec(root, `reset -q HEAD -- ${quoteAll(paths)}`, { allowFailure: true }).then(r => {
        // `git reset` exits 1 when there are still unstaged changes; that is not an error.
        if (r.code > 1) throw new GitError("git reset", r, root);
      });
    } else {
      await this.exec(root, `rm --cached -r -q -- ${quoteAll(paths)}`);
    }
  }

  /** Discard work tree changes of tracked files (restore them from the index). */
  async discardTracked(root: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.exec(root, `checkout -q -- ${quoteAll(paths)}`);
  }

  /** Delete untracked files. */
  async cleanUntracked(root: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.exec(root, `clean -f -q -- ${quoteAll(paths)}`);
  }

  async commit(root: string, message: string, opts: { amend?: boolean; all?: boolean } = {}): Promise<void> {
    const flags = [opts.amend ? "--amend" : "", opts.all ? "-a" : ""].filter(Boolean).join(" ");
    await this.exec(root, `commit ${flags} -F -`, { stdin: message });
  }

  async lastCommitMessage(root: string): Promise<string> {
    const result = await this.exec(root, "log -1 --format=%B");
    return result.stdout.trim();
  }

  async refs(root: string): Promise<RefInfo[]> {
    const result = await this.exec(root,
      `for-each-ref --sort=-committerdate --format=${shellQuote("%(refname)")} refs/heads refs/remotes refs/tags`);
    const refs: RefInfo[] = [];
    for (const line of result.stdout.split("\n")) {
      const ref = line.trim();
      if (ref.startsWith("refs/heads/")) refs.push({ type: "local", name: ref.substring(11) });
      else if (ref.startsWith("refs/remotes/")) {
        const name = ref.substring(13);
        if (!name.endsWith("/HEAD")) refs.push({ type: "remote", name });
      } else if (ref.startsWith("refs/tags/")) refs.push({ type: "tag", name: ref.substring(10) });
    }
    return refs;
  }

  async checkout(root: string, ref: string): Promise<void> {
    await this.exec(root, `checkout -q ${shellQuote(ref)}`);
  }

  /** Check out a remote branch as a new local tracking branch. */
  async checkoutTracking(root: string, remoteRef: string, localName: string): Promise<void> {
    await this.exec(root, `checkout -q -b ${shellQuote(localName)} --track ${shellQuote(remoteRef)}`);
  }

  async createBranch(root: string, name: string, checkout: boolean): Promise<void> {
    if (checkout) await this.exec(root, `checkout -q -b ${shellQuote(name)}`);
    else await this.exec(root, `branch ${shellQuote(name)}`);
  }

  /**
   * Merge `ref` into the current branch without opening an editor for the message.
   * Conflicts are not an error: the merge stays in progress (see {@link mergeInProgress}).
   */
  async merge(root: string, ref: string): Promise<{ conflicts: boolean }> {
    const result = await this.exec(root, `merge --no-edit ${shellQuote(ref)}`, { allowFailure: true });
    if (result.code === 0) return { conflicts: false };
    if (await this.mergeInProgress(root)) return { conflicts: true };
    throw new GitError(`git merge --no-edit ${ref}`, result, root);
  }

  async mergeInProgress(root: string): Promise<boolean> {
    const result = await this.exec(root, "rev-parse -q --verify MERGE_HEAD", { allowFailure: true });
    return result.code === 0;
  }

  async mergeAbort(root: string): Promise<void> {
    await this.exec(root, "merge --abort");
  }

  async renameBranch(root: string, from: string, to: string): Promise<void> {
    await this.exec(root, `branch -m ${shellQuote(from)} ${shellQuote(to)}`);
  }

  /** `git branch -d` (refuses an unmerged branch, see GitError.isNotFullyMerged) or `-D` with force. */
  async deleteBranch(root: string, name: string, force: boolean): Promise<void> {
    await this.exec(root, `branch ${force ? "-D" : "-d"} ${shellQuote(name)}`);
  }

  async deleteRemoteBranch(root: string, remote: string, branch: string, credentials?: Credentials): Promise<void> {
    await this.exec(root, `push ${shellQuote(remote)} --delete ${shellQuote(branch)}`, { credentials });
  }

  /** The remote branch a local branch tracks ("origin" + "feature"), if it has one. */
  async upstreamOf(root: string, branch: string): Promise<{ remote: string; branch: string } | undefined> {
    const remote = (await this.exec(root, `config --get ${shellQuote(`branch.${branch}.remote`)}`, { allowFailure: true })).stdout.trim();
    const merge = (await this.exec(root, `config --get ${shellQuote(`branch.${branch}.merge`)}`, { allowFailure: true })).stdout.trim();
    if (!remote || remote === "." || !merge.startsWith("refs/heads/")) return undefined;
    return { remote, branch: merge.substring("refs/heads/".length) };
  }

  /** `git clone <url> <name>` run in `parent`; the repository ends up in parent/name. */
  async clone(parent: string, url: string, name: string, credentials?: Credentials): Promise<void> {
    await this.exec(parent, `clone -- ${shellQuote(url)} ${shellQuote(name)}`, { credentials });
  }

  async fetch(root: string, credentials?: Credentials): Promise<void> {
    await this.exec(root, "fetch --prune", { credentials });
  }

  async pull(root: string, credentials?: Credentials): Promise<void> {
    await this.exec(root, "pull --no-edit", { credentials });
  }

  async push(root: string, setUpstream?: { remote: string; branch: string }, credentials?: Credentials): Promise<void> {
    if (setUpstream) {
      const { remote, branch } = setUpstream;
      // Explicit "branch:branch" refspec: older git versions (as shipped for PASE) do not set the
      // upstream for a "HEAD:..." refspec, so we also set it explicitly afterwards.
      await this.exec(root, `push -u ${shellQuote(remote)} ${shellQuote(`refs/heads/${branch}:refs/heads/${branch}`)}`, { credentials });
      await this.exec(root, `branch --set-upstream-to=${shellQuote(`${remote}/${branch}`)} ${shellQuote(branch)}`);
    } else {
      await this.exec(root, "push", { credentials });
    }
  }

  /**
   * Delete a stale git lock file. Only files ending in ".lock" inside the repository's
   * .git directory are accepted.
   */
  async lockFileExists(root: string, file: string): Promise<boolean> {
    const result = await this.runner.run({ command: `test -e ${shellQuote(file)}`, cwd: root });
    return result.code === 0;
  }

  async removeLockFile(root: string, file: string): Promise<void> {
    const gitDir = root.replace(/\/+$/, "") + "/.git/";
    if (!file.endsWith(".lock") || !file.startsWith(gitDir) || file.includes("/../")) {
      throw new Error(`Refusing to delete '${file}'.`);
    }
    const result = await this.runner.run({ command: `rm -f -- ${shellQuote(file)}`, cwd: root });
    this.options.log?.(`[${root}] rm -f ${file}  → exit ${result.code}`);
    if (result.code !== 0) throw new GitError(`rm ${file}`, result, root);
  }

  /** Commits reachable from HEAD, newest first. */
  async log(root: string, skip: number, count: number): Promise<CommitInfo[]> {
    const format = "%H%x1f%h%x1f%an%x1f%aI%x1f%D%x1f%s%x1f%P%x1e";
    const result = await this.exec(root, `log --skip=${Math.max(0, skip | 0)} -n ${Math.max(1, count | 0)} --format=${shellQuote(format)} HEAD --`, { allowFailure: true });
    if (result.code !== 0) return []; // e.g. no commits yet
    return parseLog(result.stdout);
  }

  /** Ids of commits on HEAD that are not on its upstream (not pushed yet). */
  async outgoing(root: string): Promise<Set<string>> {
    const result = await this.exec(root, "rev-list @{upstream}..HEAD --", { allowFailure: true });
    if (result.code !== 0) return new Set();
    return new Set(result.stdout.split("\n").map(l => l.trim()).filter(Boolean));
  }

  /**
   * Files changed by a commit, compared with its first parent (everything for a root commit).
   * Merge commits included: `diff-tree` alone prints nothing for a merge, so the first parent
   * is compared explicitly, like VS Code's Git and Azure DevOps do.
   */
  async commitFiles(root: string, hash: string, parents: string[] = []): Promise<CommitFile[]> {
    const command = parents.length === 0
      ? `diff-tree --no-commit-id --root -r -M --name-status -z ${shellQuote(hash)} --`
      : `diff --name-status -z -M ${shellQuote(parents[0])} ${shellQuote(hash)} --`;
    const result = await this.exec(root, command);
    return parseNameStatus(result.stdout);
  }

  /** Commit id of HEAD, or undefined in a repository without commits. */
  async head(root: string): Promise<string | undefined> {
    const result = await this.exec(root, "rev-parse --verify -q HEAD", { allowFailure: true });
    return result.code === 0 ? result.stdout.trim() || undefined : undefined;
  }

  /** Paths (relative to root) that differ between two commits. */
  async changedBetween(root: string, from: string, to: string): Promise<string[]> {
    if (from === to) return [];
    const result = await this.exec(root, `diff --name-only -z ${shellQuote(from)} ${shellQuote(to)} --`, { allowFailure: true });
    if (result.code !== 0) return [];
    return result.stdout.split("\0").filter(Boolean);
  }

  /** URL of a remote, or undefined if it does not exist. */
  async remoteUrl(root: string, remote: string): Promise<string | undefined> {
    const result = await this.exec(root, `remote get-url ${shellQuote(remote)}`, { allowFailure: true });
    return result.code === 0 ? result.stdout.trim() || undefined : undefined;
  }

  async remotes(root: string): Promise<string[]> {
    const result = await this.exec(root, "remote");
    return result.stdout.split("\n").map(s => s.trim()).filter(Boolean);
  }

  /**
   * Line-by-line authorship of a file (`git blame --porcelain`). With `contents`, blames that text
   * (the editor's unsaved buffer) instead of the file on disk, so line numbers match the editor;
   * its changed lines come back as uncommitted. Undefined when git cannot blame the file
   * (untracked, no commits yet, ...).
   */
  async blame(root: string, path: string, contents?: string): Promise<BlameInfo | undefined> {
    const args = `blame --porcelain${contents !== undefined ? " --contents -" : ""} -- ${shellQuote(path)}`;
    const result = await this.exec(root, args, { stdin: contents, allowFailure: true, quiet: contents !== undefined });
    if (result.code !== 0) return undefined;
    return parseBlame(result.stdout);
  }

  async stash(root: string, includeUntracked: boolean): Promise<void> {
    await this.exec(root, `stash push ${includeUntracked ? "-u" : ""}`);
  }

  async stashPop(root: string): Promise<void> {
    await this.exec(root, "stash pop");
  }
}

export interface CommitInfo {
  hash: string;
  shortHash: string;
  author: string;
  /** ISO 8601 author date */
  date: string;
  /** Ref names pointing at the commit, as printed by %D ("HEAD -> main, origin/main") */
  refs: string;
  subject: string;
  parents: string[];
}

export interface CommitFile {
  /** A, M, D, R, C, T */
  status: string;
  path: string;
  /** Previous path for renames and copies */
  origPath?: string;
}

export function parseLog(raw: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const record of raw.split("\x1e")) {
    const text = record.replace(/^\n+/, "");
    if (!text) continue;
    const [hash, shortHash, author, date, refs, subject, parents] = text.split("\x1f");
    if (!hash) continue;
    commits.push({ hash, shortHash, author, date, refs: refs ?? "", subject: subject ?? "", parents: (parents ?? "").trim().split(" ").filter(Boolean) });
  }
  return commits;
}

/** Parse `git diff-tree --name-status -z` output. */
export function parseNameStatus(raw: string): CommitFile[] {
  const tokens = raw.split("\0");
  const files: CommitFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const status = code[0];
    if (status === "R" || status === "C") {
      const origPath = tokens[++i];
      const path = tokens[++i];
      if (path) files.push({ status, path, origPath });
    } else {
      const path = tokens[++i];
      if (path) files.push({ status, path });
    }
  }
  return files;
}

/** Recognise git's messages for missing or rejected HTTP credentials. */
export interface BlameCommit {
  hash: string;
  author: string;
  authorMail: string;
  /** Seconds since the epoch. */
  authorTime: number;
  summary: string;
  /** Path of the file in this commit. */
  path: string;
  /** Commit and path the lines came from, for "changes in this commit" (absent for the first version). */
  previous?: { hash: string; path: string };
  /** Lines not committed yet (changes in the working tree or the editor). */
  uncommitted: boolean;
}

export interface BlameInfo {
  /** Commit hash per line, index 0 = line 1. */
  lines: string[];
  commits: Map<string, BlameCommit>;
}

const ZERO_HASH = /^0+$/;

/** Parse `git blame --porcelain` output. */
export function parseBlame(raw: string): BlameInfo {
  const commits = new Map<string, BlameCommit>();
  const lines: string[] = [];
  const rows = raw.split("\n");
  let i = 0;
  while (i < rows.length) {
    const header = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)(?: \d+)?$/.exec(rows[i]);
    if (!header) { i++; continue; }
    const hash = header[1];
    const finalLine = parseInt(header[2], 10);
    let commit = commits.get(hash);
    if (!commit) {
      commit = { hash, author: "", authorMail: "", authorTime: 0, summary: "", path: "", uncommitted: ZERO_HASH.test(hash) };
      commits.set(hash, commit);
    }
    i++;
    // Key/value lines follow until the line content, which starts with a tab.
    for (; i < rows.length && !rows[i].startsWith("\t"); i++) {
      const row = rows[i];
      const space = row.indexOf(" ");
      const key = space < 0 ? row : row.substring(0, space);
      const value = space < 0 ? "" : row.substring(space + 1);
      switch (key) {
        case "author": commit.author = value; break;
        case "author-mail": commit.authorMail = value.replace(/^<|>$/g, ""); break;
        case "author-time": commit.authorTime = parseInt(value, 10) || 0; break;
        case "summary": commit.summary = value; break;
        case "filename": commit.path = value; break;
        case "previous": {
          const sp = value.indexOf(" ");
          if (sp > 0) commit.previous = { hash: value.substring(0, sp), path: value.substring(sp + 1) };
          break;
        }
      }
    }
    i++; // the content line
    lines[finalLine - 1] = hash;
  }
  return { lines, commits };
}

export function isAuthFailure(stderr: string): boolean {
  return /could not read (Username|Password)|terminal prompts disabled|Authentication failed|HTTP Basic: Access denied|The requested URL returned error: 401|invalid username or password/i.test(stderr);
}

/** "https://user@host:port/path" → "https://host:port"; undefined for non-HTTP URLs. */
/**
 * Folder name git would give a clone of `url`: the last path segment without ".git"
 * ("https://host/Coll/Proj/_git/my-repo" → "my-repo", "git@host:team/app.git" → "app").
 */
export function repositoryNameOf(url: string): string | undefined {
  const path = url.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const name = path.split(/[/:\\]/).pop();
  return name && !/^\.+$/.test(name) ? decodeURIComponent(name) : undefined;
}

export function originOf(url: string): string | undefined {
  const m = /^(https?):\/\/(?:[^@/]*@)?([^/?#]+)/i.exec(url.trim());
  return m ? `${m[1].toLowerCase()}://${m[2].toLowerCase()}` : undefined;
}

function quoteAll(paths: string[]): string {
  return paths.map(shellQuote).join(" ");
}
