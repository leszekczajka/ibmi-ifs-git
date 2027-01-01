import * as vscode from "vscode";
import { Credentials, Git, GitError, originOf } from "./git";

const SECRET_PREFIX = "ifsGit.credentials:";
const USERNAME_KEY = "ifsGit.usernames";

/**
 * Asks for and remembers credentials for git remotes (HTTP/HTTPS).
 * Secrets are kept in VS Code's SecretStorage (OS keychain / Windows Credential Manager),
 * never on the IBM i.
 */
export class CredentialManager {
  /** Repository root → remote origin ("https://host"), resolved lazily. */
  private readonly originByRoot = new Map<string, string | null>();
  /** Credentials used during this session, by origin (avoids keychain round trips). */
  private readonly session = new Map<string, Credentials>();

  private readonly changeEmitter = new vscode.EventEmitter<string>();
  /** Fires with the origin when the user has entered new credentials for it. */
  readonly onDidEnterCredentials = this.changeEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext, private readonly getGit: () => Git) {}

  private remember(): boolean {
    return vscode.workspace.getConfiguration("ifsGit").get<boolean>("rememberCredentials", true);
  }

  private async originFor(root: string): Promise<string | undefined> {
    if (!this.originByRoot.has(root)) {
      const url = await this.getGit().remoteUrl(root, "origin").catch(() => undefined);
      this.originByRoot.set(root, (url && originOf(url)) ?? null);
    }
    return this.originByRoot.get(root) ?? undefined;
  }

  /**
   * Tell which remote a directory will belong to before it is a repository (clone target),
   * so known credentials for that server are used and new ones are saved for it.
   */
  setOrigin(root: string, url: string) {
    this.originByRoot.set(root, originOf(url) ?? null);
  }

  /** Credentials already known for the repository's remote, if any. */
  async known(root: string): Promise<Credentials | undefined> {
    const origin = await this.originFor(root);
    if (!origin) return undefined;
    const cached = this.session.get(origin);
    if (cached) return cached;
    if (!this.remember()) return undefined;
    const raw = await this.context.secrets.get(SECRET_PREFIX + origin);
    if (!raw) return undefined;
    try {
      const creds = JSON.parse(raw) as Credentials;
      this.session.set(origin, creds);
      return creds;
    } catch {
      return undefined;
    }
  }

  /** Ask the user for credentials after an authentication failure. */
  async ask(root: string, error: GitError, previous?: Credentials): Promise<Credentials | undefined> {
    const origin = error.remoteOrigin ?? (await this.originFor(root));
    if (!origin) return undefined;
    if (previous) await this.forget(origin);

    const usernames = this.context.globalState.get<Record<string, string>>(USERNAME_KEY, {});
    const username = await vscode.window.showInputBox({
      title: `Git: ${origin}`,
      prompt: previous ? `Authentication failed. Username for ${origin}` : `Username for ${origin}`,
      value: previous?.username ?? usernames[origin] ?? "",
      ignoreFocusOut: true,
    });
    if (!username) return undefined;
    const password = await vscode.window.showInputBox({
      title: `Git: ${origin}`,
      prompt: `Password or personal access token for ${username}@${origin}`,
      password: true,
      ignoreFocusOut: true,
    });
    if (!password) return undefined;

    const creds: Credentials = { username, password };
    this.originByRoot.set(root, origin);
    this.session.set(origin, creds);
    await this.context.globalState.update(USERNAME_KEY, { ...usernames, [origin]: username });
    if (this.remember()) {
      await this.context.secrets.store(SECRET_PREFIX + origin, JSON.stringify(creds));
    }
    this.changeEmitter.fire(origin);
    return creds;
  }

  async forget(origin: string) {
    this.session.delete(origin);
    await this.context.secrets.delete(SECRET_PREFIX + origin);
  }

  /** Remove every saved credential. Returns the number of removed entries. */
  async forgetAll(): Promise<number> {
    const usernames = this.context.globalState.get<Record<string, string>>(USERNAME_KEY, {});
    const origins = new Set<string>([...Object.keys(usernames), ...this.session.keys()]);
    for (const origin of origins) await this.forget(origin);
    return origins.size;
  }

  /**
   * Run a remote operation: first with known credentials (if any), and when git reports an
   * authentication failure, ask the user and retry (up to two more times).
   */
  async withCredentials<T>(root: string, op: (creds?: Credentials) => Promise<T>): Promise<T> {
    let creds = await this.known(root);
    for (let attempt = 0; ; attempt++) {
      try {
        return await op(creds);
      } catch (e) {
        if (!(e instanceof GitError) || !e.isAuthError || attempt >= 2) throw e;
        const next = await this.ask(root, e, creds);
        if (!next) throw e;
        creds = next;
      }
    }
  }
}
