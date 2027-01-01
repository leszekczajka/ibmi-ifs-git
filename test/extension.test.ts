/**
 * Runs the extension against the vscode mock and a fake Code for IBM i whose
 * sendCommand executes commands locally (like PASE would over SSH).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { activate, managerForTests } from "../src/extension";

const mock = vscode as any;
const rec = mock.recorded;

function fakeSendCommand(opts: { command: string; directory?: string; stdin?: string; onStdout?: (b: Buffer) => void; onStderr?: (b: Buffer) => void }) {
  return new Promise<any>((resolve) => {
    const child = spawn("/bin/sh", ["-c", opts.command], { cwd: opts.directory });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { opts.onStdout?.(d); stdout += d; });
    child.stderr.on("data", d => { opts.onStderr?.(d); stderr += d; });
    child.on("close", code => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.on("error", () => undefined); // child may exit before reading stdin (EPIPE)
    child.stdin.end(opts.stdin ?? "");
  });
}

const subscribers: Record<string, Function[]> = {};
const sentThroughC4i: string[] = [];
const testHome = mkdtempSync(join(tmpdir(), "ifsgit-exthome-"));
const withHome = (cmd: string) => `HOME=${testHome}; export HOME; ${cmd}`;
const connection = {
  currentHost: "devlab", currentUser: "PG_LESZEK",
  // Code for IBM i logs command + stdin of sendCommand
  sendCommand: (o: any) => { sentThroughC4i.push(o.command + "\n" + (o.stdin ?? "")); return fakeSendCommand({ ...o, command: withHome(o.command) }); },
  // node-ssh client: cd + command, no logging
  client: { execCommand: (command: string, o: any) => fakeSendCommand({ command: withHome(command), directory: o.cwd, stdin: o.stdin, onStdout: o.onStdout, onStderr: o.onStderr }) },
  getConfig: () => ({ homeDirectory: "/home" }),
};
mock.fakeExtensions.set("halcyontechltd.code-for-ibmi", {
  isActive: true,
  exports: {
    instance: {
      getConnection: () => connection,
      subscribe: (_c: any, event: string, _n: string, fn: Function) => { (subscribers[event] ??= []).push(fn); },
    },
  },
});

const globalStateData: Record<string, any> = {};
const secrets = new Map<string, string>();
const context: any = {
  subscriptions: [],
  secrets: {
    get: async (k: string) => secrets.get(k),
    store: async (k: string, v: string) => { secrets.set(k, v); },
    delete: async (k: string) => { secrets.delete(k); },
  },
  globalState: {
    get: (k: string, d: any) => globalStateData[k] ?? d,
    update: async (k: string, v: any) => { globalStateData[k] = v; },
  },
};

const run = (id: string, ...args: any[]) => vscode.commands.executeCommand(id, ...args);
const branchItem = () => rec.statusItems.find((i: any) => i.id === "ifsGit.branch");
const repoItem = () => rec.statusItems.find((i: any) => i.id === "ifsGit.repository");
const branchText = () => (branchItem()?.visible ? branchItem().text : "");
const tick = () => new Promise(r => setTimeout(r, 50));

test("extension end-to-end with fake Code for IBM i", async () => {
  rec.config["ifsGit.gitPath"] = "git";
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-ext-"));
  execSync("git init -q -b main && git config user.email t@t && git config user.name T && echo one > a.js && git add . && git commit -qm init", { cwd: dir });

  await activate(context);
  assert.ok(rec.commands.has("ifsGit.commit"));

  // Open repository through the input box
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  assert.equal(rec.sourceControls.length, 1, JSON.stringify(rec.messages));
  const sc = rec.sourceControls[0];
  assert.equal(sc.rootUri, undefined);
  assert.match(sc.label, /^IFS: ifsgit-ext-/);
  assert.deepEqual(globalStateData["ifsGit.repositories"], { "devlab|PG_LESZEK": [dir] });
  const group = (id: string) => sc.groups.find((g: any) => g.id === id);
  assert.equal(sc.count, 0);
  assert.match(branchText(), /main/);

  // Change files, refresh
  writeFileSync(join(dir, "a.js"), "two\n");
  writeFileSync(join(dir, "b.js"), "new\n");
  await run("ifsGit.refresh", sc);
  assert.equal(group("workingTree").resourceStates.length, 1);
  assert.equal(group("untracked").resourceStates.length, 1);
  assert.equal(sc.count, 2);
  const aRes = group("workingTree").resourceStates[0];
  assert.equal(aRes.resourceUri.scheme, "streamfile");
  assert.equal(aRes.resourceUri.path, join(dir, "a.js"));

  // Decorations
  const deco = rec.decorationProviders[0].provideFileDecoration(aRes.resourceUri);
  assert.equal(deco.badge, "M");
  assert.equal(deco.propagate, true); // parent folders show that they contain changes

  // Quick diff original + content provider (index content)
  const original = sc.quickDiffProvider.provideOriginalResource(aRes.resourceUri);
  assert.equal(original.scheme, "ifsgit");
  const content = await rec.contentProviders.get("ifsgit").provideTextDocumentContent(original);
  assert.equal(content, "one\n");
  assert.equal(sc.quickDiffProvider.provideOriginalResource(group("untracked").resourceStates[0].resourceUri), undefined);
  // Editors opened by Code for IBM i carry a query; quick diff must work for every variant
  for (const query of ["", "readonly=false", "readonly=true"]) {
    const u = vscode.Uri.from({ scheme: "streamfile", path: join(dir, "a.js"), query });
    assert.equal(sc.quickDiffProvider.provideOriginalResource(u)?.scheme, "ifsgit", query);
  }
  assert.equal(sc.quickDiffProvider.provideOriginalResource(vscode.Uri.from({ scheme: "streamfile", path: "/elsewhere/a.js" })), undefined);
  assert.equal(aRes.resourceUri.query, "readonly=false");

  // Open changes -> vscode.diff with index on the left
  rec.executed.length = 0;
  await run("ifsGit.openResource", aRes);
  const diff = rec.executed.find((e: any) => e.id === "vscode.diff");
  assert.ok(diff);
  assert.equal(diff.args[1].path, join(dir, "a.js"));
  assert.equal(diff.args[1].query, "readonly=false");
  // If the file is already open (e.g. from IFS Browser), reuse that editor's URI
  const openUri = vscode.Uri.from({ scheme: "streamfile", path: join(dir, "a.js"), query: "readonly=false&x=1" });
  (vscode.workspace as any).textDocuments = [{ uri: openUri }];
  rec.executed.length = 0;
  await run("ifsGit.openResource", aRes);
  assert.equal(rec.executed.find((e: any) => e.id === "vscode.diff").args[1], openUri);
  (vscode.workspace as any).textDocuments = [];

  // Stage one resource (VS Code passes clicked + selected array)
  await run("ifsGit.stage", aRes, [aRes]);
  assert.equal(group("index").resourceStates.length, 1);
  assert.equal(group("workingTree").resourceStates.length, 0);

  // Unstage via group command
  await run("ifsGit.unstageAll", group("index"));
  assert.equal(group("index").resourceStates.length, 0);

  // Stage all from the untracked group
  await run("ifsGit.stageAll", group("untracked"));
  assert.equal(group("index").resourceStates.length, 1);

  // Commit with only some staged: commits staged only
  sc.inputBox.value = "add b";
  await run("ifsGit.commit", sc);
  assert.equal(sc.inputBox.value, "");
  assert.equal(execSync("git log -1 --format=%s", { cwd: dir }).toString().trim(), "add b");
  assert.equal(group("workingTree").resourceStates.length, 1);

  // Smart commit prompt: nothing staged -> ask -> "Yes" stages all and commits
  sc.inputBox.value = "commit all";
  rec.warningAnswers.push("Yes");
  await run("ifsGit.commit", sc);
  assert.equal(sc.count, 0);
  assert.equal(execSync("git log -1 --format=%s", { cwd: dir }).toString().trim(), "commit all");

  // Discard with confirmation
  writeFileSync(join(dir, "a.js"), "garbage\n");
  await run("ifsGit.refresh", sc);
  const res = group("workingTree").resourceStates[0];
  rec.warningAnswers.push("Discard Changes");
  await run("ifsGit.discard", res, [res]);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "two\n");
  assert.equal(sc.count, 0);

  // Create branch & checkout via quick pick
  rec.inputBoxAnswers.push("feature/test");
  await run("ifsGit.createBranch", sc);
  assert.match(branchText(), /feature\/test/);
  rec.quickPickAnswers.push((items: any[]) => items.find(i => i.ref?.name === "main"));
  await run("ifsGit.checkout", sc);
  assert.match(branchText(), /\bmain\b/);

  // Errors are reported, not thrown
  rec.quickPickAnswers.push((items: any[]) => items.find(i => i.ref?.name === "feature/test"));
  writeFileSync(join(dir, "a.js"), "dirty\n");
  execSync("git checkout -q feature/test && git commit -qam 'conflicting' && git checkout -q main", { cwd: dir, stdio: "ignore" }); // a.js now dirty vs feature
  writeFileSync(join(dir, "a.js"), "dirty again\n");
  rec.messages.length = 0;
  await run("ifsGit.checkout", sc);
  assert.ok(rec.messages.some((m: any) => m.level === "error" && /IFS Git:/.test(m.text)), JSON.stringify(rec.messages));

  // Disconnect closes, reconnect restores from persisted state
  subscribers["disconnected"].forEach(f => f());
  assert.equal(sc.disposed, true);
  subscribers["connected"].forEach(f => f());
  for (let i = 0; i < 100 && rec.sourceControls.length < 2; i++) await tick();
  assert.equal(rec.sourceControls.length, 2);
  assert.equal(rec.sourceControls[1].label, sc.label);

  // Close repository removes it from persisted state
  await run("ifsGit.closeRepository", rec.sourceControls[1]);
  assert.deepEqual(globalStateData["ifsGit.repositories"], { "devlab|PG_LESZEK": [] });
});

test("remote operations ask for credentials once and remember them", async () => {
  const { startGitHttpServer } = await import("./http-git-server");
  const base = mkdtempSync(join(tmpdir(), "ifsgit-exthttp-"));
  execSync("git init -q --bare -b main repo.git && git -C repo.git config http.receivepack true", { cwd: base });
  const server = await startGitHttpServer(base, "leszek", "s3cret-PAT");
  try {
    const dir = mkdtempSync(join(tmpdir(), "ifsgit-extclient-"));
    execSync(`git init -q -b main && git config user.email t@t && git config user.name T && echo a > a.txt && git add . && git commit -qm a && git remote add origin ${server.url}/repo.git`, { cwd: dir });
    rec.inputBoxAnswers.push(dir);
    await run("ifsGit.openRepository");
    const sc = rec.sourceControls[rec.sourceControls.length - 1];

    // First publish: auth failure -> asks username + password -> succeeds
    rec.messages.length = 0;
    rec.inputBoxAnswers.push("leszek", "s3cret-PAT");
    await run("ifsGit.publish", sc);
    assert.deepEqual(rec.messages.filter((m: any) => m.level === "error"), []);
    assert.equal(rec.inputBoxAnswers.length, 0);
    assert.equal(execSync("git rev-parse --abbrev-ref main@{upstream}", { cwd: dir }).toString().trim(), "origin/main");
    assert.equal(JSON.parse(secrets.get(`ifsGit.credentials:${server.url}`)!).username, "leszek");

    // Next push uses remembered credentials without asking
    writeFileSync(join(dir, "a.txt"), "b\n");
    execSync("git commit -qam b", { cwd: dir });
    await run("ifsGit.push", sc);
    assert.deepEqual(rec.messages.filter((m: any) => m.level === "error"), []);
    assert.equal(execSync("git status -sb", { cwd: dir }).toString().includes("ahead"), false);

    // The password never went through Code for IBM i's logged sendCommand
    assert.ok(sentThroughC4i.length > 0);
    assert.ok(sentThroughC4i.every(c => !c.includes("s3cret-PAT")));

    // Wrong saved password -> asks again with the username prefilled; cancel -> error shown
    secrets.set(`ifsGit.credentials:${server.url}`, JSON.stringify({ username: "leszek", password: "old" }));
    // new manager state: forget the session cache via the command, then store a wrong one
    await run("ifsGit.forgetCredentials");
    assert.equal(secrets.size, 0);
    secrets.set(`ifsGit.credentials:${server.url}`, JSON.stringify({ username: "leszek", password: "old" }));
    rec.messages.length = 0;
    rec.inputBoxAnswers.push(undefined);
    await run("ifsGit.fetch", sc);
    assert.ok(rec.messages.some((m: any) => m.level === "error" && /Authentication failed|could not read/i.test(m.text)), JSON.stringify(rec.messages));
    assert.equal(secrets.has(`ifsGit.credentials:${server.url}`), false, "rejected credentials are forgotten");
  } finally {
    await server.close();
  }
});

test("a stale lock file is reported with an offer to delete it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-extlock-"));
  execSync("git init -q -b main && git config user.email t@t && git config user.name T && echo a > a.txt && git add . && git commit -qm a && echo b > a.txt", { cwd: dir });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const sc = rec.sourceControls[rec.sourceControls.length - 1];
  const res = sc.groups.find((g: any) => g.id === "workingTree").resourceStates[0];
  writeFileSync(join(dir, ".git", "index.lock"), "");
  rec.messages.length = 0;
  rec.errorAnswers.push("Delete Lock File");
  await run("ifsGit.stage", res, [res]);
  assert.ok(rec.messages.some((m: any) => m.level === "error" && m.text.includes("index.lock")), JSON.stringify(rec.messages));
  assert.equal(existsSync(join(dir, ".git", "index.lock")), false);
  await run("ifsGit.stage", res, [res]);
  assert.equal(sc.groups.find((g: any) => g.id === "index").resourceStates.length, 1);
});

test("status bar follows the repository of the active editor", async () => {
  const a = mkdtempSync(join(tmpdir(), "ifsgit-sba-"));
  const b = mkdtempSync(join(tmpdir(), "ifsgit-sbb-"));
  execSync("git init -q -b alpha && git config user.email t@t && git config user.name T && echo a > a.txt && git add . && git commit -qm a", { cwd: a });
  execSync("git init -q -b beta && git config user.email t@t && git config user.name T && echo b > b.txt && git add . && git commit -qm b", { cwd: b });
  rec.inputBoxAnswers.push(a);
  await run("ifsGit.openRepository");
  assert.match(branchText(), /alpha/);
  rec.inputBoxAnswers.push(b);
  await run("ifsGit.openRepository");
  assert.match(branchText(), /beta/);

  const editorFor = (path: string) => ({ document: { uri: vscode.Uri.from({ scheme: "streamfile", path, query: "readonly=false" }) }, setDecorations() {} });
  rec.activeEditorListeners.forEach((l: any) => l(editorFor(join(a, "a.txt"))));
  assert.match(branchText(), /alpha/);
  rec.activeEditorListeners.forEach((l: any) => l(editorFor(join(b, "b.txt"))));
  assert.match(branchText(), /beta/);
  // Non-IFS editor: keep the last one
  rec.activeEditorListeners.forEach((l: any) => l({ document: { uri: vscode.Uri.file("/tmp/x.txt") }, setDecorations() {} }));
  assert.match(branchText(), /beta/);
  // Command on a repository's title bar selects it
  const scA = rec.sourceControls.find((s: any) => s.label.endsWith(a.split("/").pop()));
  await run("ifsGit.refresh", scA);
  assert.match(branchText(), /alpha/);
  // Repository name item and selecting another repository from it
  assert.match(repoItem().text, /^\$\(repo\) IFS: ifsgit-sba-/);
  const scB = rec.sourceControls.find((s: any) => s.label.endsWith(b.split("/").pop()));
  rec.quickPickAnswers.push((items: any[]) => items.find(i => i.description === b));
  await run(repoItem().command);
  assert.match(branchText(), /beta/);
  await run("ifsGit.refresh", scA);
  void scB;
  // Fixed command id (no per-update command objects); it acts on the repository shown
  assert.equal(branchItem().command, "ifsGit.statusBar.checkout");
  assert.equal(rec.statusItems.find((i: any) => i.id === "ifsGit.sync").command, "ifsGit.statusBar.sync");
  rec.quickPickAnswers.push((items: any[]) => { assert.ok(items.some(i => i.ref?.name === "alpha")); return undefined; });
  await run(branchItem().command);
  assert.equal(rec.quickPickAnswers.length, 0);
  // Closing the shown repository switches to another one
  await run("ifsGit.closeRepository", scA);
  assert.doesNotMatch(branchText(), /alpha/);
});

test("opening reports git's own message, a missing git and plain folders clearly", async () => {
  // Plain folder
  rec.messages.length = 0;
  rec.inputBoxAnswers.push(mkdtempSync(join(tmpdir(), "ifsgit-plain-")));
  await run("ifsGit.openRepository");
  assert.ok(rec.messages.some((m: any) => m.level === "warning" && /is not inside a git repository\.$/.test(m.text)), JSON.stringify(rec.messages));

  // Broken repository: git's message is shown
  const broken = mkdtempSync(join(tmpdir(), "ifsgit-broken-"));
  execSync("git init -q", { cwd: broken });
  writeFileSync(join(broken, ".git", "config"), "[core\nnot valid\n");
  rec.messages.length = 0;
  rec.inputBoxAnswers.push(broken);
  await run("ifsGit.openRepository");
  assert.ok(rec.messages.some((m: any) => m.level === "error" && /git reported an error/.test(m.text) && /config/i.test(m.text)), JSON.stringify(rec.messages));

  // git missing: install hint + settings
  const previous = rec.config["ifsGit.gitPath"];
  rec.config["ifsGit.gitPath"] = "/QOpenSys/nowhere/git";
  // the extension re-creates Git only on a configuration event; open via a fresh activation is overkill,
  // so emulate the event by calling the command after forcing a reload of settings
  const configListeners = (vscode.workspace as any).__configListeners as any[] | undefined;
  configListeners?.forEach(l => l({ affectsConfiguration: () => true }));
  rec.messages.length = 0;
  rec.executed.length = 0;
  rec.errorAnswers.push("Set Path to git");
  rec.inputBoxAnswers.push(broken);
  await run("ifsGit.openRepository");
  const msg = rec.messages.find((m: any) => m.level === "error");
  assert.ok(msg && /git was not found on the IBM i at '\/QOpenSys\/nowhere\/git'/.test(msg.text) && /yum install git/.test(msg.text) && /ifsGit.gitPath/.test(msg.text), JSON.stringify(rec.messages));
  await new Promise(r => setTimeout(r, 20));
  assert.ok(rec.executed.some((e: any) => e.id === "workbench.action.openSettings" && e.args[0] === "ifsGit.gitPath"));
  rec.config["ifsGit.gitPath"] = previous;
  configListeners?.forEach(l => l({ affectsConfiguration: () => true }));
});

test("the sync item spins while a git operation runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-spin-"));
  const remote = mkdtempSync(join(tmpdir(), "ifsgit-spin-remote-"));
  execSync("git init -q --bare -b main", { cwd: remote });
  execSync(`git init -q -b main && git config user.email t@t && git config user.name T && echo a > a.txt && git add . && git commit -qm a && git remote add origin ${remote} && git push -q -u origin main`, { cwd: dir });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const syncItem = () => rec.statusItems.find((i: any) => i.id === "ifsGit.sync");
  assert.match(syncItem().text, /^\$\(sync\) 0↓ 0↑$/);
  const texts: string[] = [];
  const timer = setInterval(() => texts.push(syncItem().text), 1);
  await run("ifsGit.sync", rec.sourceControls[rec.sourceControls.length - 1]);
  clearInterval(timer);
  assert.ok(texts.some(t => t.startsWith("$(sync~spin)")), JSON.stringify(texts.slice(0, 5)));
  assert.match(syncItem().text, /^\$\(sync\) 0↓ 0↑$/);
});

test("after sync only editors of files that changed are reloaded", async () => {
  const remote = mkdtempSync(join(tmpdir(), "ifsgit-rl-remote-"));
  execSync("git init -q --bare -b main", { cwd: remote });
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-rl-"));
  execSync(`git init -q -b main && git config user.email t@t && git config user.name T && echo a > a.txt && echo b > b.txt && git add . && git commit -qm init && git remote add origin ${remote} && git push -q -u origin main`, { cwd: dir });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const sc = rec.sourceControls[rec.sourceControls.length - 1];

  const tab = (name: string) => ({ input: new (vscode as any).TabInputText(vscode.Uri.from({ scheme: "streamfile", path: join(dir, name), query: "readonly=false" })), isDirty: false });
  (vscode.window as any).tabGroups.all = [{ viewColumn: 1, tabs: [tab("a.txt"), tab("b.txt")] }];
  const reloaded = () => rec.executed.filter((e: any) => e.id === "window.showTextDocument").map((e: any) => String(e.args[0].path ?? e.args[0].uri?.path).split("/").pop());

  // Nothing incoming: no tab is touched
  rec.executed.length = 0;
  await run("ifsGit.sync", sc);
  assert.deepEqual(reloaded(), []);

  // Someone else changes b.txt: only b.txt is reloaded
  const other = mkdtempSync(join(tmpdir(), "ifsgit-rl-other-"));
  execSync(`git clone -q ${remote} . && git config user.email o@o && git config user.name O && echo changed > b.txt && git commit -qam b && git push -q`, { cwd: other });
  rec.executed.length = 0;
  await run("ifsGit.sync", sc);
  assert.deepEqual(reloaded(), ["b.txt"]);
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "changed\n");
  (vscode.window as any).tabGroups.all = [];
});

test("History view lists commits of the shown repository, their files and diffs", async () => {
  const remote = mkdtempSync(join(tmpdir(), "ifsgit-hist-remote-"));
  execSync("git init -q --bare -b main", { cwd: remote });
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-hist-"));
  execSync(`git init -q -b main && git config user.email t@t && git config user.name Tester && echo v0 > f.txt && git add . && git commit -qm c0 && git remote add origin ${remote} && git push -q -u origin main`, { cwd: dir });
  execSync(`for i in $(seq 1 54); do echo v$i > f.txt; git commit -qam c$i; done`, { cwd: dir, shell: "/bin/bash" });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const view = rec.treeViews.get("ifsGit.history");
  const p = view.provider;
  await p.reload(true);
  let roots = await p.getChildren();
  assert.equal(roots.length, 51); // 50 + "load more"
  assert.equal(roots[0].commit.subject, "c54");
  assert.equal(roots[0].outgoing, true);
  assert.equal(roots.at(-1).kind, "more");
  assert.match(view.description, /ifsgit-hist-.* · main/);
  await run("ifsGit.history.loadMore");
  roots = await p.getChildren();
  assert.equal(roots.length, 55);
  assert.equal(roots.at(-1).commit.subject, "c0");
  assert.equal(roots.at(-1).outgoing, false);

  // Commit item and its files
  const item = p.getTreeItem(roots[0]);
  assert.equal(item.label, "c54");
  assert.match(item.description, /Tester, just now/);
  assert.equal(item.iconPath.id, "arrow-up");
  const files = await p.getChildren(roots[0]);
  assert.equal(files.length, 1);
  const fileItem = p.getTreeItem(files[0]);
  assert.equal(fileItem.label, "f.txt");
  assert.equal(fileItem.command.command, "vscode.diff");
  const [left, right] = fileItem.command.arguments;
  const content = rec.contentProviders.get("ifsgit");
  assert.equal(await content.provideTextDocumentContent(left), "v53\n");
  assert.equal(await content.provideTextDocumentContent(right), "v54\n");
  const deco = p.provideFileDecoration(fileItem.resourceUri);
  assert.equal(deco.badge, "M");

  // Copy hash
  await run("ifsGit.history.copyHash", roots[0]);
  assert.equal(rec.clipboard, roots[0].commit.hash);

  // A new commit made in VS Code shows up after the status refresh
  const sc = rec.sourceControls[rec.sourceControls.length - 1];
  writeFileSync(join(dir, "f.txt"), "v55\n");
  await run("ifsGit.refresh", sc);
  sc.inputBox.value = "c55";
  rec.warningAnswers.push("Yes");
  await run("ifsGit.commit", sc);
  await new Promise(r => setTimeout(r, 50));
  if (p.loading) await p.loading;
  roots = await p.getChildren();
  assert.equal(roots[0].commit.subject, "c55");
});

test("formatRefs collapses local/remote pairs and drops remote HEAD", async () => {
  const { formatRefs } = await import("../src/history");
  assert.equal(formatRefs("HEAD -> main, tag: v1.0.2, origin/main, origin/HEAD"), "main ☁, tag: v1.0.2");
  assert.equal(formatRefs("origin/project/PK000496-zmiany_w_gui_ccp, project/PK000496-zmiany_w_gui_ccp"), "project/PK000496-zmiany_w_gui_ccp ☁");
  assert.equal(formatRefs("tag: v1.0.1, origin/dr/test-ifs, dr/test-ifs"), "dr/test-ifs ☁, tag: v1.0.1");
  assert.equal(formatRefs("origin/feature"), "origin/feature");
  assert.equal(formatRefs("feature"), "feature");
  assert.equal(formatRefs("HEAD, tag: v2"), "tag: v2");
  assert.equal(formatRefs(""), "");
});

test("blame shows the author of the cursor line and, on demand, of every line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-blame-"));
  execSync("git init -q -b main && git config user.email t@t && git config user.name T && printf 'one\\ntwo\\nthree\\n' > f.js && git -c user.name=Anna add . && git -c user.name=Anna -c user.email=anna@x commit -qm 'add f'", { cwd: dir });
  execSync("printf 'one\\nTWO\\nthree\\n' > f.js && git -c user.name=Bob -c user.email=bob@x commit -qam 'upper two'", { cwd: dir });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");

  const lines = ["one", "TWO", "three"];
  const decorations = new Map<any, any[]>();
  const doc: any = {
    uri: vscode.Uri.from({ scheme: "streamfile", path: join(dir, "f.js"), query: "readonly=false" }),
    version: 1, isDirty: false, lineCount: 3,
    getText: () => lines.join("\n") + "\n",
    lineAt: (n: number) => ({ range: new mock.Range(n, 0, n, lines[n].length) }),
  };
  const editor: any = {
    document: doc,
    selections: [{}],
    selection: { active: new mock.Position(1, 0) },
    setDecorations: (type: any, options: any[]) => decorations.set(type, options),
  };
  mock.window.activeTextEditor = editor;
  const sentBefore = sentThroughC4i.length;
  rec.activeEditorListeners.forEach((l: any) => l(editor));
  await new Promise(r => setTimeout(r, 400));

  const all = () => [...decorations.values()].flat();
  const after = () => all().find((o: any) => o.renderOptions?.after);
  assert.match(after()!.renderOptions.after.contentText, /^upper two, Bob \(just now\)$/);
  assert.equal(after()!.range.start.line, 1);
  assert.equal(after()!.range.start.character, 3); // end of the line
  assert.match(after()!.hoverMessage.value, /Open Changes/);
  assert.match(after()!.hoverMessage.value, /\$\(account\) \*\*Bob\*\*, \$\(history\) just now/);
  assert.doesNotMatch(after()!.hoverMessage.value, /bob@x/);
  const copyLink = /\(command:ifsGit\.blame\.copyHash\?([^ )]+)/.exec(after()!.hoverMessage.value)!;
  await run("ifsGit.blame.copyHash", ...JSON.parse(decodeURIComponent(copyLink[1])));
  assert.match(rec.clipboard, /^[0-9a-f]{40}$/);

  // Cursor moves use the cached result: no new git command
  const blames = () => sentThroughC4i.filter(c => c.includes("blame --porcelain")).length;
  const before = blames();
  editor.selection = { active: new mock.Position(0, 0) };
  rec.selectionListeners.forEach((l: any) => l({ textEditor: editor }));
  assert.match(after()!.renderOptions.after.contentText, /^add f, Anna \(just now\)$/);
  assert.equal(blames(), before);
  assert.ok(sentThroughC4i.length > sentBefore);

  // "Open Changes" link: diff of the file against the commit's parent
  editor.selection = { active: new mock.Position(1, 0) };
  rec.selectionListeners.forEach((l: any) => l({ textEditor: editor }));
  const bobLink = /\(command:ifsGit\.blame\.openCommit\?([^ )]+)/.exec(after()!.hoverMessage.value)!;
  const [args] = JSON.parse(decodeURIComponent(bobLink[1]));
  await run("ifsGit.blame.openCommit", args);
  const diff = rec.executed.filter((e: any) => e.id === "vscode.diff").at(-1)!;
  const content = rec.contentProviders.get("ifsgit");
  assert.equal(await content.provideTextDocumentContent(diff.args[0]), "one\ntwo\nthree\n");
  assert.equal(await content.provideTextDocumentContent(diff.args[1]), "one\nTWO\nthree\n");

  // File blame: a label on the first line of each block
  await run("ifsGit.blame.toggleFile");
  const before2 = all().filter((o: any) => o.renderOptions?.before).map((o: any) => o.renderOptions.before.contentText);
  assert.equal(before2.length, 3);
  assert.match(before2[0], /Anna/);
  assert.match(before2[1], /Bob/);
  assert.match(before2[2], /Anna/);
  // Column as wide as the longest label; separator lines above blocks 2 and 3
  const widths = all().filter((o: any) => o.renderOptions?.before).map((o: any) => o.renderOptions.before.width);
  assert.deepEqual([...new Set(widths)], [`${Math.max(...before2.map((l: string) => l.length))}ch`]);
  const separators = all().filter((o: any) => o instanceof mock.Range).map((r: any) => r.start.line);
  assert.deepEqual(separators, [1, 2]);
  await run("ifsGit.blame.toggleFile");
  assert.equal(all().filter((o: any) => o.renderOptions?.before).length, 0);
  assert.equal(all().filter((o: any) => o instanceof mock.Range).length, 0);

  // Switching away and back draws the cached blame immediately (no flicker), without git
  await run("ifsGit.blame.toggleFile");
  const blamesBeforeSwitch = blames();
  decorations.clear();
  rec.activeEditorListeners.forEach((l: any) => l(editor));
  assert.equal(all().filter((o: any) => o.renderOptions?.before).length, 3);
  assert.equal(blames(), blamesBeforeSwitch);
  await run("ifsGit.blame.toggleFile");

  // Unsaved edit: the blame moves with the text at once (no disappearing column), the new line is
  // uncommitted; git then blames the new text quietly (not via sendCommand)
  await run("ifsGit.blame.toggleFile");
  lines.splice(0, 0, "zero");
  doc.version = 2; doc.lineCount = 4;
  const quietBefore = sentThroughC4i.length;
  editor.selection = { active: new mock.Position(0, 0) };
  // VS Code reports the first edit while the document is not dirty yet, then a second event for the dirty flag
  rec.documentChangeListeners.forEach((l: any) => l({ document: doc, contentChanges: [{ range: new mock.Range(0, 0, 0, 0), text: "zero\n" }] }));
  doc.isDirty = true;
  rec.documentChangeListeners.forEach((l: any) => l({ document: doc, contentChanges: [] }));
  rec.selectionListeners.forEach((l: any) => l({ textEditor: editor }));
  const labelsNow = () => all().filter((o: any) => o.renderOptions?.before).map((o: any) => [o.range.start.line, o.renderOptions.before.contentText]);
  assert.deepEqual(labelsNow().map(([l, t]: any) => [l, /Uncommitted/.test(t) ? "U" : /Anna/.test(t) ? "A" : /Bob/.test(t) ? "B" : t]),
    [[0, "U"], [1, "A"], [2, "B"], [3, "A"]]);
  assert.equal(after()!.renderOptions.after.contentText, "Uncommitted changes");
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(after()!.renderOptions.after.contentText, "Uncommitted changes");
  assert.equal(labelsNow().length, 4);
  assert.ok(!sentThroughC4i.slice(quietBefore).some(c => c.includes("blame")));
  await run("ifsGit.blame.toggleFile");

  // Setting off: no cursor-line blame
  rec.config["ifsGit.blame.currentLine"] = false;
  (vscode.workspace as any).__configListeners.forEach((l: any) => l({ affectsConfiguration: (s: string) => s.startsWith("ifsGit") }));
  await new Promise(r => setTimeout(r, 100));
  assert.equal(all().length, 0);
  delete rec.config["ifsGit.blame.currentLine"];
  mock.window.activeTextEditor = undefined;
});

test("blame labels", async () => {
  const { currentLineText, fileBlameLabels } = await import("../src/blame");
  const now = Date.parse("2026-12-13T12:00:00Z");
  const c = (hash: string, author: string, iso: string, summary = "s", uncommitted = false) =>
    ({ hash, author, authorMail: "", authorTime: Date.parse(iso) / 1000, summary, path: "f", uncommitted });
  const old = c("a".repeat(40), "Anna", "2025-01-02T10:00:00Z");
  const recent = c("b".repeat(40), "Bob", "2026-12-10T12:00:00Z", "x".repeat(80));
  const mine = c("0".repeat(40), "Not Committed Yet", "2026-12-13T12:00:00Z", "", true);
  assert.equal(currentLineText(recent, now), `${"x".repeat(59)}…, Bob (3 days ago)`);
  assert.equal(currentLineText(mine, now), "Uncommitted changes");
  const commits = new Map([old, recent, mine].map(x => [x.hash, x]));
  assert.deepEqual(fileBlameLabels({ lines: [old.hash, old.hash, recent.hash, mine.hash, old.hash], commits }, now),
    ["2025-01-02  Anna", "", "3 days ago  Bob", "Uncommitted changes", "2025-01-02  Anna"]);

  // Edits shift the cached blame: replaced/inserted lines become uncommitted
  const { shiftBlame } = await import("../src/blame");
  const A = old.hash, B = recent.hash, U = "0".repeat(40);
  const base = { lines: [A, A, B, A], commits };
  const r = (sl: number, el: number, sc = 1, ec = 1) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  assert.deepEqual(shiftBlame(base, [{ range: r(1, 1), text: "x" }]).lines, [A, U, B, A]);          // typing in line 2
  assert.deepEqual(shiftBlame(base, [{ range: r(1, 1), text: "x\ny" }]).lines, [A, U, U, B, A]);   // Enter in line 2
  assert.deepEqual(shiftBlame(base, [{ range: r(1, 2), text: "" }]).lines, [A, U, A]);              // joining lines 2-3
  assert.deepEqual(shiftBlame(base, [{ range: r(3, 3), text: "" }, { range: r(0, 0), text: "a\n" }]).lines, [U, U, A, B, U]);
  assert.deepEqual(shiftBlame(base, [{ range: r(2, 2, 0, 0), text: "new\n" }]).lines, [A, A, U, B, A]);  // line pasted above line 3
  assert.deepEqual(shiftBlame(base, [{ range: r(1, 3, 0, 0), text: "" }]).lines, [A, A]);               // lines 2-3 deleted
  assert.equal(shiftBlame(base, []).commits.get(U)?.uncommitted, true);
});

test("Initialize Git Repository: from the 'not a repository' message, the folder menu and on existing repositories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-new-"));
  const before = rec.sourceControls.length;

  // Open on a plain folder: warning with an "Initialize Repository" button
  rec.messages.length = 0;
  rec.warningAnswers.push("Initialize Repository");
  await run("ifsGit.openRepository", { path: dir });
  await new Promise(r => setTimeout(r, 300));
  assert.ok(rec.messages.some((m: any) => m.level === "warning" && m.text.includes("is not inside a git repository")));
  assert.ok(existsSync(join(dir, ".git")), JSON.stringify(rec.messages));
  assert.equal(rec.sourceControls.length, before + 1);
  // The IFS Browser shows the new .git folder: the whole browser refreshed (path came from the message)
  assert.ok(rec.executed.some((e: any) => e.id === "code-for-ibmi.refreshIFSBrowser"));
  assert.equal(execSync("git symbolic-ref --short HEAD", { cwd: dir }).toString().trim(), execSync("git config --get init.defaultBranch || echo main", { cwd: dir, shell: "/bin/sh" }).toString().trim());

  // Again on the same folder: already a repository, nothing re-created
  rec.messages.length = 0;
  await run("ifsGit.initRepository", { path: dir });
  assert.ok(rec.messages.some((m: any) => m.level === "info" && /already a git repository/.test(m.text)));
  assert.equal(rec.sourceControls.length, before + 1);

  // A folder inside it: asks before creating a nested repository; "no" leaves it alone
  mkdirSync(join(dir, "sub"));
  rec.warningAnswers.push(undefined);
  await run("ifsGit.initRepository", { path: join(dir, "sub") });
  assert.ok(!existsSync(join(dir, "sub", ".git")));
  rec.warningAnswers.push("Initialize");
  const node = { path: join(dir, "sub") + "/" };
  await run("ifsGit.initRepository", node);
  // ...from the IFS Browser: only that folder is refreshed
  assert.ok(rec.executed.some((e: any) => e.id === "code-for-ibmi.refreshIFSBrowserItem" && e.args[0] === node));
  assert.ok(existsSync(join(dir, "sub", ".git")));
  assert.equal(rec.sourceControls.length, before + 2);
});

test("Source Control welcome offers IFS repositories when connected and none is open", async () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
  const welcome = pkg.contributes.viewsWelcome.find((v: any) => v.view === "scm");
  assert.equal(welcome.when, "code-for-ibmi:connected && !ifsGit.hasRepositories");
  const linked = [...welcome.contents.matchAll(/\(command:([\w.]+)\)/g)].map((m: any) => m[1]);
  assert.deepEqual(linked, ["ifsGit.openRepository", "ifsGit.cloneRepository", "ifsGit.initRepository"]);
  for (const id of linked) assert.ok(rec.commands.has(id), id);
});

test("directory box suggests subfolders, enters folders and opens repositories", async () => {
  const { pickDirectory, splitTyped } = await import("../src/pickDirectory");
  assert.deepEqual(splitTyped("/home/u/pro"), ["/home/u/", "pro"]);
  assert.deepEqual(splitTyped("/home/u/"), ["/home/u/", ""]);

  const tree: Record<string, { name: string; repo: boolean }[]> = {
    "/home/u/": [{ name: "app", repo: true }, { name: "docs", repo: false }],
    "/home/u/docs/": [{ name: "site", repo: true }],
  };
  const listed: string[] = [];
  const list = async (d: string) => { listed.push(d); return tree[d] ?? []; };
  const settle = () => new Promise(r => setTimeout(r, 10));
  const labels = (qp: any) => qp.items.map((i: any) => i.label);

  // Open: a repository is opened at once; a plain folder is entered
  let box: any;
  rec.quickPickDrivers.push((qp: any) => { box = qp; });
  const opened = pickDirectory({ title: "t", acceptLabel: "Open", initial: "/home/u/", list, repositoriesAccept: true });
  await settle();
  assert.deepEqual(labels(box), ["$(check) Open /home/u", "$(repo) /home/u/app", "$(folder) /home/u/docs"]);
  box.accept(box.items[2]);              // docs: entered, not opened
  await settle();
  assert.equal(box.value, "/home/u/docs/");
  assert.deepEqual(labels(box), ["$(check) Open /home/u/docs", "$(repo) /home/u/docs/site"]);
  box.type("/home/u/docs/si");           // same directory: no new listing
  assert.deepEqual(listed, ["/home/u/", "/home/u/docs/"]);
  box.accept(box.items[1]);
  assert.equal(await opened, "/home/u/docs/site");

  // Typed path accepted as is (first item), trailing slash dropped
  rec.quickPickDrivers.push((qp: any) => { box = qp; });
  const typed = pickDirectory({ title: "t", acceptLabel: "Open", initial: "/home/u/", list, repositoriesAccept: true });
  await settle();
  box.type("/somewhere/else/");
  box.accept(box.items[0]);
  assert.equal(await typed, "/somewhere/else");

  // Initialize: repositories are folders to enter, the first item initializes the typed folder
  rec.quickPickDrivers.push((qp: any) => { box = qp; });
  const init = pickDirectory({ title: "t", acceptLabel: "Initialize repository in", initial: "/home/u/", list, repositoriesAccept: false });
  await settle();
  box.accept(box.items[1]);              // app (a repository): entered
  await settle();
  assert.equal(box.value, "/home/u/app/");
  box.accept(box.items[0]);
  assert.equal(await init, "/home/u/app");

  // Escape
  rec.quickPickDrivers.push((qp: any) => { box = qp; });
  const cancelled = pickDirectory({ title: "t", acceptLabel: "Open", initial: "/home/u/", list, repositoriesAccept: true });
  await settle();
  box.hide();
  assert.equal(await cancelled, undefined);
});

test("Clone Git Repository: asks for credentials, clones into the IFS folder and opens it", async () => {
  const { startGitHttpServer } = await import("./http-git-server");
  const base = mkdtempSync(join(tmpdir(), "ifsgit-clonesrv-"));
  execSync("git init -q -b main src && cd src && git config user.email t@t && git config user.name T && echo hi > a.txt && git add . && git commit -qm first && cd .. && git clone -q --bare src my-repo.git", { cwd: base, shell: "/bin/sh" });
  const server = await startGitHttpServer(base, "anna", "pat-123");
  try {
    const parent = mkdtempSync(join(tmpdir(), "ifsgit-cloneinto-"));
    const before = rec.sourceControls.length;
    const url = `${server.url}/my-repo.git`;

    // From the IFS Browser folder menu: URL prefilled from the clipboard, then credentials
    rec.clipboard = url;
    rec.messages.length = 0;
    rec.inputBoxAnswers.push(url, "anna", "pat-123");
    const node = { path: parent };
    await run("ifsGit.cloneRepository", node);
    assert.deepEqual(rec.messages.filter((m: any) => m.level === "error"), []);
    assert.equal(rec.inputBoxAnswers.length, 0);
    assert.equal(readFileSync(join(parent, "my-repo", "a.txt"), "utf8"), "hi\n");
    assert.equal(rec.sourceControls.length, before + 1);
    assert.ok(rec.executed.some((e: any) => e.id === "code-for-ibmi.refreshIFSBrowserItem" && e.args[0] === node));
    assert.equal(JSON.parse(secrets.get(`ifsGit.credentials:${server.url}`)!).username, "anna");
    // The token is not left in the clone's remote URL
    assert.equal(execSync("git remote get-url origin", { cwd: join(parent, "my-repo") }).toString().trim(), url);

    // Second clone (Command Palette, folder chosen in the box): saved credentials, no questions
    const parent2 = mkdtempSync(join(tmpdir(), "ifsgit-cloneinto2-"));
    rec.inputBoxAnswers.push(url, parent2 + "/");
    await run("ifsGit.cloneRepository");
    assert.equal(rec.inputBoxAnswers.length, 0);
    assert.ok(existsSync(join(parent2, "my-repo", ".git")));

    // Into a folder that already has it: git's error is shown, nothing opened
    rec.messages.length = 0;
    rec.inputBoxAnswers.push(url);
    await run("ifsGit.cloneRepository", { path: parent2 });
    assert.ok(rec.messages.some((m: any) => m.level === "error" && /clone failed.*already exists/s.test(m.text)), JSON.stringify(rec.messages));
  } finally {
    await server.close();
  }
});

test("Branch menu: merge with conflicts, rename and delete locally and on the server", async () => {
  const { startGitHttpServer } = await import("./http-git-server");
  const base = mkdtempSync(join(tmpdir(), "ifsgit-branchsrv-"));
  execSync("git init -q --bare -b main repo.git && git -C repo.git config http.receivepack true", { cwd: base });
  const server = await startGitHttpServer(base, "leszek", "pw");
  secrets.set(`ifsGit.credentials:${server.url}`, JSON.stringify({ username: "leszek", password: "pw" }));
  try {
    const dir = mkdtempSync(join(tmpdir(), "ifsgit-branches-"));
    const sh = (c: string) => execSync(c, { cwd: dir, shell: "/bin/sh" }).toString().trim();
    // Commands that talk to the HTTP server must not block the event loop the server runs on
    const { exec } = await import("node:child_process");
    const shAsync = (c: string) => new Promise<string>((res, rej) =>
      exec(c, { cwd: dir, shell: "/bin/sh" }, (err, out) => (err ? rej(err) : res(String(out).trim()))));
    const auth = server.url.replace("://", "://leszek:pw@");
    sh(`git init -q -b main && git config user.email t@t && git config user.name T && echo base > f.txt && git add . && git commit -qm base && git remote add origin ${server.url}/repo.git`);
    await shAsync(`git push -q ${auth}/repo.git main && git fetch -q origin 2>/dev/null; git branch -q --set-upstream-to=origin/main main 2>/dev/null || true`);
    sh("git checkout -qb topic && echo theirs > f.txt && git commit -qam theirs");
    await shAsync(`git push -q ${auth}/repo.git topic && git -c credential.helper= fetch -q ${auth}/repo.git '+refs/heads/*:refs/remotes/origin/*' && git branch -q --set-upstream-to=origin/topic topic`);
    sh("git checkout -q main && echo ours > f.txt && git commit -qam ours");
    rec.inputBoxAnswers.push(dir);
    await run("ifsGit.openRepository");
    const sc = rec.sourceControls[rec.sourceControls.length - 1];
    const pick = (name: string) => (items: any[]) => items.find(i => i.label.endsWith(` ${name}`));

    // Merge with a conflict: warning offers Abort Merge
    rec.messages.length = 0;
    rec.quickPickAnswers.push(pick("topic"));
    rec.warningAnswers.push("Abort Merge");
    await run("ifsGit.merge", sc);
    const warn = rec.messages.find((m: any) => m.level === "warning")!;
    assert.match(warn.text, /conflicts in 1 file \(Merge Changes\)/);
    assert.equal(sh("git rev-parse -q --verify MERGE_HEAD || echo none"), "none");
    assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "ours\n");

    // Abort Merge when nothing is merging
    rec.messages.length = 0;
    await run("ifsGit.mergeAbort", sc);
    assert.ok(rec.messages.some((m: any) => /no merge is in progress/.test(m.text)));

    // Rename the published current branch, also on the server
    sh("git checkout -q topic");
    await run("ifsGit.refresh", sc);
    rec.inputBoxAnswers.push("topic-2");
    rec.infoAnswers.push("Rename on Server");
    await run("ifsGit.renameBranch", sc);
    assert.equal(sh("git symbolic-ref --short HEAD"), "topic-2");
    assert.equal(sh("git rev-parse --abbrev-ref topic-2@{upstream}"), "origin/topic-2");
    const serverBranches = () => execSync("git branch --list", { cwd: join(base, "repo.git") }).toString();
    assert.match(serverBranches(), /topic-2/);
    assert.doesNotMatch(serverBranches(), /\btopic\n/);

    // Delete it (not merged into main): force, then also on the server
    sh("git checkout -q main");
    await run("ifsGit.refresh", sc);
    rec.messages.length = 0;
    rec.quickPickAnswers.push(pick("topic-2"));
    rec.warningAnswers.push("Force Delete");
    rec.infoAnswers.push("Delete on Server");
    await run("ifsGit.deleteBranch", sc);
    assert.deepEqual(rec.messages.filter((m: any) => m.level === "error"), []);
    assert.equal(sh("git branch --list topic-2"), "");
    assert.doesNotMatch(serverBranches(), /topic-2/);

    // Delete Remote Branch
    await shAsync(`git push -q ${auth}/repo.git main:extra && git fetch -q ${auth}/repo.git '+refs/heads/*:refs/remotes/origin/*'`);
    rec.quickPickAnswers.push(pick("origin/extra"));
    rec.warningAnswers.push("Delete");
    await run("ifsGit.deleteRemoteBranch", sc);
    assert.doesNotMatch(serverBranches(), /extra/);
  } finally {
    await server.close();
  }
});

test("menus: IFS Git title and Repositories row menus use the built-in Git layout", () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
  const ids = new Set(pkg.contributes.commands.map((c: any) => c.command));
  for (const [menu, entries] of Object.entries<any[]>(pkg.contributes.menus)) {
    for (const e of entries) if (e.command) assert.ok(ids.has(e.command), `${menu}: ${e.command}`);
  }
  const branch = pkg.contributes.menus["ifsGit.branchMenu"].map((e: any) => e.command);
  assert.deepEqual(branch, ["ifsGit.merge", "ifsGit.mergeAbort", "ifsGit.createBranch", "ifsGit.renameBranch",
    "ifsGit.deleteBranch", "ifsGit.deleteRemoteBranch", "ifsGit.publish"]);
  // Repositories view row: "scm/repository" (inline Sync button + "..." menu); right-click: "scm/sourceControl"
  const row = pkg.contributes.menus["scm/repository"];
  assert.ok(row.some((e: any) => e.command === "ifsGit.sync" && e.group.startsWith("inline")));
  assert.ok(row.some((e: any) => e.submenu === "ifsGit.branchMenu"));
  const context = pkg.contributes.menus["scm/sourceControl"].map((e: any) => e.command);
  assert.deepEqual(context, ["ifsGit.closeRepository", "ifsGit.showOutput"]);
  for (const r of [...row, ...pkg.contributes.menus["scm/sourceControl"]]) assert.equal(r.when, "scmProvider == ifsgit");
});

test("conflict markers: parse, resolve and detect", async () => {
  const { parseConflicts, resolvedLines, hasConflictMarkers } = await import("../src/conflicts");
  const text = ["a", "<<<<<<< HEAD", "ours", "=======", "theirs 1", "theirs 2", ">>>>>>> topic", "b",
    "<<<<<<< HEAD", "o2", "||||||| base", "b2", "=======", "t2", ">>>>>>> topic", ""].join("\n");
  const cs = parseConflicts(text);
  assert.deepEqual(cs.map(c => [c.start, c.base, c.separator, c.end, c.currentLabel, c.incomingLabel]),
    [[1, undefined, 3, 6, "HEAD", "topic"], [8, 10, 12, 14, "HEAD", "topic"]]);
  const lines = text.split("\n");
  assert.deepEqual(resolvedLines(lines, cs[0], "current"), ["ours"]);
  assert.deepEqual(resolvedLines(lines, cs[0], "incoming"), ["theirs 1", "theirs 2"]);
  assert.deepEqual(resolvedLines(lines, cs[0], "both"), ["ours", "theirs 1", "theirs 2"]);
  assert.deepEqual(resolvedLines(lines, cs[1], "current"), ["o2"]); // diff3 base left out
  assert.equal(hasConflictMarkers("x\n=======\ny"), false);
  assert.equal(hasConflictMarkers(text.replace(/\r?\n/g, "\r\n")), true);
});

test("merge conflicts in IFS files: Accept buttons, merge editor and staging check", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-conflict-"));
  const sh = (c: string) => execSync(c, { cwd: dir, shell: "/bin/sh" }).toString().trim();
  sh("git init -q -b main && git config user.email t@t && git config user.name T && printf 'one\\nbase\\nthree\\n' > f.txt && git add . && git commit -qm base");
  sh("git checkout -qb topic && printf 'one\\ntheirs\\nthree\\n' > f.txt && git commit -qam theirs && git checkout -q main && printf 'one\\nours\\nthree\\n' > f.txt && git commit -qam ours");
  sh("git merge topic >/dev/null 2>&1 || true");
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const sc = rec.sourceControls[rec.sourceControls.length - 1];
  await run("ifsGit.refresh", sc);
  const mergeGroup = sc.groups.find((g: any) => g.id === "merge");
  assert.equal(mergeGroup.resourceStates.length, 1);
  const resource = mergeGroup.resourceStates[0];

  const path = join(dir, "f.txt");
  const doc: any = {
    uri: vscode.Uri.from({ scheme: "streamfile", path, query: "readonly=false" }), eol: 1,
    text: readFileSync(path, "utf8"), getText() { return this.text; },
  };
  rec.documents.set(path.toLowerCase(), doc);

  // Accept buttons above the conflict (IFS files only)
  const provider = rec.codeLensProviders.find((c: any) => c.selector.scheme === "streamfile")!.p;
  const lenses = provider.provideCodeLenses(doc);
  assert.deepEqual(lenses.map((l: any) => l.command.title),
    ["Accept Current Change", "Accept Incoming Change", "Accept Both Changes", "Open in Merge Editor"]);
  assert.deepEqual(provider.provideCodeLenses({ ...doc, uri: vscode.Uri.from({ scheme: "streamfile", path: "/elsewhere/x.txt" }) }), []);

  // Staging with markers asks first; "no" stages nothing
  rec.warningAnswers.push(undefined);
  await run("ifsGit.stage", resource);
  assert.match(sh("git status --porcelain"), /^UU f\.txt/m);

  // Merge editor: base / current / incoming from the index stages, output = the IFS file
  await run("ifsGit.openMergeEditor", resource);
  const opened = rec.executed.filter((e: any) => e.id === "_open.mergeEditor").at(-1)!.args[0];
  const content = rec.contentProviders.get("ifsgit");
  assert.equal(await content.provideTextDocumentContent(opened.base), "one\nbase\nthree\n");
  assert.equal(await content.provideTextDocumentContent(opened.input2.uri), "one\nours\nthree\n");
  assert.equal(opened.input2.title, "Current");
  assert.equal(await content.provideTextDocumentContent(opened.input1.uri), "one\ntheirs\nthree\n");
  assert.equal(opened.input1.title, "Incoming");
  assert.match(opened.input1.description, /^\$\(git-commit\) [0-9a-f]{7}/);
  assert.match(opened.input1.detail ?? "", /topic/);
  assert.equal(opened.output.scheme, "streamfile");
  assert.equal(opened.output.path, path);

  // Accept Incoming replaces the block; then staging needs no confirmation
  const incoming = lenses.find((l: any) => l.command.title === "Accept Incoming Change");
  await run(incoming.command.command, ...incoming.command.arguments);
  assert.equal(doc.text, "one\ntheirs\nthree\n");
  writeFileSync(path, doc.text); // the editor saves the file
  await run("ifsGit.stage", resource);
  assert.doesNotMatch(sh("git status --porcelain"), /^UU/m);
});

test("decorations: a very large change (e.g. node_modules ignored) refreshes all decorations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-bulk-"));
  execSync("git init -q -b main && mkdir node_modules && cd node_modules && for i in $(seq 1 600); do echo x > f$i.js; done", { cwd: dir, shell: "/bin/bash" });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const sc = rec.sourceControls[rec.sourceControls.length - 1];
  const provider = rec.decorationProviders[0];
  const file = vscode.Uri.from({ scheme: "streamfile", path: join(dir, "node_modules", "f1.js") });
  assert.ok(provider.provideFileDecoration(file));

  const events: any[] = [];
  const sub = provider.onDidChangeFileDecorations((e: any) => events.push(e));
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  await run("ifsGit.refresh", sc);
  sub.dispose();
  assert.ok(events.includes(undefined), `events: ${events.map(e => (Array.isArray(e) ? e.length : String(e))).join(",")}`);
  assert.equal(provider.provideFileDecoration(file), undefined);

  // Small changes still name the files
  events.length = 0;
  const sub2 = provider.onDidChangeFileDecorations((e: any) => events.push(e));
  writeFileSync(join(dir, "one.txt"), "1\n");
  await run("ifsGit.refresh", sc);
  sub2.dispose();
  assert.ok(events.some(e => Array.isArray(e) && e.some((u: any) => u.path.endsWith("/one.txt"))));
});

test("auto fetch: asks once, fetches in the background, waits for focus, stops on auth errors", async () => {
  const base = mkdtempSync(join(tmpdir(), "ifsgit-autofetch-"));
  const sh = (c: string, cwd = base) => execSync(c, { cwd, shell: "/bin/sh" }).toString().trim();
  sh("git init -q --bare -b main origin.git && git clone -q origin.git work 2>/dev/null && git clone -q origin.git other 2>/dev/null");
  for (const d of ["work", "other"]) sh("git config user.email t@t && git config user.name T", join(base, d));
  sh("echo 1 > a.txt && git add . && git commit -qm one && git push -q origin main", join(base, "work"));
  const work = join(base, "work");
  const mgr: any = managerForTests()!;

  // The one-time question (only for repositories that track a remote branch)
  mgr.autoFetchAsked = false;
  delete rec.config["ifsGit.autofetch"];
  rec.infoAnswers.push("Yes");
  rec.inputBoxAnswers.push(work);
  await run("ifsGit.openRepository");
  await new Promise(r => setTimeout(r, 50));
  assert.equal(rec.config["ifsGit.autofetch"], true);
  const repo = mgr.findByPath(work);

  // A new commit on the server shows up as "behind" after a background fetch
  sh("git pull -q && echo 2 > b.txt && git add . && git commit -qm two && git push -q origin main", join(base, "other"));
  await mgr.autoFetchAll();
  assert.equal(repo.status.branch.behind, 1);

  // Window not focused: nothing runs until it is focused again
  sh("echo 3 > c.txt && git add . && git commit -qm three && git push -q origin main", join(base, "other"));
  (vscode.window as any).state.focused = false;
  await mgr.autoFetchAll();
  assert.equal(repo.status.branch.behind, 1);
  assert.equal(mgr.autoFetchPending, true);
  (vscode.window as any).state.focused = true;
  await mgr.autoFetchAll();
  assert.equal(repo.status.branch.behind, 2);

  // Setting off: no fetch
  rec.config["ifsGit.autofetch"] = false;
  sh("echo 4 > d.txt && git add . && git commit -qm four && git push -q origin main", join(base, "other"));
  await mgr.autoFetchAll();
  assert.equal(repo.status.branch.behind, 2);
  rec.config["ifsGit.autofetch"] = true;

  // Errors back off; an authentication failure stops it for the session, without asking
  sh("git remote set-url origin " + join(base, "missing.git"), work);
  await mgr.autoFetchAll();
  const state = mgr.autoFetchState.get(repo.root);
  assert.equal(state.failures, 1);
  assert.ok(state.notBefore > Date.now());
  const { startGitHttpServer } = await import("./http-git-server");
  const server = await startGitHttpServer(base, "anna", "secret");
  try {
    sh(`git remote set-url origin ${server.url}/origin.git`, work);
    mgr.credentials.originByRoot.delete(repo.root);
    state.notBefore = 0;
    const asked = rec.inputBoxAnswers.length;
    rec.inputBoxAnswers.push("should-not-be-used");
    await mgr.autoFetchAll();
    assert.equal(state.disabled, true);
    assert.equal(rec.inputBoxAnswers.length, asked + 1); // no credential prompt
    rec.inputBoxAnswers.pop();

    // Credentials entered with a manual Fetch: auto fetch resumes
    rec.inputBoxAnswers.push("anna", "secret");
    await run("ifsGit.fetch", rec.sourceControls.find((s: any) => s.label.endsWith("work")));
    assert.equal(state.disabled, false);
    sh("echo 5 > e.txt && git add . && git commit -qm five && git push -q origin main", join(base, "other"));
    const behindBefore = repo.status.branch.behind;
    await mgr.autoFetchAll();
    assert.ok(repo.status.branch.behind > behindBefore);
  } finally {
    await server.close();
    delete rec.config["ifsGit.autofetch"];
  }
});

test("lost connection (Code for IBM i still reports it, SSH client gone): clear error, no auto fetch penalty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ifsgit-lost-"));
  execSync("git init -q -b main", { cwd: dir });
  rec.inputBoxAnswers.push(dir);
  await run("ifsGit.openRepository");
  const sc = rec.sourceControls[rec.sourceControls.length - 1];
  const mgr: any = managerForTests()!;
  const client = (connection as any).client;
  (connection as any).client = undefined;
  try {
    assert.equal(mgr.c4i.isConnected, false);
    rec.messages.length = 0;
    rec.config["ifsGit.autofetch"] = true;
    await mgr.autoFetchAll(); // skipped: not connected
    await run("ifsGit.refresh", sc);
    const text = rec.messages.map((m: any) => m.text).join("\n");
    assert.doesNotMatch(text, /execCommand/);
  } finally {
    (connection as any).client = client;
    delete rec.config["ifsGit.autofetch"];
  }
  assert.equal(mgr.c4i.isConnected, true);
});
