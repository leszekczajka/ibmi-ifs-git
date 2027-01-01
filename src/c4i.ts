import * as vscode from "vscode";
import { Runner, RunOptions, RunResult } from "./runner";

/**
 * Minimal structural types for the parts of the Code for IBM i API we use.
 * Declared locally (instead of importing @halcyontech/vscode-ibmi-types at runtime)
 * so the extension tolerates small API differences between Code for IBM i versions.
 */
interface C4iCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface NodeSshClient {
  execCommand(command: string, options: {
    cwd?: string;
    stdin?: string;
    noTrim?: boolean;
    onStdout?: (data: Buffer) => void;
    onStderr?: (data: Buffer) => void;
  }): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

interface C4iConnection {
  /** The underlying node-ssh client (public in Code for IBM i, but not part of its documented API). */
  client?: NodeSshClient;
  currentHost?: string;
  currentUser?: string;
  sendCommand(options: {
    command: string;
    directory?: string;
    stdin?: string;
    onStdout?: (data: Buffer) => void;
    onStderr?: (data: Buffer) => void;
  }): Promise<C4iCommandResult>;
  getConfig?(): { homeDirectory?: string } | undefined;
}

interface C4iInstance {
  getConnection(): C4iConnection | undefined;
  subscribe?(context: vscode.ExtensionContext, event: string, name: string, func: Function, transient?: boolean): void;
  onEvent?(event: string, func: Function): void;
}

interface C4iApi {
  instance: C4iInstance;
}

export const CODE_FOR_IBMI_ID = "halcyontechltd.code-for-ibmi";

export class CodeForIBMi {
  private constructor(private readonly api: C4iApi) {}

  static async load(): Promise<CodeForIBMi | undefined> {
    const ext = vscode.extensions.getExtension<C4iApi>(CODE_FOR_IBMI_ID);
    if (!ext) return undefined;
    const api = ext.isActive ? ext.exports : await ext.activate();
    if (!api?.instance) return undefined;
    return new CodeForIBMi(api);
  }

  get connection(): C4iConnection | undefined {
    try {
      return this.api.instance.getConnection() ?? undefined;
    } catch {
      return undefined;
    }
  }

  get isConnected(): boolean {
    const connection = this.connection;
    return connection !== undefined && !connectionLost(connection);
  }

  /** Stable key identifying the current system and user ("host|user"). */
  get connectionKey(): string | undefined {
    const c = this.connection;
    if (!c) return undefined;
    return `${(c.currentHost ?? "").toLowerCase()}|${(c.currentUser ?? "").toUpperCase()}`;
  }

  get homeDirectory(): string | undefined {
    try {
      return this.connection?.getConfig?.()?.homeDirectory;
    } catch {
      return undefined;
    }
  }

  onEvent(context: vscode.ExtensionContext, event: "connected" | "disconnected", name: string, func: () => void) {
    const instance = this.api.instance;
    if (typeof instance.subscribe === "function") {
      instance.subscribe(context, event, name, func);
    } else if (typeof instance.onEvent === "function") {
      instance.onEvent(event, func);
    }
  }

  createRunner(): Runner {
    return new C4iRunner(() => this.connection);
  }
}

class C4iRunner implements Runner {
  constructor(private readonly getConnection: () => C4iConnection | undefined) {}

  async run(options: RunOptions): Promise<RunResult> {
    const connection = this.getConnection();
    if (!connection) {
      throw new Error("Not connected to IBM i (Code for IBM i).");
    }
    if (connectionLost(connection)) {
      throw new ConnectionLostError();
    }

    // Collect raw buffers ourselves: the default result is trimmed and decoded per chunk,
    // which would break file contents (leading/trailing whitespace, split UTF-8 characters).
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const start = Date.now();

    const client = connection.client;
    const canBypassLog = !!client && typeof client.execCommand === "function";
    if (options.sensitive && !canBypassLog) {
      throw new Error("This version of Code for IBM i does not allow sending credentials safely. " +
        "Configure a git credential helper on the IBM i instead (git config --global credential.helper store).");
    }
    if (options.sensitive || (options.quiet && canBypassLog)) {
      // Code for IBM i's sendCommand writes the command and its stdin to the "Code for IBM i"
      // output channel, which would expose credentials (or flood it with file contents).
      // Use the SSH client directly instead.
      const result = await client!.execCommand(options.command, {
        cwd: options.cwd,
        stdin: options.stdin,
        noTrim: true,
        onStdout: data => out.push(Buffer.from(data)),
        onStderr: data => err.push(Buffer.from(data)),
      });
      return {
        code: result.code ?? 0,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        durationMs: Date.now() - start,
      };
    }

    const result = await connection.sendCommand({
      command: options.command,
      directory: options.cwd,
      stdin: options.stdin,
      onStdout: data => out.push(Buffer.from(data)),
      onStderr: data => err.push(Buffer.from(data)),
    });

    const stdout = out.length > 0 ? Buffer.concat(out).toString("utf8") : (result.stdout ?? "");
    const stderr = err.length > 0 ? Buffer.concat(err).toString("utf8") : (result.stderr ?? "");
    return { code: result.code ?? 0, stdout, stderr, durationMs: Date.now() - start };
  }
}

/** Code for IBM i still reports a connection, but its SSH client is gone (connection dropped). */
function connectionLost(connection: any): boolean {
  return "client" in connection && !connection.client;
}

export class ConnectionLostError extends Error {
  constructor() {
    super("The connection to IBM i was lost. Reconnect with Code for IBM i.");
  }
}
