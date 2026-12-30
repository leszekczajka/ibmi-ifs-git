import * as vscode from "vscode";
import * as posix from "path/posix";
import { Git } from "./git";

export const GIT_SCHEME = "ifsgit";

interface GitUriParams {
  root: string;
  /** "HEAD", a commit, "" (index) or ":1"/":2"/":3" (merge stages: base, ours, theirs) */
  ref: string;
  /** Path relative to root */
  rel: string;
}

/** Build a read-only URI showing `rel` at `ref` (HEAD or "" for the index). */
export function toGitUri(root: string, rel: string, ref: string, label?: string): vscode.Uri {
  const params: GitUriParams = { root, ref, rel };
  label ??= ref === "" ? "Index" : ref;
  // The path part is what VS Code shows in the tab title; keep the file name for language detection.
  return vscode.Uri.from({
    scheme: GIT_SCHEME,
    path: posix.join(root, rel),
    query: JSON.stringify(params),
    fragment: label,
  });
}

export function fromGitUri(uri: vscode.Uri): GitUriParams {
  return JSON.parse(uri.query) as GitUriParams;
}

/**
 * Serves file contents from HEAD / the index of repositories on IBM i.
 * Results are cached per URI until the repository status is refreshed.
 */
export class GitContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly cache = new Map<string, { uri: vscode.Uri; content: Promise<string> }>();
  private readonly registration: vscode.Disposable;

  constructor(private readonly getGit: () => Git | undefined) {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, this);
  }

  provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const key = uri.toString();
    let entry = this.cache.get(key);
    if (!entry) {
      entry = { uri, content: this.load(uri) };
      this.cache.set(key, entry);
      entry.content.catch(() => this.cache.delete(key));
    }
    return entry.content;
  }

  private async load(uri: vscode.Uri): Promise<string> {
    const git = this.getGit();
    if (!git) return "";
    const { root, ref, rel } = fromGitUri(uri);
    const content = await git.show(root, ref, rel);
    return content ?? "";
  }

  /** Drop cached contents of a repository and notify open documents. */
  invalidate(root: string) {
    for (const [key, entry] of [...this.cache.entries()]) {
      if (fromGitUri(entry.uri).root === root) {
        this.cache.delete(key);
        this.emitter.fire(entry.uri);
      }
    }
  }

  dispose() {
    this.registration.dispose();
    this.emitter.dispose();
  }
}
