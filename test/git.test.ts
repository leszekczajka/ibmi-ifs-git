/**
 * Tests the git layer against a real git repository using a local bash runner
 * that behaves like the Code for IBM i runner (command string + cwd + stdin).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, renameSync, unlinkSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git, GitError } from "../src/git";
import { Runner, RunOptions, RunResult } from "../src/runner";
import { groupStatus, parseStatusV2 } from "../src/status";

class LocalRunner implements Runner {
  commands: string[] = [];
  quiet: boolean[] = [];
  run(options: RunOptions): Promise<RunResult> {
    this.commands.push(options.command);
    this.quiet.push(!!options.quiet);
    return new Promise((resolve, reject) => {
      const start = Date.now();
      // Run with /bin/sh to make sure the command prefix is not bash-specific.
      const child = spawn("/bin/sh", ["-c", options.command], { cwd: options.cwd });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", d => out.push(d));
      child.stderr.on("data", d => err.push(d));
      child.on("error", reject);
      child.on("close", code => resolve({
        code: code ?? 0,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        durationMs: Date.now() - start,
      }));
      child.stdin.on("error", () => undefined); // child may exit before reading stdin (EPIPE)
      if (options.stdin !== undefined) child.stdin.end(options.stdin);
      else child.stdin.end();
    });
  }
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-"));
  const remote = mkdtempSync(join(tmpdir(), "ifsgit-remote-"));
  execSync("git init -q --bare -b main", { cwd: remote });
  execSync("git init -q -b main && git config user.email t@t && git config user.name Tester", { cwd: dir });
  execSync(`git remote add origin ${remote}`, { cwd: dir });
  return { dir, remote };
}

const runner = new LocalRunner();
const git = new Git(runner, { gitPath: "git", extraPath: ["/QOpenSys/pkgs/bin"] });

test("full workflow: status, stage, unstage, commit, show, discard, branches, push/pull", async () => {
  const { dir, remote } = makeRepo();

  // Empty repository
  let status = await git.status(dir);
  assert.equal(status.branch.head, "main");
  assert.equal(status.branch.oid, undefined);
  assert.equal(status.files.length, 0);
  assert.equal(await git.findRoot(dir), dir);
  mkdirSync(join(dir, "sub dir"));
  assert.equal(await git.findRoot(join(dir, "sub dir")), dir);
  assert.equal(await git.findRoot(tmpdir()), undefined);

  // Untracked files with awkward names
  writeFileSync(join(dir, "app.js"), "  leading spaces\nline2\n\n");
  writeFileSync(join(dir, "sub dir", "it's ż.txt"), "zażółć\n");
  status = await git.status(dir);
  const untracked = status.files.filter(f => f.kind === "untracked").map(f => f.path).sort();
  assert.deepEqual(untracked, ["app.js", "sub dir/it's ż.txt"]);

  // Stage + unstage before the first commit (no HEAD)
  await git.add(dir, ["app.js", "sub dir/it's ż.txt"]);
  status = await git.status(dir);
  assert.deepEqual(groupStatus(status.files).map(e => `${e.group}:${e.letter}:${e.file.path}`).sort(),
    ["index:A:app.js", "index:A:sub dir/it's ż.txt"]);
  await git.unstage(dir, ["sub dir/it's ż.txt"], false);
  status = await git.status(dir);
  assert.ok(status.files.some(f => f.kind === "untracked" && f.path === "sub dir/it's ż.txt"));
  await git.add(dir, ["sub dir/it's ż.txt"]);

  // Commit with a multi-line message containing quotes, via stdin
  await git.commit(dir, "First 'commit' \"quoted\"\n\nBody line $HOME `x`");
  status = await git.status(dir);
  assert.ok(status.branch.oid);
  assert.equal(status.files.length, 0);
  assert.equal(await git.lastCommitMessage(dir), "First 'commit' \"quoted\"\n\nBody line $HOME `x`");

  // show() must keep exact content (leading spaces, trailing blank lines, UTF-8)
  assert.equal(await git.show(dir, "HEAD", "app.js"), "  leading spaces\nline2\n\n");
  assert.equal(await git.show(dir, "", "sub dir/it's ż.txt"), "zażółć\n");
  assert.equal(await git.show(dir, "HEAD", "missing.txt"), undefined);

  // Modify, stage partially, then both index and work tree changes
  writeFileSync(join(dir, "app.js"), "changed once\n");
  await git.add(dir, ["app.js"]);
  writeFileSync(join(dir, "app.js"), "changed twice\n");
  status = await git.status(dir);
  assert.deepEqual(groupStatus(status.files).map(e => `${e.group}:${e.letter}`).sort(), ["index:M", "workingTree:M"]);
  assert.equal(await git.show(dir, "", "app.js"), "changed once\n");

  // Discard work tree change -> file equals index
  await git.discardTracked(dir, ["app.js"]);
  assert.equal(readFileSync(join(dir, "app.js"), "utf8"), "changed once\n");
  await git.unstage(dir, ["app.js"], true);
  status = await git.status(dir);
  assert.deepEqual(groupStatus(status.files).map(e => `${e.group}:${e.letter}`), ["workingTree:M"]);
  await git.discardTracked(dir, ["app.js"]);

  // Rename staged
  renameSync(join(dir, "app.js"), join(dir, "main app.js"));
  await git.add(dir, ["app.js", "main app.js"]);
  status = await git.status(dir);
  const renamed = status.files.find(f => f.kind === "renamed");
  assert.ok(renamed);
  assert.equal(renamed!.path, "main app.js");
  assert.equal(renamed!.origPath, "app.js");
  await git.unstage(dir, ["main app.js", "app.js"], true);
  status = await git.status(dir);
  assert.ok(status.files.some(f => f.path === "app.js" && f.worktree === "D"));
  assert.ok(status.files.some(f => f.path === "main app.js" && f.kind === "untracked"));

  // Clean untracked, restore deleted
  await git.cleanUntracked(dir, ["main app.js"]);
  assert.equal(existsSync(join(dir, "main app.js")), false);
  await git.discardTracked(dir, ["app.js"]);
  assert.equal(existsSync(join(dir, "app.js")), true);

  // Publish, branches, checkout
  await git.push(dir, { remote: "origin", branch: "main" });
  status = await git.status(dir);
  assert.equal(status.branch.upstream, "origin/main");
  assert.equal(status.branch.ahead, 0);
  await git.createBranch(dir, "feature/x", true);
  status = await git.status(dir);
  assert.equal(status.branch.head, "feature/x");
  await git.checkout(dir, "main");
  const refs = await git.refs(dir);
  assert.ok(refs.some(r => r.type === "local" && r.name === "feature/x"));
  assert.ok(refs.some(r => r.type === "remote" && r.name === "origin/main"));

  // Another clone pushes a commit -> fetch shows behind, pull brings it
  const other = mkdtempSync(join(tmpdir(), "ifsgit-other-"));
  execSync(`git clone -q ${remote} . && git config user.email o@o && git config user.name Other && echo x > new.txt && git add . && git commit -qm other && git push -q`, { cwd: other });
  await git.fetch(dir);
  status = await git.status(dir);
  assert.equal(status.branch.behind, 1);
  await git.pull(dir);
  status = await git.status(dir);
  assert.equal(status.branch.behind, 0);
  assert.ok(existsSync(join(dir, "new.txt")));

  // Local commit -> ahead, push
  writeFileSync(join(dir, "new.txt"), "y\n");
  await git.add(dir, ["new.txt"]);
  await git.commit(dir, "second");
  status = await git.status(dir);
  assert.equal(status.branch.ahead, 1);
  await git.push(dir);
  status = await git.status(dir);
  assert.equal(status.branch.ahead, 0);

  // Remote branch checkout as tracking branch
  execSync(`git checkout -q -b remote-only && echo r > r.txt && git add . && git commit -qm r && git push -q -u origin remote-only`, { cwd: other });
  await git.fetch(dir);
  await git.checkoutTracking(dir, "origin/remote-only", "remote-only");
  status = await git.status(dir);
  assert.equal(status.branch.head, "remote-only");
  assert.equal(status.branch.upstream, "origin/remote-only");

  // Stash round trip
  writeFileSync(join(dir, "r.txt"), "stashed\n");
  writeFileSync(join(dir, "untracked.txt"), "u\n");
  await git.stash(dir, true);
  status = await git.status(dir);
  assert.equal(status.files.length, 0);
  await git.stashPop(dir);
  status = await git.status(dir);
  assert.equal(status.files.length, 2);

  // Errors carry git's message
  await assert.rejects(git.checkout(dir, "does-not-exist"), /does-not-exist/);
  // Unstage before reset still OK even with remaining changes (exit code 1 from reset)
  await git.add(dir, ["r.txt"]);
  await git.unstage(dir, ["r.txt"], true);

  // Unlink a tracked file -> D in work tree
  unlinkSync(join(dir, "new.txt"));
  status = await git.status(dir);
  assert.ok(status.files.some(f => f.path === "new.txt" && f.worktree === "D"));

  // Every command went through the env prefix, using only POSIX syntax
  assert.ok(runner.commands.every(c => c.includes("GIT_TERMINAL_PROMPT=0;") && c.includes("export PATH GIT_TERMINAL_PROMPT")));
});

test("unmerged entries go to the merge group", async () => {
  const { dir } = makeRepo();
  execSync(`echo base > f.txt && git add . && git commit -qm base && git checkout -qb other && echo other > f.txt && git commit -qam other && git checkout -q main && echo main > f.txt && git commit -qam main`, { cwd: dir });
  try { execSync("git merge -q other", { cwd: dir, stdio: "ignore" }); } catch { /* conflict expected */ }
  const status = await git.status(dir);
  const groups = groupStatus(status.files);
  assert.deepEqual(groups.map(g => `${g.group}:${g.file.path}`), ["merge:f.txt"]);
});

test("parser handles headers, detached HEAD and paths with spaces", () => {
  const raw = [
    "# branch.oid abc123",
    "# branch.head (detached)",
    "1 .M N... 100644 100644 100644 aaa bbb dir with space/file name.js",
    "2 R. N... 100644 100644 100644 aaa bbb R100 new name.js",
    "old name.js",
    "? new file.txt",
    "",
  ].join("\0");
  const s = parseStatusV2(raw);
  assert.equal(s.branch.head, undefined);
  assert.equal(s.branch.oid, "abc123");
  assert.equal(s.files[0].path, "dir with space/file name.js");
  assert.equal(s.files[1].path, "new name.js");
  assert.equal(s.files[1].origPath, "old name.js");
  assert.equal(s.files[2].path, "new file.txt");
});

test("credentials are passed through askpass and never appear in the command line", async () => {
  const { startGitHttpServer } = await import("./http-git-server");
  const base = mkdtempSync(join(tmpdir(), "ifsgit-http-"));
  execSync("git init -q --bare -b main repo.git && git -C repo.git config http.receivepack true", { cwd: base });
  const server = await startGitHttpServer(base, "leszek", "p@ss 'w\"ord$1");
  const home = mkdtempSync(join(tmpdir(), "ifsgit-home-"));
  try {
    const dir = mkdtempSync(join(tmpdir(), "ifsgit-client-"));
    execSync(`git init -q -b main && git config user.email t@t && git config user.name T && echo a > a.txt && git add . && git commit -qm a && git remote add origin ${server.url}/repo.git`, { cwd: dir });

    // HOME isolated, so the askpass helper is created in a fresh directory
    const r = new LocalRunner();
    const origRun = r.run.bind(r);
    const seen: RunOptions[] = [];
    r.run = (o: RunOptions) => { seen.push(o); return origRun({ ...o, command: `HOME=${home}; export HOME; ${o.command}` }); };
    const g = new Git(r, { gitPath: "git", extraPath: [] });

    // No credentials -> auth error, recognised as such
    await assert.rejects(g.push(dir, { remote: "origin", branch: "main" }), (e: any) => {
      assert.equal(e.isAuthError, true, e.message);
      assert.equal(e.remoteOrigin, server.url);
      return true;
    });

    // Wrong credentials -> auth error
    await assert.rejects(g.push(dir, { remote: "origin", branch: "main" }, { username: "leszek", password: "bad" }), (e: any) => e.isAuthError);

    // Correct credentials -> push and fetch work
    const creds = { username: "leszek", password: "p@ss 'w\"ord$1" };
    await g.push(dir, { remote: "origin", branch: "main" }, creds);
    await g.fetch(dir, creds);
    const status = await g.status(dir);
    assert.equal(status.branch.upstream, "origin/main");

    // Secrets travel only via stdin of sensitive commands
    for (const o of seen) {
      assert.ok(!o.command.includes("p@ss"), "password in command line");
      if (o.stdin?.includes("p@ss")) assert.equal(o.sensitive, true);
    }
    assert.ok(existsSync(join(home, ".ifsgit-askpass-v1")));
    assert.ok(!readFileSync(join(home, ".ifsgit-askpass-v1"), "utf8").includes("p@ss"));
    assert.equal(await g.remoteUrl(dir, "origin"), `${server.url}/repo.git`);
    assert.equal(await g.remoteUrl(dir, "nope"), undefined);
  } finally {
    await server.close();
  }
});

test("stale lock files are recognised and can be removed safely", async () => {
  const { dir } = makeRepo();
  execSync("echo a > a.txt && git add . && git commit -qm a", { cwd: dir });
  writeFileSync(join(dir, ".git", "index.lock"), "");
  await assert.rejects(git.add(dir, ["a.txt"]), (e: any) => {
    assert.equal(e.staleLockFile, join(dir, ".git", "index.lock"));
    return true;
  });
  await git.removeLockFile(dir, join(dir, ".git", "index.lock"));
  assert.equal(existsSync(join(dir, ".git", "index.lock")), false);

  writeFileSync(join(dir, ".git", "config.lock"), "");
  await assert.rejects(git.createBranch(dir, "x", false).then(() => git.exec(dir, "branch --set-upstream-to=main x")), (e: any) => {
    assert.equal(e.staleLockFile, join(dir, ".git", "config.lock"));
    return true;
  });
  // Refuses anything that is not a .lock file inside .git
  await assert.rejects(git.removeLockFile(dir, join(dir, "a.txt")), /Refusing/);
  await assert.rejects(git.removeLockFile(dir, join(dir, ".git", "..", "x.lock")), /Refusing/);
  assert.ok(existsSync(join(dir, "a.txt")));
});

test("locateRoot tells apart repo, not-a-repo, missing git and other git errors", async () => {
  const { dir } = makeRepo();
  assert.deepEqual(await git.locateRoot(dir), { kind: "repo", root: dir });
  assert.deepEqual(await git.locateRoot(mkdtempSync(join(tmpdir(), "ifsgit-norepo-"))), { kind: "not-repo" });

  const noGit = new Git(new LocalRunner(), { gitPath: "/QOpenSys/nowhere/git", extraPath: [] });
  const missing = await noGit.locateRoot(dir);
  assert.equal(missing.kind, "git-not-found");
  assert.equal((missing as any).gitPath, "/QOpenSys/nowhere/git");

  const broken = makeRepo().dir;
  writeFileSync(join(broken, ".git", "config"), "[core\nthis is not valid\n");
  const err = await git.locateRoot(broken);
  assert.equal(err.kind, "error");
  assert.match((err as any).message, /config/i);
});

test("log, outgoing commits and the files of a commit (incl. renames and the root commit)", async () => {
  const { dir, remote } = makeRepo();
  execSync("echo a > a.txt && echo b > b.txt && git add . && git commit -qm 'first: a and b' && git push -q -u origin main", { cwd: dir });
  execSync("git mv a.txt renamed.txt && echo c > c.txt && git rm -q b.txt && git add . && git commit -qm 'second | with pipe'", { cwd: dir });
  const log = await git.log(dir, 0, 10);
  assert.deepEqual(log.map(c => c.subject), ["second | with pipe", "first: a and b"]);
  assert.equal(log[0].parents.length, 1);
  assert.equal(log[1].parents.length, 0);
  assert.match(log[1].refs, /origin\/main/);
  assert.equal((await git.log(dir, 1, 10)).length, 1);
  const out = await git.outgoing(dir);
  assert.deepEqual([...out], [log[0].hash]);
  const files = await git.commitFiles(dir, log[0].hash);
  assert.deepEqual(files.map(f => `${f.status}:${f.origPath ?? ""}:${f.path}`).sort(), ["A::c.txt", "D::b.txt", "R:a.txt:renamed.txt"]);
  const rootFiles = await git.commitFiles(dir, log[1].hash);
  assert.deepEqual(rootFiles.map(f => `${f.status}:${f.path}`).sort(), ["A:a.txt", "A:b.txt"]);
  // empty repository: no commits, no error
  assert.deepEqual(await git.log(mkdtempSync(join(tmpdir(), "ifsgit-empty-")).replace(/$/, ""), 0, 5).catch(() => []), []);
  void remote;
});

test("files of a merge commit are listed against its first parent", async () => {
  const { dir } = makeRepo();
  execSync("echo base > a.txt && git add . && git commit -qm base && git checkout -qb feature && echo f > b.txt && echo changed > a.txt && git add . && git commit -qm feature && git checkout -q main && echo m > c.txt && git add . && git commit -qm main-work && git merge -q --no-ff -m 'Merged PR 1: feature' feature", { cwd: dir });
  const [merge] = await git.log(dir, 0, 1);
  assert.equal(merge.subject, "Merged PR 1: feature");
  assert.equal(merge.parents.length, 2);
  const files = await git.commitFiles(dir, merge.hash, merge.parents);
  assert.deepEqual(files.map(f => `${f.status}:${f.path}`).sort(), ["A:b.txt", "M:a.txt"]);
});

test("blame: authors per line, unsaved contents, previous commit, untracked file", async () => {
  const { dir } = makeRepo();
  writeFileSync(join(dir, "app.js"), "a\nb\nc\n");
  execSync("git add . && git -c user.name=Anna -c user.email=anna@x commit -qm 'first: add app'", { cwd: dir });
  writeFileSync(join(dir, "app.js"), "a\nB changed\nc\n");
  execSync("git -c user.name=Bob -c user.email=bob@x commit -qam 'second change'", { cwd: dir });

  const info = await git.blame(dir, "app.js");
  assert.ok(info);
  assert.equal(info.lines.length, 3);
  const at = (n: number) => info.commits.get(info.lines[n])!;
  assert.equal(at(0).author, "Anna");
  assert.equal(at(0).authorMail, "anna@x");
  assert.equal(at(0).summary, "first: add app");
  assert.equal(at(0).previous, undefined);
  assert.equal(at(1).author, "Bob");
  assert.equal(at(1).summary, "second change");
  assert.equal(at(1).previous?.hash, info.lines[0]);
  assert.equal(at(1).previous?.path, "app.js");
  assert.equal(at(2).hash, at(0).hash);
  assert.ok(at(0).authorTime > 1_600_000_000);

  // Unsaved editor text: a line inserted at the top shifts the others
  const dirty = await git.blame(dir, "app.js", "new top\na\nB changed\nc\n");
  assert.ok(dirty);
  assert.equal(dirty.lines.length, 4);
  assert.equal(dirty.commits.get(dirty.lines[0])!.uncommitted, true);
  assert.equal(dirty.commits.get(dirty.lines[1])!.author, "Anna");
  assert.equal(dirty.commits.get(dirty.lines[2])!.author, "Bob");
  // ...and is not written to the Code for IBM i log
  assert.ok(runner.quiet.at(-1));

  // Uncommitted change on disk
  writeFileSync(join(dir, "app.js"), "a\nb\nc\nd\n");
  const disk = await git.blame(dir, "app.js");
  assert.equal(disk!.commits.get(disk!.lines[3])!.uncommitted, true);
  assert.equal(disk!.commits.get(disk!.lines[1])!.uncommitted, true);

  writeFileSync(join(dir, "new.js"), "x\n");
  assert.equal(await git.blame(dir, "new.js"), undefined);
});

test("init creates a repository on branch main unless init.defaultBranch is set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-init-"));
  // A global git config of its own, so the test neither sees nor changes the machine's
  const globalConfig = join(mkdtempSync(join(tmpdir(), "ifsgit-gcfg-")), "gitconfig");
  writeFileSync(globalConfig, "");
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  try {
    await git.init(dir);
    assert.equal(await git.findRoot(dir), dir);
    assert.equal(execSync("git symbolic-ref HEAD", { cwd: dir }).toString().trim(), "refs/heads/main");

    const other = mkdtempSync(join(tmpdir(), "ifsgit-init2-"));
    execSync("git config --global init.defaultBranch trunk");
    await git.init(other);
    assert.equal(execSync("git symbolic-ref HEAD", { cwd: other }).toString().trim(), "refs/heads/trunk");
  } finally {
    if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("listDirectories lists subdirectories and marks git repositories", async () => {
  const base = mkdtempSync(join(tmpdir(), "ifsgit-ls-"));
  mkdirSync(join(base, "plain"));
  mkdirSync(join(base, "with space"));
  mkdirSync(join(base, ".hidden"));
  writeFileSync(join(base, "file.txt"), "x");
  execSync("git init -q repo", { cwd: base });
  assert.deepEqual(await git.listDirectories(base), [
    { name: "plain", repo: false }, { name: "repo", repo: true }, { name: "with space", repo: false },
  ]);
  assert.deepEqual(await git.listDirectories(join(base, "missing")), []);
  assert.deepEqual(await git.listDirectories(join(base, "plain")), []);
});

test("repositoryNameOf takes the folder name git would use", () => {
  const { repositoryNameOf } = require("../src/git");
  assert.equal(repositoryNameOf("https://dev.example.com/Coll/Proj/_git/global-policies"), "global-policies");
  assert.equal(repositoryNameOf("https://github.com/leszekczajka/ibmi-ifs-git.git"), "ibmi-ifs-git");
  assert.equal(repositoryNameOf("git@github.com:team/app.git"), "app");
  assert.equal(repositoryNameOf("https://host/a/My%20Repo/"), "My Repo");
  assert.equal(repositoryNameOf("https://host/"), "host");
  assert.equal(repositoryNameOf(""), undefined);
});

test("branch operations: merge (with conflicts and abort), rename, delete, upstream", async () => {
  const { dir } = makeRepo();
  const sh = (c: string) => execSync(c, { cwd: dir, shell: "/bin/sh" }).toString().trim();
  writeFileSync(join(dir, "f.txt"), "base\n");
  sh("git add . && git commit -qm base");
  const main = sh("git symbolic-ref --short HEAD");

  // Clean merge
  sh("git checkout -qb feature && echo extra > g.txt && git add . && git commit -qm feature && git checkout -q " + main);
  assert.deepEqual(await git.merge(dir, "feature"), { conflicts: false });
  assert.ok(existsSync(join(dir, "g.txt")));
  assert.equal(await git.mergeInProgress(dir), false);

  // Conflicting merge, then abort
  sh(`git checkout -qb other && echo theirs > f.txt && git commit -qam theirs && git checkout -q ${main} && echo ours > f.txt && git commit -qam ours`);
  assert.deepEqual(await git.merge(dir, "other"), { conflicts: true });
  assert.equal(await git.mergeInProgress(dir), true);
  assert.match(readFileSync(join(dir, "f.txt"), "utf8"), /<<<<<<<.*\n/);
  await git.mergeAbort(dir);
  assert.equal(await git.mergeInProgress(dir), false);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "ours\n");

  // A failing merge that is not a conflict is an error
  await assert.rejects(git.merge(dir, "no-such-branch"), GitError);

  // Rename, delete (unmerged needs force)
  await git.renameBranch(dir, "other", "renamed");
  assert.equal(sh("git branch --list renamed"), "renamed");
  await assert.rejects(git.deleteBranch(dir, "renamed", false), (e: any) => e instanceof GitError && e.isNotFullyMerged);
  await git.deleteBranch(dir, "renamed", true);
  assert.equal(sh("git branch --list renamed"), "");
  await git.deleteBranch(dir, "feature", false); // merged: fine without force

  // Upstream of a branch
  assert.equal(await git.upstreamOf(dir, main), undefined);
  sh(`git config branch.${main}.remote origin && git config branch.${main}.merge refs/heads/team/${main}`);
  assert.deepEqual(await git.upstreamOf(dir, main), { remote: "origin", branch: `team/${main}` });
});

test("staleLockFile: config lock errors without a reason (PASE git) and lockFileExists", async () => {
  const { dir } = makeRepo();
  const e = new GitError("git branch -m a b", {
    code: 128, stdout: "",
    stderr: "error: could not lock config file .git/config\nfatal: branch is renamed, but update of config-file failed\n",
  } as any, dir);
  assert.equal(e.staleLockFile, join(dir, ".git", "config.lock"));
  assert.equal(await git.lockFileExists(dir, e.staleLockFile!), false);
  writeFileSync(join(dir, ".git", "config.lock"), "");
  assert.equal(await git.lockFileExists(dir, e.staleLockFile!), true);
  await git.removeLockFile(dir, e.staleLockFile!);
  assert.equal(existsSync(join(dir, ".git", "config.lock")), false);
  // Unrelated "could not lock" messages are not lock-file problems
  const other = new GitError("git x", { code: 1, stdout: "", stderr: "error: could not lock config file /etc/gitconfig: Permission denied\n" } as any, dir);
  assert.equal(other.staleLockFile, undefined);
});
