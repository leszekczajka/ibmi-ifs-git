/**
 * Abstraction over "run a shell command on the machine that holds the repository".
 * In the extension it is backed by the Code for IBM i SSH connection (PASE);
 * in tests it is backed by a local bash.
 */
export interface RunOptions {
  command: string;
  cwd: string;
  stdin?: string;
  /**
   * The command or its stdin carries secrets (credentials). Such commands must not be
   * written to any log; runners that cannot guarantee that must refuse to run them.
   */
  sensitive?: boolean;
  /**
   * Do not write the command and its stdin to Code for IBM i's output channel when possible
   * (large stdin such as an editor's unsaved text would flood it). Unlike `sensitive`, runners
   * may still fall back to a logging path.
   */
  quiet?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface Runner {
  run(options: RunOptions): Promise<RunResult>;
}

/** Quote a string for a POSIX shell using single quotes. */
export function shellQuote(value: string): string {
  return `'` + value.replace(/'/g, `'\\''`) + `'`;
}
