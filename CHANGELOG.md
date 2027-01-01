# Changelog

## 0.10.0

- A dropped IBM i connection that Code for IBM i still reports as connected is now treated as disconnected, with a clear message instead of "Cannot read properties of undefined (reading 'execCommand')"
- Auto fetch (`ifsGit.autofetch`, every `ifsGit.autofetchPeriod` seconds, default 180): open repositories that track a remote branch are fetched in the background, so new commits on the server show in the status bar (↓). Asked once, like VS Code's Git. Uses only saved credentials and never asks for them (when the server needs credentials that are not saved, it pauses, noted in Show Git Output, and resumes once they are entered with Fetch, Pull or Push), is skipped while the window is not focused (and done when it is again), and backs off after repeated errors

## 0.9.0

- Folder colours no longer stay behind after a very large change, e.g. `node_modules` added to `.gitignore` in a repository where its thousands of files were untracked: above 500 changed files, all IFS Git decorations are refreshed at once
- Merge conflicts in IFS files: **Accept Current Change**, **Accept Incoming Change**, **Accept Both Changes** and **Open in Merge Editor** above each conflict (VS Code's own Merge Conflict extension colours the blocks in IFS files too, but shows these buttons only for local files)
- **Open in Merge Editor** (inline button on files in Merge Changes, also from the Command Palette): VS Code's 3-way merge editor with the base, Current (HEAD) and Incoming (MERGE_HEAD) versions; the result is written to the IFS file; finish with Ctrl+S and Stage (there is no Complete Merge button for IFS files). Setting `ifsGit.mergeEditor` opens it when a conflicted file is clicked
- Staging a file that still contains conflict markers asks first

## 0.8.0

- A leftover `.git/config.lock` is now also recognized when git (as in PASE) reports only "could not lock config file .git/config": IFS Git offers to delete it, after checking that it really exists
- Branch commands: **Merge...** (conflicts go to Merge Changes, with an **Abort Merge** button), **Abort Merge**, **Rename Branch...**, **Delete Branch...** (asks before force-deleting an unmerged branch) and **Delete Remote Branch...**. Renaming or deleting a branch that is on the server asks whether to do the same there
- The repository's `...` menu has the same layout as VS Code's own Git: Pull, Push, Checkout to..., Fetch, then **Commit**, **Changes**, **Pull, Push**, **Branch** and **Stash** submenus
- IFS repositories in the Source Control **Repositories** list have the same `...` menu and a Sync button; right-clicking them offers Close Repository and Show Git Output

## 0.7.0

- **Clone Git Repository...**: clones a repository straight into the IFS (`git clone` runs in PASE) and opens it. From the Command Palette or the Source Control view's welcome buttons, paste the URL (taken from the clipboard when it holds one) and choose the IFS folder; from an IFS Browser folder's menu, the repository is cloned into that folder. Credentials are asked for and remembered as for pull/push. Azure DevOps' "Clone in VS Code" button always clones locally (it is handled by VS Code's own Git), so copy the HTTPS URL from its Clone dialog instead

## 0.6.0

- **Open Git Repository...** and **Initialize Git Repository...** from the Command Palette suggest the folders of the typed IFS path as you type: git repositories are marked, choosing a folder enters it, the first item takes the typed path as it is
- When no repository is open, the Source Control view offers **Open IFS Git Repository** and **Initialize IFS Git Repository** buttons (while connected to IBM i), next to VS Code's own Open Folder / Clone Repository
- **Initialize Git Repository...** in the IFS Browser folder menu and the Command Palette, and as a button in the "not inside a git repository" message: runs `git init` in the folder and opens the new repository. The first branch is `main` unless git's `init.defaultBranch` says otherwise. A folder inside an open repository can be opened or initialized as a repository of its own

## 0.5.0

- Blame: the line with the cursor shows who last changed it, when and why in the same format as VS Code's own Git blame ("commit message, Author (3 days ago)"); the hover shows the commit with buttons to copy its hash, open its changes to the file and open the blame settings. **IFS Git: Toggle File Blame** shows the author of every line. One git command per file version; while you type, the blame moves with the text (changed lines show as uncommitted) and unsaved changes are blamed too, so line numbers match the editor. Setting `ifsGit.blame.currentLine` turns the cursor-line text off
- Also available on [Open VSX](https://open-vsx.org/extension/leszekczajka/ibmi-ifs-git) for VSCodium and other VS Code-compatible editors; README has a new Installation section
- Correction to 0.4.1: folders are marked only where VS Code knows their address, e.g. in the Explorer. In the Code for IBM i IFS Browser, folder items have no address yet, so they cannot be decorated; requested in [codefori/vscode-ibmi#3581](https://github.com/codefori/vscode-ibmi/issues/3581)

## 0.4.1

- Folders that contain changed files are marked too (colour and dot), in the IFS Browser and the Explorer, like VS Code's Git does
- Repositories are listed in Source Control as "IFS: <name>" (was "IFS Git: <name>")
- Status bar: the IFS repository is named ("IFS: <name>", click to choose another IFS repository), the branch shows * when there are uncommitted changes, and the IFS items stay together, before VS Code's own source control items

## 0.4.0

- New **IFS Git: History** view in the Source Control side bar: commits of the current repository (unpushed ones marked), the files each commit changed, and a diff on click; load more, copy commit hash. Branch names are shown compactly: a branch that matches its remote appears once with ☁, remote HEAD is left out. Merge commits (e.g. "Merged PR ...") list the files they changed compared with their first parent. (VS Code's Graph view needs a proposed API that Marketplace extensions cannot use.)

## 0.3.4

- After sync, pull, checkout, discard and stash, only editors of files the operation actually changed are reloaded. A sync that brings nothing new no longer switches through all open tabs

## 0.3.3

- Fixed "Actual command not found, wanted to execute ifsGit.sync" when clicking the status bar while it was being updated

## 0.3.2

- The sync item in the status bar spins while a git operation (sync, pull, push, fetch, ...) is running
- README: clarify that the extension works with git repositories in the IFS, not with source members

## 0.3.1

- When a repository cannot be opened, git's own error message is shown instead of a generic one
  (for example "detected dubious ownership in repository", together with git's suggested fix)
- When git is not found at `ifsGit.gitPath`, the message offers install instructions (`yum install git`)
  and a shortcut to the setting; this is also reported when repositories are detected automatically

## 0.3.0

First public release (preview).

- Source Control view for git repositories cloned in the IFS on IBM i, using the Code for IBM i SSH connection
- Diff views and change markers in the editor gutter (quick diff)
- Stage, unstage, discard, commit, amend
- Branch checkout and creation, fetch, pull, push, publish, sync, stash
- Credentials for HTTP/HTTPS remotes requested in VS Code and remembered in VS Code's secret storage
- File decorations in the Explorer and on editor tabs
- Branch and sync status bar items following the repository of the active editor
- Automatic repository detection and restore on reconnect
- "Open Git Repository..." in the IFS Browser context menu
- Offer to delete lock files left behind by interrupted git commands
