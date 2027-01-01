/**
 * Very small stand-in for the `vscode` module, enough to run the extension's
 * activation and commands in Node (VS Code itself cannot be downloaded here).
 */
import { posix } from "node:path";

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (listener: (e: T) => void) => {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
  };
  fire(e: T) { this.listeners.forEach(l => l(e)); }
  dispose() { this.listeners = []; }
}

export class Uri {
  private constructor(readonly scheme: string, readonly path: string, readonly query: string, readonly fragment: string) {}
  static from(c: { scheme: string; path?: string; query?: string; fragment?: string }) {
    return new Uri(c.scheme, c.path ?? "", c.query ?? "", c.fragment ?? "");
  }
  static file(p: string) { return new Uri("file", p, "", ""); }
  with(c: { scheme?: string; path?: string; query?: string }) {
    return new Uri(c.scheme ?? this.scheme, c.path ?? this.path, c.query ?? this.query, this.fragment);
  }
  toString() { return `${this.scheme}:${this.path}${this.query ? "?" + this.query : ""}${this.fragment ? "#" + this.fragment : ""}`; }
}

export class ThemeColor { constructor(readonly id: string) {} }
export class CodeLens { constructor(readonly range: any, readonly command?: any) {} }
export enum EndOfLine { LF = 1, CRLF = 2 }
export class WorkspaceEdit {
  readonly replaces: { uri: any; range: any; text: string }[] = [];
  replace(uri: any, range: any, text: string) { this.replaces.push({ uri, range, text }); }
}
export const languages = {
  registerCodeLensProvider(selector: any, p: any) { recorded.codeLensProviders.push({ selector, p }); return { dispose() {} }; },
};
export class FileDecoration { constructor(readonly badge?: string, readonly tooltip?: string, readonly color?: ThemeColor) {} }
export class TabInputText { constructor(readonly uri: Uri) {} }
export enum ProgressLocation { SourceControl = 1, Window = 10, Notification = 15 }
export enum QuickPickItemKind { Separator = -1, Default = 0 }
export enum ConfigurationTarget { Global = 1 }
export enum StatusBarAlignment { Left = 1, Right = 2 }
export enum TreeItemCollapsibleState { None = 0, Collapsed = 1, Expanded = 2 }
export class ThemeIcon { static File = new ThemeIcon("file"); constructor(readonly id: string, readonly color?: ThemeColor) {} }
export class Position { constructor(readonly line: number, readonly character: number) {} }
export class Range {
  readonly start: Position; readonly end: Position;
  constructor(a: Position | number, b: Position | number, c?: number, d?: number) {
    if (typeof a === "number") { this.start = new Position(a, b as number); this.end = new Position(c!, d!); }
    else { this.start = a; this.end = b as Position; }
  }
}
export enum DecorationRangeBehavior { OpenOpen = 0, ClosedClosed = 1 }
export class TreeItem { [k: string]: any; constructor(readonly label: string, readonly collapsibleState?: TreeItemCollapsibleState) {} }
export class MarkdownString { value = ""; constructor(v?: string, readonly supportThemeIcons?: boolean) { this.value = v ?? ""; } appendMarkdown(t: string) { this.value += t; return this; } }

// ---- recorded state -----------------------------------------------------------
export const recorded = {
  commands: new Map<string, (...args: any[]) => any>(),
  executed: [] as { id: string; args: any[] }[],
  sourceControls: [] as any[],
  messages: [] as { level: string; text: string }[],
  quickPickAnswers: [] as ((items: any[]) => any)[],
  inputBoxAnswers: [] as (string | undefined)[],
  warningAnswers: [] as (string | undefined)[],
  infoAnswers: [] as (string | undefined)[],
  codeLensProviders: [] as { selector: any; p: any }[],
  /** Documents served by workspace.openTextDocument, by URI path (lower case) */
  documents: new Map<string, any>(),
  edits: [] as any[],
  errorAnswers: [] as (string | undefined)[],
  config: {} as Record<string, any>,
  contentProviders: new Map<string, any>(),
  decorationProviders: [] as any[],
  statusItems: [] as any[],
  treeViews: new Map<string, any>(),
  clipboard: "",
  activeEditorListeners: [] as ((e: any) => void)[],
  selectionListeners: [] as ((e: any) => void)[],
  /** Drives the next quick pick box; without one, the box takes the next input box answer as typed text. */
  quickPickDrivers: [] as ((qp: any) => void)[],
  documentChangeListeners: [] as ((e: any) => void)[],
};

class ResourceGroup {
  resourceStates: any[] = [];
  hideWhenEmpty = false;
  constructor(readonly id: string, readonly label: string) {}
  dispose() {}
}

export const scm = {
  createSourceControl(id: string, label: string, rootUri?: Uri) {
    const sc: any = {
      id, label, rootUri, count: 0, statusBarCommands: [], quickDiffProvider: undefined, acceptInputCommand: undefined,
      inputBox: { value: "", placeholder: "" },
      groups: [] as ResourceGroup[],
      createResourceGroup(gid: string, glabel: string) { const g = new ResourceGroup(gid, glabel); sc.groups.push(g); return g; },
      disposed: false,
      dispose() { sc.disposed = true; },
    };
    recorded.sourceControls.push(sc);
    return sc;
  },
};

export const commands = {
  registerCommand(id: string, fn: (...args: any[]) => any) {
    recorded.commands.set(id, fn);
    return { dispose() { recorded.commands.delete(id); } };
  },
  async executeCommand(id: string, ...args: any[]) {
    recorded.executed.push({ id, args });
    const fn = recorded.commands.get(id);
    return fn ? fn(...args) : undefined;
  },
};

const msg = (level: string) => async (text: string, ...rest: any[]) => {
  recorded.messages.push({ level, text });
  if (level === "warning" && rest.length > 0) return recorded.warningAnswers.shift();
  if (level === "info" && rest.length > 0) return recorded.infoAnswers.shift();
  if (level === "error" && rest.length > 0) return recorded.errorAnswers.shift();
  return undefined;
};

export const window = {
  state: { focused: true },
  visibleTextEditors: [] as any[],
  onDidChangeVisibleTextEditors(_l: any) { return { dispose() {} }; },
  createOutputChannel(_name: string) {
    const lines: string[] = [];
    return { lines, appendLine: (l: string) => lines.push(l), show() {}, dispose() {} };
  },
  showInformationMessage: msg("info"),
  showWarningMessage: msg("warning"),
  showErrorMessage: msg("error"),
  async showInputBox(_o: any) { return recorded.inputBoxAnswers.shift(); },
  createQuickPick() {
    const h: Record<string, ((...a: any[]) => void)[]> = { value: [], accept: [], hide: [] };
    const on = (k: string) => (f: any) => { h[k].push(f); return { dispose() {} }; };
    const qp: any = {
      items: [], selectedItems: [], activeItems: [], value: "", busy: false,
      onDidChangeValue: on("value"), onDidAccept: on("accept"), onDidHide: on("hide"),
      type(v: string) { qp.value = v; h.value.forEach(f => f(v)); },
      accept(item?: any) { qp.selectedItems = item ? [item] : []; qp.activeItems = qp.selectedItems; h.accept.forEach(f => f()); },
      hide() { h.hide.forEach(f => f()); },
      dispose() {},
      show() {
        const driver = recorded.quickPickDrivers.shift();
        if (driver) { setTimeout(() => driver(qp), 0); return; }
        const answer = recorded.inputBoxAnswers.shift();
        setTimeout(() => { if (answer === undefined) qp.hide(); else { qp.type(answer); qp.accept(); } }, 0);
      },
    };
    return qp;
  },
  async showQuickPick(items: any[], _o: any) { const f = recorded.quickPickAnswers.shift(); return f ? f(items) : undefined; },
  async withProgress(_o: any, task: () => Promise<any>) { return task(); },
  registerFileDecorationProvider(p: any) { recorded.decorationProviders.push(p); return { dispose() {} }; },
  onDidChangeWindowState(_l: any) { return { dispose() {} }; },
  onDidChangeActiveTextEditor(l: any) { recorded.activeEditorListeners.push(l); return { dispose() {} }; },
  createTreeView(id: string, options: any) {
    const view: any = { id, provider: options.treeDataProvider, visible: true, description: undefined, message: undefined,
      onDidChangeVisibility: () => ({ dispose() {} }), dispose() {} };
    recorded.treeViews.set(id, view);
    return view;
  },
  createTextEditorDecorationType(options: any) { return { options, dispose() {} }; },
  onDidChangeTextEditorSelection(l: any) { recorded.selectionListeners.push(l); return { dispose() {} }; },
  createStatusBarItem(id: string) {
    const item: any = { id, text: "", visible: false, show() { item.visible = true; }, hide() { item.visible = false; }, dispose() {} };
    recorded.statusItems.push(item);
    return item;
  },
  activeTextEditor: undefined as any,
  tabGroups: { all: [] as any[] },
  async showTextDocument(doc: any) { recorded.executed.push({ id: "window.showTextDocument", args: [doc] }); return undefined; },
};

export const workspace = {
  workspaceFolders: undefined as any,
  textDocuments: [] as any[],
  async openTextDocument(uri: any) {
    const doc = recorded.documents.get(String(uri.path).toLowerCase());
    if (!doc) throw new Error(`no document ${uri.path}`);
    return doc;
  },
  async applyEdit(edit: any) {
    recorded.edits.push(edit);
    for (const r of edit.replaces) {
      const doc = recorded.documents.get(String(r.uri.path).toLowerCase());
      if (!doc) continue;
      const lines: string[] = doc.text.split("\n");
      const before = lines.slice(0, r.range.start.line).join("\n");
      const after = lines.slice(r.range.end.line).join("\n");
      doc.text = (before ? before + "\n" : "") + r.text + after;
    }
    return true;
  },
  getConfiguration(section: string) {
    return {
      get<T>(key: string, def?: T): T {
        const full = `${section}.${key}`;
        return (full in recorded.config ? recorded.config[full] : def) as T;
      },
      async update(key: string, value: any) { recorded.config[`${section}.${key}`] = value; },
      inspect(key: string) {
        const full = `${section}.${key}`;
        return { key: full, globalValue: full in recorded.config ? recorded.config[full] : undefined };
      },
    };
  },
  registerTextDocumentContentProvider(scheme: string, p: any) { recorded.contentProviders.set(scheme, p); return { dispose() {} }; },
  __configListeners: [] as any[],
  onDidChangeConfiguration(l: any) { (workspace as any).__configListeners.push(l); return { dispose() {} }; },
  onDidSaveTextDocument(_l: any) { return { dispose() {} }; },
  onDidOpenTextDocument(_l: any) { return { dispose() {} }; },
  onDidChangeTextDocument(l: any) { recorded.documentChangeListeners.push(l); return { dispose() {} }; },
  onDidCloseTextDocument(_l: any) { return { dispose() {} }; },
  updateWorkspaceFolders(..._a: any[]) { return true; },
};

export const env = {
  clipboard: { async writeText(t: string) { recorded.clipboard = t; }, async readText() { return recorded.clipboard; } },
  async openExternal(uri: Uri) { recorded.executed.push({ id: "env.openExternal", args: [uri] }); return true; },
};

// Fake Code for IBM i, installed by the test.
export const fakeExtensions = new Map<string, any>();
export const extensions = {
  getExtension(id: string) { return fakeExtensions.get(id); },
};

export { posix };
