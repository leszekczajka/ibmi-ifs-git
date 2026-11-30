/**
 * Parser for `git status --porcelain=v2 --branch -z`.
 * Pure TypeScript, no VS Code dependency, so it can be unit-tested.
 */

export type EntryKind = "ordinary" | "renamed" | "unmerged" | "untracked" | "ignored";

export interface FileStatus {
  /** Path relative to the repository root, always with forward slashes. */
  path: string;
  /** Original path for renames/copies. */
  origPath?: string;
  /** Index (staged) status letter: '.', 'M', 'A', 'D', 'R', 'C', 'T', 'U' */
  index: string;
  /** Work tree status letter: '.', 'M', 'A', 'D', 'R', 'C', 'T', 'U' */
  worktree: string;
  kind: EntryKind;
}

export interface BranchInfo {
  /** Branch name, undefined when HEAD is detached. */
  head?: string;
  /** Commit id, undefined for a repository with no commits yet. */
  oid?: string;
  upstream?: string;
  ahead: number;
  behind: number;
}

export interface RepoStatus {
  branch: BranchInfo;
  files: FileStatus[];
}

export function parseStatusV2(raw: string): RepoStatus {
  const branch: BranchInfo = { ahead: 0, behind: 0 };
  const files: FileStatus[] = [];
  const tokens = raw.split("\0");

  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (!line) continue;

    if (line.startsWith("# ")) {
      const rest = line.substring(2);
      const space = rest.indexOf(" ");
      const key = space >= 0 ? rest.substring(0, space) : rest;
      const value = space >= 0 ? rest.substring(space + 1) : "";
      switch (key) {
        case "branch.oid":
          branch.oid = value === "(initial)" ? undefined : value;
          break;
        case "branch.head":
          branch.head = value === "(detached)" ? undefined : value;
          break;
        case "branch.upstream":
          branch.upstream = value;
          break;
        case "branch.ab": {
          const m = /^\+(\d+) -(\d+)$/.exec(value);
          if (m) {
            branch.ahead = Number(m[1]);
            branch.behind = Number(m[2]);
          }
          break;
        }
      }
      continue;
    }

    const type = line[0];
    switch (type) {
      case "1": {
        // 1 XY sub mH mI mW hH hI path
        const parts = splitFields(line, 9);
        files.push({ kind: "ordinary", index: parts[1][0], worktree: parts[1][1], path: parts[8] });
        break;
      }
      case "2": {
        // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
        const parts = splitFields(line, 10);
        const origPath = tokens[++i];
        files.push({ kind: "renamed", index: parts[1][0], worktree: parts[1][1], path: parts[9], origPath });
        break;
      }
      case "u": {
        // u XY sub m1 m2 m3 mW h1 h2 h3 path
        const parts = splitFields(line, 11);
        files.push({ kind: "unmerged", index: parts[1][0], worktree: parts[1][1], path: parts[10] });
        break;
      }
      case "?":
        files.push({ kind: "untracked", index: "?", worktree: "?", path: line.substring(2) });
        break;
      case "!":
        files.push({ kind: "ignored", index: "!", worktree: "!", path: line.substring(2) });
        break;
    }
  }

  return { branch, files };
}

/** Split into exactly `count` fields; the last one keeps any spaces (paths may contain spaces). */
function splitFields(line: string, count: number): string[] {
  const result: string[] = [];
  let pos = 0;
  for (let n = 0; n < count - 1; n++) {
    const next = line.indexOf(" ", pos);
    if (next < 0) {
      result.push(line.substring(pos));
      pos = line.length;
      continue;
    }
    result.push(line.substring(pos, next));
    pos = next + 1;
  }
  result.push(line.substring(pos));
  return result;
}

export type GroupId = "merge" | "index" | "workingTree" | "untracked";

export interface GroupedEntry {
  group: GroupId;
  file: FileStatus;
  /** Status letter to show for this group. */
  letter: string;
}

/** Distribute entries into SCM groups the same way VS Code's built-in Git does. */
export function groupStatus(files: FileStatus[]): GroupedEntry[] {
  const result: GroupedEntry[] = [];
  for (const file of files) {
    switch (file.kind) {
      case "unmerged":
        result.push({ group: "merge", file, letter: "!" });
        break;
      case "untracked":
        result.push({ group: "untracked", file, letter: "U" });
        break;
      case "ignored":
        break;
      default:
        if (file.index !== ".") result.push({ group: "index", file, letter: file.index });
        if (file.worktree !== ".") result.push({ group: "workingTree", file, letter: file.worktree });
    }
  }
  return result;
}
