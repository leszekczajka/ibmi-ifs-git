import * as vscode from "vscode";
import * as posix from "path/posix";

export interface DirectoryEntry { name: string; repo: boolean }

interface Item extends vscode.QuickPickItem {
  path: string;
  kind2: "accept" | "repo" | "folder";
}

export interface PickDirectoryOptions {
  title: string;
  /** Text of the item that accepts the typed path, e.g. "Open" or "Initialize repository in". */
  acceptLabel: string;
  initial: string;
  list: (directory: string) => Promise<DirectoryEntry[]>;
  /** Selecting a repository accepts it (Open); otherwise every folder is entered (Initialize). */
  repositoriesAccept: boolean;
}

/** "/home/user/pro" → ["/home/user/", "pro"]; "/home/user/" → ["/home/user/", ""]. */
export function splitTyped(value: string): [string, string] {
  if (!value.startsWith("/")) return ["", value];
  const i = value.lastIndexOf("/");
  return [value.substring(0, i + 1), value.substring(i + 1)];
}

/**
 * An IFS path box that suggests the subdirectories of what has been typed so far, like VS Code's
 * own "simple" file dialog: git repositories are marked, choosing a folder enters it, and the first
 * item always accepts the typed path as it is. Listing a directory is one SSH command; results are
 * kept for the life of the box.
 */
export function pickDirectory(options: PickDirectoryOptions): Promise<string | undefined> {
  return new Promise(resolve => {
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = options.title;
    qp.placeholder = "IFS directory, e.g. /home/user/project";
    qp.ignoreFocusOut = true;
    qp.matchOnDescription = false;
    qp.value = options.initial;

    const cache = new Map<string, Promise<DirectoryEntry[]>>();
    let shownDir: string | undefined;
    let entries: DirectoryEntry[] = [];
    let done = false;

    const finish = (value: string | undefined) => {
      if (done) return;
      done = true;
      qp.hide();
      resolve(value?.trim().replace(/(.)\/+$/, "$1") || undefined);
    };

    const render = () => {
      const typed = qp.value.trim();
      const [dir] = splitTyped(typed);
      const items: Item[] = [];
      if (typed) {
        items.push({
          label: `$(check) ${options.acceptLabel} ${typed.replace(/(.)\/+$/, "$1")}`,
          path: typed, kind2: "accept", alwaysShow: true,
        });
      }
      if (dir && dir === shownDir) {
        for (const e of entries) {
          const path = posix.join(dir, e.name);
          items.push({
            // The full path as label, so the box's own filtering matches what is typed
            label: `${e.repo ? "$(repo)" : "$(folder)"} ${path}`,
            description: e.repo ? "git repository" : undefined,
            path, kind2: e.repo ? "repo" : "folder",
          });
        }
      }
      qp.items = items;
    };

    const load = (dir: string) => {
      if (!dir) return;
      let listing = cache.get(dir);
      if (!listing) {
        listing = options.list(dir).catch(() => []);
        cache.set(dir, listing);
      }
      qp.busy = true;
      listing.then(list => {
        if (splitTyped(qp.value.trim())[0] !== dir) return; // typed on meanwhile
        shownDir = dir;
        entries = list;
        qp.busy = false;
        render();
      });
    };

    const onValue = () => {
      const [dir] = splitTyped(qp.value.trim());
      render();
      if (dir !== shownDir) load(dir);
    };
    qp.onDidChangeValue(onValue);

    qp.onDidAccept(() => {
      const item = qp.selectedItems[0] ?? qp.activeItems[0];
      if (!item || item.kind2 === "accept") return finish(item?.path ?? qp.value);
      if (item.kind2 === "repo" && options.repositoriesAccept) return finish(item.path);
      qp.value = item.path + "/"; // enter the folder
      onValue();
    });

    qp.onDidHide(() => finish(undefined));
    qp.show();
    render();
    load(splitTyped(qp.value.trim())[0]);
  });
}
