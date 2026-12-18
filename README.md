# History Keeper
[![Version](https://img.shields.io/github/package-json/v/VirtualVFix/vscode-history-keeper?label=version)](CHANGELOG.md)
[![Language](https://img.shields.io/badge/language-TypeScript-3178C6?logo=typescript&logoColor=white)](https://github.com/VirtualVFix/vscode-history-keeper)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.81.0-007ACC)](https://code.visualstudio.com/)
[![License](https://img.shields.io/github/license/VirtualVFix/vscode-history-keeper)](LICENSE)
[![AI agents](https://img.shields.io/badge/AI%20agents-supported-3FB950)](docs/agents-history-keeper.md)

History Keeper keeps a copy of every file you save, so you can compare and restore old versions without git. The copies are kept in one zip per month, in a `.history` folder inside each project or in one folder you pick for all projects. A History view lists them by date, any version can be compared with the current file or with another version, and a restore can be undone. Changes that another program makes on disk, like a coding agent's edits, get versions too.

## Links
- [VS Code's own local history](https://code.visualstudio.com/docs/editor/codebasics)
- [Multi-root workspaces](https://code.visualstudio.com/docs/editing/workspaces/multi-root-workspaces)
- [History Keeper repository](https://github.com/VirtualVFix/vscode-history-keeper)
- [Releases](https://github.com/VirtualVFix/vscode-history-keeper/releases)

## More extensions
| Extension | What it does |
|-----------|--------------|
| [Task Bar](https://github.com/VirtualVFix/vscode-task-bar) | Your tasks.json tasks in the status bar, with buttons for the ones you pin |
| [Bookmark Hub](https://github.com/VirtualVFix/vscode-bookmark-hub) | Bookmarks in your files, with every project's bookmarks in one side bar |

## Contents
- [Install](#install)
- [What it does](#what-it-does)
- [Storage](#storage)
  - [Project mode](#project-mode)
  - [Folder mode](#folder-mode)
  - [Files outside the workspace](#files-outside-the-workspace)
  - [File layout](#file-layout)
  - [Monthly archives](#monthly-archives)
  - [Moving history](#moving-history)
- [The History view](#the-history-view)
- [Comparing and restoring](#comparing-and-restoring)
- [Changes made outside VS Code](#changes-made-outside-vs-code)
- [Keeping .history out of git and search](#keeping-history-out-of-git-and-search)
- [Metrics](#metrics)
- [VS Code's built-in history](#vs-codes-built-in-history)
- [Settings](#settings)
  - [Built-in excludes](#built-in-excludes)
  - [Storage limit](#storage-limit)
  - [Dot files](#dot-files)
- [Commands](#commands)
- [Keybindings](#keybindings)
- [Output channel](#output-channel)
- [For AI agents](#for-ai-agents)
- [Limits](#limits)

## Install
History Keeper needs VS Code 1.81 or newer. It runs in Restricted Mode, because it only copies files you save. It does not support virtual workspaces, because the copies need files on disk.

In Restricted Mode, History Keeper uses only the user values of `historyKeeper.daysLimit`, `historyKeeper.maxVersionsPerFile`, `historyKeeper.storage.maxSizeMB` and `historyKeeper.storage.trimOrder`. A setting of the workspace or of a folder can't change what gets deleted until you trust the workspace.

Download the `.vsix` file from the Releases page, then install it:

```sh
code --install-extension vscode-history-keeper-<version>.vsix
```

To build the `.vsix` from the source:

```sh
npm ci
npm run package
```

## What it does
- Keeps a version of each file every time you save it, for text files and notebooks.
- Keeps the file as it was on disk before your first save, so the first change has something to compare with.
- Keeps versions of changes that another program makes on disk, marked "Changed on disk".
- Stores versions in `.history` inside each project, or in one folder for all projects. Files outside every workspace folder are kept too.
- Packs new versions into one zip per storage folder and month, `history-YYYY-MM.zip`. Versions that are plain files are still read, and a setting turns the zips off.
- Shows a History view with its own icon in the activity bar, or as a section of the Explorer, with the versions of the active file, of all files, of files that match a pattern, or of deleted files.
- Compares a version with the current file, with the previous version or with any other version, in a diff editor. Versions open read-only.
- Restores a version, and keeps the content it replaced as a version first, so a restore can be undone. Brings back a deleted file from its newest version.
- Saves a checkpoint of a file with a note, like "Before splitting parse()".
- Moves a file's history when you rename or move the file or its folder in VS Code.
- Skips a save when nothing changed, and drops old versions by age, by count and by the size of a project's history.
- Keeps a project's history under 100 MB by default, and a file's versions under 100. See Storage limit under Settings.
- Keeps dot files, and common generated files like build output, dependencies and caches, out of the history by default, with a built-in list that you can add to and take from. See Built-in excludes and Dot files under Settings.
- While a file keeps changing, keeps its first version and then the state at the end of each time window, 5 seconds by default (`historyKeeper.mergeWindow`).
- Waits up to 4 seconds when you close or reload a window, so versions still being written or held for the end of a window are kept.
- Offers to keep `.history` out of git and out of search the first time a project gets one.
- Marks the versions that coding agents write, so you can tell them from your own.

The History view on the active file. Versions are grouped by date, the two an agent wrote have purple icons, and a checkpoint shows its note:

![The History view with the versions of tax.ts, grouped by date](docs/images/history-view.png)

Yesterday's checkpoint compared with the file as it is now:

![A version of tax.ts compared with the current file in a diff editor](docs/images/compare.png)

## Storage
`historyKeeper.storage.mode` picks where the versions of a project live. Both modes use the same file names and the same layout inside a storage root. New versions go into a zip of the month, see Monthly archives.

| Mode | Storage root | Example version |
|------|--------------|-----------------|
| `project` (default) | `<project>/.history` | The entry `src/app/main_20261129120501.ts` in `.history/history-2026-11.zip` |
| `folder` | `<storage folder>/<name>-<hash>` | The entry `src/app/main_20261129120501.ts` in `~/history/alpha-afcf74e2/history-2026-11.zip` |

### Project mode
Versions sit in a `.history` folder at the root of each project. The folder moves, is copied and is deleted with the project. Nothing is written outside the project, except for files that are outside every workspace folder (see Files outside the workspace).

The first time a project gets a `.history` folder, History Keeper offers to keep it out of git and search. See Keeping .history out of git and search.

### Folder mode
Every project keeps its versions in its own folder inside one storage folder, set with `historyKeeper.storage.folder`.

- `<name>` is the base name of the project's root folder. Each run of characters outside `A-Z`, `a-z`, `0-9`, `.`, `_` and `-` becomes one `-`, and the result is cut to 50 characters. A root with no base name, like `/`, gives `project`.
- `<hash>` is the first 8 hex characters of the SHA-1 of the root path, as VS Code writes it (`Uri.fsPath`), without a trailing separator.
- `/w/alpha` gives `alpha-afcf74e2`. `/Users/dev/projects/my app` gives `my-app-4d8d9df6`.

The hash keeps two projects with the same folder name apart. Each storage root also holds a `project.json` with the project's name and root, so you and Relocate Project can tell which project the folder belongs to:

```json
{
  "name": "alpha",
  "root": "/w/alpha"
}
```

The storage folder is the setting `historyKeeper.storage.folder`:

- An absolute path. `~` and `~/...` expand to your home folder.
- Empty (the default) means the `history` folder inside the extension's global storage, like `~/Library/Application Support/Code/User/globalStorage/virtualvfix.vscode-history-keeper/history` on macOS. It works without setup. VS Code builds with another name, like Insiders, use their own folder in place of `Code`. A custom user data folder, or a remote server (its data is under `~/.vscode-server/data`), keeps that `history` folder in its own user data instead.
- A relative path writes a warning to the Output channel and falls back to that global storage folder.
- The setting is machine-scoped, so Settings Sync doesn't carry one computer's path to another.
- The folder is used for files outside the workspace in `project` mode too.

### Files outside the workspace
A file that no workspace folder contains gets history too, when `historyKeeper.enabled` is `always` (the default). In a window with no folder open, every saved file is one of these. Their versions go under `_external` in the storage folder, in both modes, in a folder that mirrors the file's full path without its leading `/`:

| File | Version |
|------|---------|
| `/home/me/notes/todo.md` | `<storage folder>/_external/home/me/notes/todo_20261129120501.md` |
| `C:\work\notes\todo.md` | `<storage folder>/_external/C/work/notes/todo_20261129120501.md` |
| `\\server\share\todo.md` | `<storage folder>/_external/UNC/server/share/todo_20261129120501.md` |

- With zips, these versions are entries of `<storage folder>/_external/history-YYYY-MM.zip`, named like the table's paths after `_external/`. Every window shares those zips.
- With `project` mode and an empty `storage.folder`, `_external` sits in the extension's global storage folder. Setting the folder, and answering Move, takes `_external` along.
- Changing `storage.mode` doesn't move `_external`. Changing `storage.folder` does, through the question under Moving history.
- Every window and every project shares one `_external` folder, so the History view never lists all of it. The Current File filter shows the active file's versions wherever they live, and the compare, restore and checkpoint commands work on the active file.
- To turn this off, set `historyKeeper.enabled` to `workspace`. Then only files inside a workspace folder get history.
- Changes made outside VS Code to these files are kept too, while the file is open in a tab or got a version in this window. See Changes made outside VS Code.

### File layout
Inside a storage root, the layout mirrors the project: `<folder in the project>/<name>_<yyyyMMddHHmmss><ext>`. These names are the names of plain files and the names of the entries in a month's zip alike, see Monthly archives. The time is local time, to the second. The file name splits into name and extension at the last dot, unless the dot starts the name:

| File | Version |
|------|---------|
| `main.ts` | `main_20261129120501.ts` |
| `a.test.ts` | `a.test_20261129120501.ts` |
| `.env` | `.env_20261129120501` |
| `.env.local` | `.env_20261129120501.local` |
| `Makefile` | `Makefile_20261129120501` |

- A second save in the same second replaces the first, whatever kind it is. The exception is a version held for the end of a time window, see Limits.
- A file in the storage root whose name doesn't match the format is ignored. An existing `.history` folder in the classic format, with the same names, is read as it is, and its versions show in the History view.
- The storage roots themselves never get history, whatever `exclude` and `excludeDotFiles` say.
- On Windows, paths that differ only in letter case, like `C:\work\a.ts` and `c:\work\a.ts`, are one file. They share one merge window and one history, and a delete of the file ends the window whichever way it is spelled.
- Temp files that end in `.hk-tmp` are ignored.

Next to a version there can be a sidecar, `<version file name>.meta.json`, for example `main_20261129120501.ts.meta.json`:

```json
{
  "kind": "checkpoint",
  "note": "Before splitting parse()",
  "source": "agent"
}
```

| Field | Meaning |
|-------|---------|
| `kind` | How the version came to be, from the table below. Left out means `save` |
| `note` | Optional. One line about the version. Shows as the row's description. A note longer than 1,000 characters is cut to the first 1,000 when it is read. The file is not changed, and two notes that differ only after the cut still count as different labels |
| `source` | Optional. `"agent"` for a version a coding agent wrote. Any other value is dropped |

| Kind | Made by | Icon | Label in the view |
|------|---------|------|-------------------|
| `save` | A save in VS Code. It has no sidecar | Hollow dot | None |
| `original` | The first save of a file without history: the file as it was on disk | Filled dot | Original |
| `disk` | A change another program made on disk | Pencil | Changed on disk |
| `beforeRestore` | A restore, for the content it replaced | Undo arrow | Before restore |
| `checkpoint` | Save Checkpoint, or an agent | Bookmark | Checkpoint |

A sidecar exists only for a kind other than `save`, or when there is a note or a source. Delete, purge, rename and storage moves take it along. A sidecar that can't be read is ignored and its version counts as a `save`. The Output channel says so. A sidecar larger than 64 KiB (65,536 bytes) is ignored the same way, without being read: its version gets the default label, a `save`, and the file is left as it is. One that grows past 64 KiB after its size was looked at is read no further than that, and is ignored too. A label entry in a zip is ignored the same way, without being read, when it records more than 64 KiB, or when it stores more than 128 KiB (131,072 bytes), even if it records a small size. The sweep leaves such an agent checkpoint plain. The Output channel notes it at debug level.

Old versions are dropped after each save of a file: by age (`daysLimit`) and by count (`maxVersionsPerFile`, 100 by default), never the version just written. The age comes from the timestamp in the name, not from file dates, which change when folders are copied. Purge Old Versions runs the same rules for the open projects, the old places of a storage move that isn't finished, and `_external` at once. It applies `daysLimit`, `maxVersionsPerFile` and `historyKeeper.storage.maxSizeMB` together. Only a trim after a save keeps the version just written: Purge Old Versions doesn't know which version a save wrote, so it has no such protection. Its size trim still leaves every version saved in the last 60 seconds, as any size trim does. A project that isn't open is left as it is. A delete or a purge removes files one at a time, never a folder that still holds something, and never follows a link out of a storage root (see Limits). A project whose history is over `historyKeeper.storage.maxSizeMB` is trimmed after that, see Storage limit under Settings.

### Monthly archives
With `historyKeeper.storage.archive` at `monthly` (the default), History Keeper writes a new version into the zip of its month in the storage root, `history-YYYY-MM.zip`, for example `.history/history-2026-11.zip`. The month is the one in the version's own time, the first six digits of its name, so an older month can get a version too. `_external` has its zips too, shared by every window.

- Inside a zip, an entry has the name the plain file would have, like `src/app/main_20261129120501.ts`. A sidecar is an entry next to its version, `src/app/main_20261129120501.ts.meta.json`. Unzipping a month into an empty folder gives the plain layout back.
- A month goes on in a second part, `history-YYYY-MM.N.zip` (`history-2026-11.2.zip`, then `.3.zip`), once the zip holds 30,000 entries or reaches 2 GB. Each part is a zip of its own. A part also takes no more entries once the list of entry names in it would pass 64 MB, which is as much as History Keeper reads. Every write checks that before it changes the zip, so History Keeper never writes a zip that it would refuse to open. A save that would pass it goes to the next part of the month. A rewrite that would pass it, such as a rename or move to longer paths, is refused, and the zip stays as it is. A repair never writes such a list either: a damaged part whose rebuilt list would pass 64 MB counts as one that can't be repaired. It isn't tried again while its file is unchanged, and a save for that part stays a plain version.
- `project.json` stays a plain file in the storage root.
- Plain versions are still read, and the History view shows them with the zips: the classic `.history` format, versions kept as plain files because a zip couldn't be written, and everything written while `storage.archive` was `off`. A plain file and a zip entry with the same name, the same bytes and the same label (kind, note and agent source) show as one version. With other bytes, or with another label, they show as two, and Delete Version on the zip's row leaves the plain one. A plain pair whose label file is larger than 64 KiB is never taken for a twin: it is a row of its own next to the archived one.
- A save adds the version to the zip in place, under a lock file next to it, `history-2026-11.zip.hk-lock`, so several windows can write to one zip. When the lock isn't free for a few seconds, or the zip can't be written, the save keeps a plain version. It moves into the zip at the next migration pass: at start, once the workspace is trusted, or when you switch back to `monthly`. A lock that a crashed window left behind counts as stale after 15 seconds. When two names lead to one zip through hard links, for example after a move that stopped part way or a hard-linked backup, the zip is copied to a file of its own before the first write, so the other name keeps its bytes and its own lock. A failure to repair a zip that is only temporary, like a lock that timed out, is not remembered as damage: the next read or save tries again. A held version is checked again once it has the lock: when another window wrote a checkpoint or another version that isn't a plain save at that second, in this part or another part of the month, while it waited, the held version is skipped and the other one stays.
- You may see more files next to a zip. A `.hk-stale` file, like `history-2026-11.zip.hk-lock.<token>.hk-stale`, is a stale lock that a window moved aside before it took over. A `.hk-tmp` file is a zip being rewritten, and a later write deletes it once it is an hour old. A `.hk-damaged` file is a copy of a zip that a crash cut in the middle of a write, kept for at least 7 days (see Limits). A storage root can also hold `history-0000-01.zip.hk-lock`, History Keeper's size lock. A window holds it while it runs a size trim, so only one window at a time trims the storage folder. No zip belongs to it, and it is not a version: leave it alone.
- Delete Version and Delete File History rewrite the zip at once, and the deleted bytes are gone. Retention (`daysLimit` and `maxVersionsPerFile`) and Purge Old Versions take versions out of the zip and mark them dead, so they can't be read. The bytes stay in the file until it is compacted, which happens after a quarter of the zip, and at least 1 MB, is dead. A zip with nothing left in it is deleted. An entry that is neither a version nor a version's label, like a `notes.meta.json` that another tool put there, counts as something left: it keeps its bytes, and the zip stays. A trim for the storage limit marks versions dead the same way, and compacts the zips it touched at once when their dead bytes keep the project over the limit on disk (see Storage limit).
- History from before the upgrade moves into the zips in the background, one storage root at a time, and the Output channel says how many versions moved in each storage root where any did. This includes a `.history` in the classic format. Each plain file is deleted once its copy in the zip is checked, and the zip and the folder that holds it have been flushed to disk, so a power loss leaves the plain file or the zip, never neither. That holds for a zip an interrupted earlier pass left too: a later pass flushes it before it deletes a plain file because of it. The pass works in batches of at most 32 MB, counting each version with its label. A version whose files alone are over that stays plain, without being read, and the Output channel names it at debug level. A pair whose size changed between the measure and the read stays plain too, until a later pass. Each file is read only up to its measured size and one byte more, so one that grew meanwhile isn't loaded whole. The pass runs at every start, when you trust a workspace, and when you switch back to `monthly`. In a workspace you haven't trusted, a project's own `.history` waits for trust. Versions kept as plain files because a zip couldn't be written move in during this pass too. A plain version whose name the zip already holds with other bytes stays plain, and the Output channel names it. Until the pass is done, the History view shows what is plain and what is in zips together.
- A coding agent writes its checkpoints as plain files, with `"source": "agent"` in the sidecar. The sweep moves only these, as they come: once the version and its sidecar have been quiet for 2 seconds, History Keeper moves them into the zip of its month. The sweep checks each pair again right before it moves it, and leaves one that changed, or whose label is no longer an agent's, after it was chosen. The sweep runs when files change or a folder is created in a storage folder, and on Refresh, and the pass at start takes these files too. It runs only while `storage.archive` is `monthly`, so under `off` checkpoints stay plain. In a workspace you haven't trusted, it leaves a project's own `.history` alone. A checkpoint that is already in a zip can't be deleted as a file, so delete it in the History view.
- Set `historyKeeper.storage.archive` to `off` to write new versions as plain files again. Zips are still read, so nothing is hidden. When you switch to `off` and the history holds zips, History Keeper asks "Unpack archived history into plain files?", with Unpack and Keep Archives. History: Unpack Archives does the unpacking at any time. While the setting is `monthly`, the command offers "Unpack and Turn Off" (and Cancel), which unpacks and also sets `off`, because the next migration pass would pack the plain files into zips again otherwise. When the setting is already `off`, it only unpacks. Unpacking writes every version back as a plain file, never over a file that exists, leaves the ones that clash in the zip and names them in the Output channel, and removes what it unpacked from the zip. Each file is created only where nothing is, in one step, so a file that appears at the name while Unpack runs is never replaced, and its version stays in the zip. The new files and their folders are flushed to disk before the zip is changed. When that fails, the zip stays whole and the Output channel says so. The count in the message counts a version once for each project it belongs to. Unpack covers the open projects, the old places of a storage move that isn't finished, and `_external` in the storage folder. A project that isn't open keeps its zips, so open it in VS Code and run Unpack Archives there. A version named in a `Left ...` line in the Output channel stayed in its zip because of a name clash with a different file: check that file, move or delete it, and run Unpack Archives again. Do this before you go back to a 0.1.x version of History Keeper, which doesn't read zips.

A zip is a standard zip file, so `unzip -l history-2026-11.zip` lists a month and any archive manager opens it. Read it, and don't change it: a program that writes to a zip while VS Code does can lose versions (see Limits). A reader can fail for a moment while a window writes, so read again. A coding agent extracts the months it needs into a folder outside the project, see [the agents guide](docs/agents-history-keeper.md).

### Moving history
- Renaming or moving a file or a folder in VS Code moves its history along, when `historyKeeper.trackRenames` is on. Deleting a file keeps its history. The file then shows under the Deleted Files filter.
- History in zips moves too. A rename or a move writes the entries of the file or folder under their new names in each month's zip that holds them. A storage move and Relocate Project take the zips along: a month with no zip at the new place moves as a file, and a month that has a zip at both places is merged. A version that clashes with a different one at the new place stays where it was, and the Output channel names it, as for plain files. A rename into a storage folder that doesn't take zips (`storage.archive` is `off`, or a project in a workspace you haven't trusted) writes the moved versions there as plain files, never over a file that exists. History in zips in a workspace you haven't trusted doesn't move: it stays under the old name, with a warning.
- Changing `historyKeeper.storage.mode` or `historyKeeper.storage.folder` asks "Move existing history?" in a modal. The detail names where new versions go, and, when the storage folder changes, where `_external` sits now and where it goes. Move takes the old versions to the new place, merged with what is there. Keep Both leaves the old versions where they are. Escape works like Keep Both. The question waits a second after the last change, so typing a path in the Settings editor asks once. If the settings change again while the question is open, it asks again for the new place, so the history never goes to a place the question didn't name.
- A move never deletes history to make room. Identical versions merge: a version with the same content, and the same note and kind, at the new place is not copied again. An entry that clashes with a different one at the new place stays where it was, and the Output channel names it. That is a different version with the same file name, or a file, a folder and a link under one name, or two places that are one folder through a link. A plain version whose sidecar is larger than 64 KiB stays where it was too, since that sidecar isn't read or copied. After a storage switch, a message says how many entries stayed.
- A move takes a version out of its old zip only after the copy at the new place is safe. The files it placed and the folders that hold them are flushed to disk first. When the move creates the destination storage folder, or folders above it, they are flushed before a version is removed from a zip too. A copy that was at the new place already, in a zip or as a plain file, maybe from a try that was interrupted, is flushed with its folders before the old one goes. When a flush fails, the version stays in the old zip, and the Output channel warns `Left <archive> where it is: its versions stay here (<reason>)`, with a reason like `Couldn't flush <path>: ...`. That holds for the zips of a rename or of a move of a file or folder, which goes on with the next zip. A storage move or Relocate Project that merges a zip into one the new place already has logs the same warning for the zip that stays, then stops, and the move is asked for again later. When a move to plain files fails after it wrote the label, it takes the label back, and the next try is not blocked by it. A try that finds the label and the version it placed itself finishes them.
- A move that stops part way is kept, not lost, and every version stays findable while it waits, before and after a reload. A move that can't write down its progress doesn't start that step. The next window asks "Finish moving the history?". The detail lists the storage folders that moved and the ones still to move, and says where `_external` sits. Move finishes the move. Keep Both leaves the rest where it is. Closing the question without an answer decides nothing, and it comes back at the next start or the next settings change. An error that stops a move says how many storage folders moved, like "Moved: 2 of 5 roots".
- Relocate Project is for a project folder that moved or was renamed in `folder` mode. The new folder gets a new hash, so the old storage folder looks like another project's. Open the project from its new place, run History: Relocate Project..., pick the old project (every storage folder whose project is not open is listed, with its root), then pick the open project that holds the files now. A storage folder is listed only when its name matches the root in its `project.json`. The old storage folder merges into the new one, with the same rules as above. When entries are left behind, the message says how many stayed and asks you to run Relocate Project again once they are sorted out. The old storage folder keeps its `project.json` until it is empty, so it stays in the list. In `project` mode `.history` moves with the folder, so there is nothing to relocate.

## The History view
The view is called History. By default it has its own icon in the activity bar and fills the side bar. Set `historyKeeper.tree.location` to `explorer` to make it a section of the Explorer instead.

The Filter button in the title bar opens a menu that picks what the view lists. The filter is kept for the workspace:

| Filter | Lists |
|--------|-------|
| Current File (default) | The versions of the active editor's file, wherever they live. It follows the editor |
| All Files | Every file with history in the open projects, under its project when there are several |
| Specific File... | Files in the open projects that match a pattern. Plain text matches any part of the path inside the project, ignoring case. A pattern with glob characters, like `*.md` or `src/**/*.ts`, is a glob, and one without a `/` matches file names |
| Deleted Files | Files that have history but are gone from disk |

![The Filter menu of the History view, with Current File, All Files, Specific File... and Deleted Files](docs/images/filter-menu.png)

- Versions are grouped by date: Today, Yesterday, This week (from Monday), This month and Older. Dates follow `historyKeeper.dateLocale`.
- A version row shows its time, and its note or its kind as a description. The icon shows the kind (see File layout). A version a coding agent wrote has a purple icon, and its tooltip says "Written by an agent". The tooltip also has the full time, the kind, the note and the file's path.
- A file row shows the file name and its folder in the project. A deleted file says so.
- Each file shows `historyKeeper.tree.pageSize` versions, newest first, then a "Show more" row with the number of older versions. Clicking it shows the next page.
- Clicking a version compares it with the current file. For a deleted file there is nothing to compare, so it opens the version.
- Version rows have buttons for Compare with Current Version and Restore Version. A deleted file row has one for Restore Deleted File. The right-click menus have the other actions, see Commands.
- You can select several rows. Delete works on all of them, and two selected rows can be compared with Compare Selected Versions.
- The view refreshes on save, when you change the editor, and when versions change on disk, so a version that a program wrote into a storage folder shows without a Refresh. The Refresh button reads everything again.
- The All Files filter lists the open projects only. The view never shows other projects or the whole `_external` folder. Open a project to see its history.
- An empty view says what to do next, with a link to another filter.

## Comparing and restoring
- A version opens through a read-only `historykeeper:` document that keeps the file's extension, so syntax highlighting works and a version can't be edited by accident. A version in UTF-16 or in UTF-8 with a BOM opens and compares as text. When its bytes are broken, for example UTF-16 of odd length, it still shows as text in the byte order its BOM names, with replacement characters for the broken bytes.
- Compare with Current Version opens a diff with the version on the left and the file as it is now, editable, on the right. Compare with Previous Version compares a version with the one just before it. The oldest version has none.
- Two versions: select two rows and run Compare Selected Versions, or run Select for Compare on one row and Compare with Selected on the other. The older one is shown on the left.
- The diff title names the file and both times, like `main.ts (29 Nov 11:40:12) ↔ (29 Nov 12:05:01)`, or `main.ts (29 Nov 11:40:12) ↔ Current`. Times follow `dateLocale`.
- Compare Active File with Version... lists the active file's versions, newest first, with relative times and kinds. Show All Versions... lists every version in the open projects. Show Current Version, in the editor title of a version, opens the real file.
- Restore Version... asks first ("Restore main.ts to the version from 29 Nov 11:40:12?"), then keeps the current content as a `beforeRestore` version, then replaces the content. In an open file that is one edit, so Undo brings the old text back, and the file is saved. A file that isn't open is written on disk. When the safety version can't be kept, nothing is restored.
- Restore writes the bytes of the version it asked about, and no others. It reads that version before the question and checks the bytes again after your answer. When a sweep or a storage move put the version somewhere else meanwhile, Restore follows it, whether it is a plain file or in a zip. When the version is gone, or another version with the same file name and time took its place, Restore writes nothing, keeps no safety version and warns "The version from <time> of <file> is gone or was replaced. Nothing was restored."
- An open file is restored only when its version has the same text encoding as the open file. When it doesn't, Restore stops, names both encodings and changes nothing. Close the file and run Restore again, and the version's bytes are written as they are.
- A BOM names a version's encoding only when the rest of the version decodes cleanly in it: UTF-16 of even length with paired surrogates, or valid UTF-8. Otherwise the encoding is unknown, and Restore into an open file stops with the same warning. A file that isn't open gets the bytes as they are.
- A restore uses the text in the editor when the file has unsaved changes, so they are kept in the safety version.
- When the file changes while Restore keeps the safety version, for example you type in it, nothing is restored and Restore says so.
- A file that isn't open is checked again right before it is written. When it was opened, or changed on disk, while Restore kept the safety version, nothing is restored and Restore says so.
- Restore of a file that `exclude` or the dot rule (`excludeDotFiles`) keeps out of the history, or that `enabled` keeps out, asks first: "Restore Without a Copy" or "Restore and Keep a Copy". Cancel changes nothing.
- The question is about whether the file gets history and where its versions go. When either changes before the write, also while the safety version waits behind other writes, for example a setting or a storage move while the question is open, Restore writes nothing and asks again for the new state. That includes a history folder that changes before the safety version is written, for example when a storage move finishes first: the safety version is never written to another folder than the one the file had when you answered.
- Restore Deleted File... lists the files whose history is left but whose source is gone, asks for a version, and writes the file at its old path, with its folder if that is gone too. It writes only when the file is still absent. When the file came back meanwhile, it says so and restores nothing. It asks nothing else.
- Save Checkpoint... asks for a note and keeps the active file's current content as a `checkpoint`, even when it didn't change since the last version. The note is optional. It works on the editor's text when the file has unsaved changes.
- Delete removes the selected versions and their sidecars without asking. Delete File History asks first, because it can't be undone. Purge Old Versions says how many versions it removed.
- A notebook with unsaved changes stops Restore and Save Checkpoint. Save it first.

Compare Active File with Version..., with the newest version first, and each version's time, age, kind and note:

![The versions of tax.ts in a quick pick, with relative times and kinds](docs/images/quick-pick.png)

## Changes made outside VS Code
Another program can change a file while you work: a coding agent, a formatter run from a terminal, a code generator, a `git pull`. History Keeper watches each workspace folder. About 3 seconds after the last change to a file, it keeps a version of kind `disk` ("Changed on disk"), unless the content is the same as the newest version. The file is quiet for one second first, then its content is read, and the version is kept once the rest of the 3 second burst window has passed without a burst. The wait is longer when changes close in time to this one are still being reported, because they may turn out to be a burst. A file that changes again starts its own wait, so two edits 2 seconds apart each get a version.

`historyKeeper.captureExternalChanges` sets how far this goes:

| Value | Keeps a version when |
|-------|----------------------|
| `off` | Never. Only saves in VS Code make versions |
| `tracked` (default) | A file that already has history, or is open in an editor, changes on disk. Build output and generated files stay out |
| `all` | Any file in a workspace folder changes on disk |

- The usual rules apply: `enabled`, `exclude`, `excludeDotFiles`, `maxFileSizeMB` and the storage roots.
- A burst of more than 20 files within 3 seconds in one workspace folder, like a branch switch or an install, is skipped. The Output channel says `Skipped a burst of changes on disk in <folder>: more than 20 files changed within 3 s.` once when it starts. Bursts are counted per workspace folder, so a build in one folder doesn't drop the changes made on disk in the others. A workspace folder inside another one counts with the outer folder. A burst shows itself at its 21st file, so that folder's files that changed in the 3 seconds before it are skipped with it. The 3 seconds are judged by when the files changed, as the disk says, and by when the notices arrived. A burst whose notices come late or all at once is still recognised, and so is one that unpacks files with old change times.
- A file bigger than `maxFileSizeMB` is never read: its size is checked first.
- A save, restore or rename that VS Code does itself doesn't count as a change on disk.
- The version of a change on disk can be held until the end of the file's time window. See `historyKeeper.mergeWindow` under Settings.

Files outside the workspace folders are watched too, when `historyKeeper.watchOutsideFiles` is on (the default). A file is watched while it is open in a tab, or when it got a version in this window: you saved it, you ran Save Checkpoint on it, or a change on disk was kept. A change is dropped when the file leaves the watched files before its bytes are read or kept, for example when you turn `watchOutsideFiles` off while the change waits, even behind an earlier change of the same file.

- The rules are the same as for the workspace's files: `captureExternalChanges` (`tracked` means the file has history or is open in a tab), `exclude`, `excludeDotFiles`, `maxFileSizeMB` and `enabled`. A file outside the workspace folders is checked by its full path, so `~/.zshrc` gets none. Nothing outside is watched when `enabled` isn't `always`, or when `captureExternalChanges` is `off`.
- The window remembers up to 100 such files across reloads, newest first, in its workspace state. A file that is gone drops off the list when the window opens or another file joins it.
- There is one watcher per folder of these files, and it isn't recursive. Other files in those folders are ignored, and they don't count toward a burst.
- All outside files share one burst group, `files outside the workspace folders`, with the same limit of 20 files within 3 seconds.
- Each window watches its own files. Two windows that watch one outside file may both keep a change, and the second is usually skipped because the content equals the newest version.

History Keeper also watches the storage roots. A version or a sidecar that a program writes there, like a checkpoint from an agent, shows in the History view within a moment, and with its note and kind. A name that doesn't match the version format is ignored.

## Keeping .history out of git and search
In `project` mode, the first time a project gets a `.history` folder, History Keeper asks "Keep .history out of git and search in <project>?" with three answers:

| Answer | What happens |
|--------|--------------|
| Yes | Adds `.history/` to the project's `.gitignore` (the file is created when it is missing) unless the root `.gitignore` already ignores the folder, and adds `**/.history/**` to `search.exclude` and `files.watcherExclude` in the folder's `.vscode/settings.json` |
| Not Now | Doesn't ask again in this session. The question comes only when `.history` is first created, so later sessions don't ask either |
| Never for This Project | Remembers the answer for this project |

History Keeper reads the root `.gitignore` like git does: wildcards (`*`, `?`, `[...]`, `**`), escapes, trailing spaces, anchoring, lines for directories only, `!` lines, and the last matching line wins. It adds `.history/` only when the folder isn't ignored, so answering again changes nothing. A `!` line that takes the folder back is matched without regard to case, because a repo on macOS or Windows usually ignores case. In doubt, the line is added.

`historyKeeper.suggestIgnore` turns the question off. The folder mode keeps versions outside your projects, so it never asks. To do it by hand, add `.history/` to `.gitignore`, and this to the workspace or folder settings:

```json
{
  "search.exclude": { "**/.history/**": true },
  "files.watcherExclude": { "**/.history/**": true }
}
```

The built-in list already keeps `.history` from getting history of its own.

## Metrics
History Keeper can show a page of numbers about its own work: what the history holds, what it did in this window and how fast it writes. It is off by default, and while it is off nothing is measured.

- Turn on `historyKeeper.metrics.enabled`. No reload is needed.
- Run History: Show Metrics from the command palette, or click the dashboard icon in the History view's title bar. Both show only while the setting is on.
- The page updates at most once a second while it is visible.
- Turning the setting off closes the page and drops the numbers. Turning it on again starts from zero.

The metrics page for a window with two projects, after a few saves:

![The metrics page with its Storage, Activity and Write speed groups](docs/images/metrics.png)

The page has three groups:

| Group | What it shows |
|-------|---------------|
| Storage | Files with history and versions, in total and for each of the open projects and the shared `_external` folder (files outside every project, shared by all windows). Versions as plain files and in zips, "Size on disk", "Oldest version" and "Newest version". "Zips that need repair". "Folders that couldn't be read", shown only when there are some, because the other numbers are then short by what those folders hold |
| Activity | What this window did since the page's "Since HH:MM" time, which is when metrics were turned on: versions written (right away, at the end of a window, into zips, by kind), saves skipped and why, versions purged, "Content written", "Failed writes" and "Errors logged". Nothing is written to disk, so a reload starts from zero |
| Write speed | For each version write, the median, the 95th percentile and the max, in milliseconds. "Write rate" is "Content written" over the time spent writing. The same three numbers for "Waiting for a zip lock", "Rewriting a zip", "Purge" and "Sweeps that checked a folder". The percentiles come from the last 1,024 samples of each |

- The storage numbers are counted when the page opens and when you click Refresh on it. The count runs in the background and shows its totals as it goes.
- The Refresh button reads "Counting..." and is disabled from the click until the count ends.
- The count covers the open projects and the shared `_external` folder, in every place that holds their history, the old place of a storage move that is not finished included. It reads folder listings and, for each zip, its end record: up to 65,557 bytes from the end of the zip. In a small zip those bytes can include stored version data. It then reads the central directory, the zip's list of entries, and, when the first entry it lists doesn't start the file, the first 4 bytes of the zip, to see whether an entry starts there. The count extracts nothing, and it never writes or repairs anything.
- When the count fails, the page says so and the Output channel gives the reason.
- Storage "Counted at" is the local time (HH:MM:SS) that the last count finished. It shows once a count has finished.
- Storage "Zips that couldn't be read" shows only when above 0. It counts zips whose directory couldn't be read, because of no permission, a failing disk, a refused path, or a directory larger than History Keeper reads. It says nothing about the zip itself.
- Storage "Zips that need repair" counts only zips whose directory was read and found broken. A read error is not counted there.
- Activity "Saves skipped, file changed again before it was read" counts saves whose bytes changed on disk, by a later save or by another program, before History Keeper read them.
- Activity "Saves skipped, kept a protected version" counts writes held for the merge window that found a protected version in their second and left it alone. Protected is any version that isn't a plain save: checkpoints, notes, originals, copies kept before a restore, and agents' versions.
- Activity "Saves skipped, file missing" also counts saves whose file was gone when they were read.
- Activity "Saves skipped, settings changed" counts a save whose settings changed while it waited, only when the change maps to no other row. A file that became excluded, became a dot file or had history turned off counts under that setting's row.
- "Content written" is the size of the content before it is compressed into a zip.
- "Errors logged" counts the errors written to the History Keeper output channel.

## VS Code's built-in history
VS Code has its own local history. It is the Timeline view, with its `workbench.localHistory.*` settings, and it keeps its entries in VS Code's user data. History Keeper doesn't read, change or replace it, and both run side by side. To stop the built-in one, set `workbench.localHistory.enabled` to `false`.

| | VS Code's built-in history | History Keeper |
|--|----------------------------|----------------|
| Where it lives | In VS Code's user data | Zips and plain files in `.history` in each project, or in a folder you pick |
| Where you see it | The Timeline view | The History view, the palette and diff editors |
| Other tools | It uses VS Code's own storage format | Any tool can list, read, diff and copy the files, and any archive manager opens the zips, a coding agent included |
| With the project | It stays in VS Code's user data | In `project` mode `.history` is inside the project, so it goes with the folder when you copy or move it |
| After a reinstall | It is part of VS Code's user data | It stays where it is, because the files are not part of VS Code |
| Several computers | Each has its own | A shared storage folder can serve computers where a project has the same path, since the folder name comes from the path |

## Settings
All settings use the `historyKeeper.` prefix.

| Setting | Values | Default | What it does |
|---------|--------|---------|--------------|
| `historyKeeper.enabled` | `never`, `always`, `workspace` | `always` | Which saved files get history. `always`: every file you save on disk, inside or outside the workspace folders. `workspace`: only files inside a workspace folder. `never`: none |
| `historyKeeper.storage.mode` | `project`, `folder` | `project` | Where versions of project files live: `.history` in each project, or one folder for all projects. See Storage |
| `historyKeeper.storage.folder` | Absolute path, `~` allowed | `""` | The folder of `folder` mode, and of `_external` in both modes. Empty uses a folder in VS Code's storage for this extension. Machine-scoped |
| `historyKeeper.storage.archive` | `monthly`, `off` | `monthly` | How new versions are stored. `monthly`: one zip per storage folder and month, `history-YYYY-MM.zip`. `off`: plain files. History in zips and in plain files is always read, so `off` still shows the versions that are already in zips. Switching to `off` asks whether to unpack them. History: Unpack Archives unpacks them, and while the setting is `monthly` it also sets `off`. See Monthly archives |
| `historyKeeper.exclude` | Array of globs | `[]` | Files to keep out of the history, added to the built-in list, which always applies (see Built-in excludes). A pattern that starts with `!`, like `!**/build/**`, takes files back from the built-in list and from your own patterns. A file in a workspace folder is matched by its path inside that folder, a file outside the workspace by its full path, and a pattern that starts with `/`, `~` or a drive letter always by the full path. Excluded files get no history from saves or changes on disk. Save Checkpoint still keeps a version on purpose, and Restore asks whether to keep a copy. Dot files and dot folders have their own rule, `historyKeeper.excludeDotFiles` |
| `historyKeeper.excludeDotFiles` | `true`, `false` | `true` | Keep a file out of the history when a folder or file name in its path starts with a dot. A file in a workspace folder is checked by its path inside that folder, a file outside the workspace by its full path. `historyKeeper.includeDotFiles` lists the exceptions, and `historyKeeper.exclude` is checked first. See Dot files |
| `historyKeeper.includeDotFiles` | Array of globs | see below | Dot files and dot folders that still get history while `historyKeeper.excludeDotFiles` is on. They are matched like `historyKeeper.exclude`. A file that `historyKeeper.exclude` matches stays out. See Dot files |
| `historyKeeper.daysLimit` | Whole number, 0 or more | `30` | Delete versions older than this many days. `0` turns off deletion by age. Two separate limits still delete versions: `maxVersionsPerFile` the oldest beyond a file's count, and `storage.maxSizeMB` versions over a project's size. With all three at `0`, no version is deleted automatically |
| `historyKeeper.maxVersionsPerFile` | Whole number, 0 or more | `100` | Most versions kept for one file, oldest deleted first. `0` means no limit. `daysLimit` and `storage.maxSizeMB` are separate limits that can still delete versions |
| `historyKeeper.storage.maxSizeMB` | Number, 0 or more | `100` | Most megabytes of history kept for one project: all its zips and plain versions together. Over it, the next save or Purge Old Versions removes versions, in the order of `historyKeeper.storage.trimOrder`, down to a little under the limit. The version just saved stays. `0` means no limit. See Storage limit |
| `historyKeeper.storage.trimOrder` | `oldestVersions`, `newestVersions`, `oldestFiles` | `oldestVersions` | Which versions to remove first when a project's history is over `historyKeeper.storage.maxSizeMB`. See Storage limit |
| `historyKeeper.maxFileSizeMB` | Number, 0 or more | `5` | Files bigger than this many megabytes get no history. The size is checked before the file is read. `0` means no limit |
| `historyKeeper.mergeWindow` | Seconds, 0 or more | `5` | While a file keeps changing, at most one version per window is kept, plus the first: the state at the end of each window. Applies to saves and to changes on disk. Checkpoints, originals, safety versions, versions with a note and agent versions are always kept. `0` keeps every change. See below |
| `historyKeeper.skipUnchanged` | `true`, `false` | `true` | Skip a save when the file is the same as its newest version |
| `historyKeeper.saveOriginal` | `true`, `false` | `true` | Before the first save of a file without history, keep the version that is on disk |
| `historyKeeper.trackRenames` | `true`, `false` | `true` | Move a file's history when you rename or move the file or its folder in VS Code |
| `historyKeeper.captureExternalChanges` | `off`, `tracked`, `all` | `tracked` | Keep versions of changes made outside VS Code. See Changes made outside VS Code |
| `historyKeeper.watchOutsideFiles` | `true`, `false` | `true` | Watch files outside the workspace folders that are open or got a version in this window, and keep their changes made outside VS Code. Follows `captureExternalChanges`, `exclude` and `excludeDotFiles`. See Changes made outside VS Code |
| `historyKeeper.suggestIgnore` | `true`, `false` | `true` | Offer to keep `.history` out of git and search the first time a project gets one |
| `historyKeeper.dateLocale` | Locale tag, like `en-GB` | `""` | Locale for dates. Empty uses VS Code's display language |
| `historyKeeper.tree.location` | `historyKeeper`, `explorer` | `historyKeeper` | Where the History view shows: in its own container in the activity bar, or as a section of the Explorer |
| `historyKeeper.tree.pageSize` | Whole number, 1 or more | `10` | Versions shown per file before a Show more row |
| `historyKeeper.metrics.enabled` | `true`, `false` | `false` | Measure what History Keeper does and show it on the metrics page, History: Show Metrics. While off, nothing is measured. Turning it off closes the page and drops the numbers. See Metrics |

`historyKeeper.mergeWindow` works per file:

- The first change is kept at once and opens a window of `mergeWindow` seconds. The window is counted from the whole second of that version's name.
- A change inside the window isn't written. The last one is kept when the window ends, under the time it was made, and it opens the next window. When nothing changed meanwhile, the file goes back to idle.
- While a file keeps changing, that is at most one version per window, plus the first. 10 changes in 5 seconds usually give 2 versions.
- It applies to saves and to changes on disk. A change on disk that equals the newest version is never kept, whatever `skipUnchanged` says.
- Checkpoints, originals, the safety version before a restore, versions with a note and agent versions are always written at once. A version held at that moment is written first.
- Closing or reloading the window writes the held versions, within the 4 second wait. The History view shows a held version once it is written.
- A value you set before keeps its number with the new meaning. A save within the window no longer replaces the newest version.

The default of `historyKeeper.includeDotFiles`:

```json
[
  "**/.github/**",
  "**/.gitignore",
  "**/.gitattributes",
  "**/.editorconfig",
  "**/.env.example",
  "**/.prettierrc*",
  "**/.eslintrc*"
]
```

Changing `storage.mode` or `storage.folder` asks about moving history, see Moving history.

### Built-in excludes
History Keeper keeps the files below out of the history, whatever `historyKeeper.exclude` says. The patterns start with `**/`, so they match in any folder, and matching includes dot files. The dot folders are listed by name, so they stay out when `historyKeeper.excludeDotFiles` is off.

| Group | Patterns |
|-------|----------|
| Common | `**/.history/**`, `**/.vscode/**`, `**/Code/User/**`, `**/.git/**`, `**/.idea/**`, `**/.playwright-mcp/**`, `**/.cache/**`, `**/*.log`, `**/.DS_Store`, `**/build/**`, `**/bin/**` |
| Python | `**/__pycache__/**`, `**/*.pyc`, `**/*.pyo`, `**/.venv/**`, `**/venv/**`, `**/.pytest_cache/**`, `**/.mypy_cache/**`, `**/.ruff_cache/**`, `**/.tox/**`, `**/.nox/**`, `**/*.egg-info/**`, `**/.ipynb_checkpoints/**`, `**/htmlcov/**` |
| TS/JS | `**/node_modules/**`, `**/out/**`, `**/dist/**`, `**/coverage/**`, `**/typings/**`, `**/.next/**`, `**/.nuxt/**`, `**/.svelte-kit/**`, `**/.turbo/**`, `**/.parcel-cache/**`, `**/.vscode-test/**`, `**/*.tsbuildinfo`, `**/*.js.map` |
| C/C++ | `**/*.o`, `**/*.obj`, `**/*.a`, `**/*.lib`, `**/*.so`, `**/*.dylib`, `**/*.dll`, `**/*.exe`, `**/*.pdb`, `**/*.gch`, `**/*.pch`, `**/CMakeFiles/**`, `**/cmake-build-*/**`, `**/CMakeCache.txt` |
| Go | `**/vendor/**`, `**/*.test` |
| Rust | `**/target/**`, `**/*.rlib`, `**/*.rmeta` |
| JVM | `**/.gradle/**`, `**/*.class` |

The patterns you set in `historyKeeper.exclude` are added on top of this list. A list you set never replaces it, so an empty `historyKeeper.exclude` still keeps these files out. The storage folders never get history, whatever the lists say. In earlier versions, a `historyKeeper.exclude` that you set replaced the default list. It no longer does, so a list you set before now keeps these files out as well. Add a `!` entry for any you want back.

An entry that starts with `!` takes files back. A file that a `!` pattern matches is not kept out by `historyKeeper.exclude`, whether a built-in pattern or one of yours matched it. A `!` pattern is matched like any other pattern of the setting. An entry that is only `!`, or that starts with `!!`, matches nothing. To get history of `build/` folders back, and to keep a data folder out as well:

```json
{
  "historyKeeper.exclude": ["**/data/**", "!**/build/**"]
}
```

A `!` entry does not lift the dot rule. A file in a dot folder stays out until `historyKeeper.includeDotFiles` lists it, whatever a `!` entry says. See Dot files.

Excluding a file stops its automatic history: saves and changes on disk make no new versions of it. It doesn't remove what is already kept. Older versions of the file, checkpoints saved for it, and the versions of a file that a `!` entry took back can still hold history of it, and the History view lists them.

### Storage limit
`historyKeeper.storage.maxSizeMB` caps the history of one project, 100 MB by default. It counts every zip and every plain version of the project, with their sidecars, together. A zip counts by its live bytes: versions that retention or a trim marked dead stay in the file until it is compacted, and are not counted. Locks, temp files and `project.json` don't count either. Files outside every workspace folder are a project of their own, `_external`. A project that a storage move left in two places is not trimmed until the move ends (see below). `0` means no limit.

The limit is checked after a save, once retention (`daysLimit` and `maxVersionsPerFile`) has done its work, and in Purge Old Versions, for every open project and for `_external`. The check after a save runs in the background: the save writes its version and returns. A save never waits for the size check. While a trim runs, a save waits at most for the batch in progress; compacting a very large zip is one batch. A save doesn't list the whole history each time. This window keeps a size for each storage root and adds what each save leaves, the version it wrote less what retention removed. It lists the project in full when it has no size for the root yet, when the size is 5 minutes old, or when the size says the project is over the limit. Only a project that turns out to be over the limit gets a trim, which waits in line like any other write. A project has one check at a time, and a save while one is pending joins it. Changing the setting trims nothing at once: the next save or Purge Old Versions applies a lower limit. Checks stop when VS Code closes the window and when the storage mode or folder changes.

When a project is over the limit, a trim removes versions until the project is a little under the limit, about 95% of it, so the next saves don't trim again at once. `historyKeeper.storage.trimOrder` says which versions go first:

- `oldestVersions` (default): the oldest versions of the project, by the time in the version name, whichever file they belong to.
- `newestVersions`: the newest versions of the project, so the early history stays. Each file keeps its newest version.
- `oldestFiles`: the whole history of the file whose first version is the oldest, by the time it was saved and not by when the file was created. Then the next file. A file isn't cut in half, except for the version just written and any version saved in the last 60 seconds, which stay.

For example, `a.ts` has versions from 1, 12 and 20 March, `b.ts` has versions from 5 and 10 March, and the project is over the limit. The trim takes them in this order, and stops when it has freed enough:

| Order | Removed, first to last |
|-------|------------------------|
| `oldestVersions` | `a.ts` 1 Mar, `b.ts` 5 Mar, `b.ts` 10 Mar, `a.ts` 12 Mar, `a.ts` 20 Mar |
| `newestVersions` | `a.ts` 12 Mar, `b.ts` 5 Mar, `a.ts` 1 Mar. `a.ts` 20 Mar and `b.ts` 10 Mar stay |
| `oldestFiles` | `a.ts` 1, 12 and 20 Mar, then `b.ts` 5 and 10 Mar |

A trim after a save never removes the version just written, in any order, and neither a version that a save wrote while the check was pending. Purge Old Versions doesn't know which version a save wrote, so it has no such protection. One more rule holds for every size trim: no size trim, Purge Old Versions included, removes a version saved within the last 60 seconds, whoever saved it. One window at a time trims a storage folder, under a size lock in it (see Monthly archives), so two windows don't trim the same history together. The trim removes versions the way retention does, and when the dead bytes of a zip it touched keep the project over the limit on disk, it compacts that zip at once. A zip with nothing left is deleted.

While a storage move that stopped part way leaves a project in two places, the project gets no size trim, because both places hold the same zips. It starts again when the move finishes or is dropped.

When only versions that the trim may not remove are left, and the project is still over the limit, the trim stops and warns. The warning shows once for each project in a window, and the Output channel logs it each time. A zip that has no room for a rewrite, a full archive, is skipped: the trim takes versions from the other zips and the plain versions in the same pass, and the Output channel names the full zip. The window remembers a full zip until its size or time changes, so later trims leave it out without trying it again. The project counts as stuck only when it is still over the limit after that. A trim that ends over the limit for another reason waits too: because nothing else can go, because the workspace isn't trusted, or because it failed. A save doesn't check that project again for 5 minutes. Changing the limit or the order ends that wait at once: the next save checks again. When another window holds a zip's lock or the size lock, or the only versions left to take were saved in the last 60 seconds, and the trim removed nothing for that reason, a save tries again after about 30 seconds. Purge Old Versions tries at once, and when another window holds the size lock, it leaves the size limit alone and says so in the Output channel. Raise the limit, or turn it off with `0`.

The first time the limit removes versions of a project in a window, a message tells how many versions and megabytes went, like "Removed 12 versions (3.4 MB) from the history of alpha to keep it under 100 MB.", with an Open Settings button that opens `historyKeeper.storage.maxSizeMB`. It shows once for each project in a window. Every trim is in the Output channel.

When you update from an earlier version, existing history that is over the limit is trimmed at the next save in that project, or at the next Purge Old Versions. A project that grew past 100 MB loses its oldest versions then, and a file with more than 100 versions loses its oldest ones at its next save, because `historyKeeper.maxVersionsPerFile` now defaults to 100. To keep more, raise the limits, or set them to `0`.

To keep up to 200 MB for a project, and to drop whole files, the oldest first:

```json
{
  "historyKeeper.storage.maxSizeMB": 200,
  "historyKeeper.storage.trimOrder": "oldestFiles"
}
```

### Dot files
With `historyKeeper.excludeDotFiles` on, the default, a file gets no history when a folder name or the file name in its path starts with a dot. `.env`, `.secrets/key.txt` and `src/.local/notes.md` stay out.

- A file in a workspace folder is checked by its path inside that folder. A project under `~/.dotfiles/app` still gets history, because the dot in `.dotfiles` is not part of the path inside the project.
- A file outside every workspace folder is checked by its full path. `~/.zshrc` and `~/.config/app/app.toml` get no history.
- `historyKeeper.includeDotFiles` lists the exceptions: dot files and dot folders that still get history. The default is the common config files in the list above. The patterns are matched like `historyKeeper.exclude`: a file in a workspace folder by its path inside that folder, an outside file by its full path, and a pattern that starts with `/`, `~` or a drive letter always by the full path.
- `historyKeeper.exclude` and the built-in list are checked first and win. An exception only lifts the dot rule, so a file that `exclude` or the built-in list matches stays out. `.vscode/settings.json` stays out by default for that reason. A `!` entry takes a file back from the lists, but it doesn't lift the dot rule.
- An exception covers every file under it, dot files too. `.github/.env` gets history under the default `**/.github/**` exception.
- `.env` is not in the exceptions, so it stays out. `.env.example` is, so it gets history.
- The rule applies wherever `exclude` does: saves, changes on disk, files outside the workspace, and the question Restore asks. Save Checkpoint still keeps a version on purpose. Versions that exist already stay.
- To turn the rule off, set `historyKeeper.excludeDotFiles` to `false`. Dot files then follow the same rules as any other file: `historyKeeper.enabled` and `historyKeeper.exclude` still apply, a file in a storage folder still gets no history, and changes made outside VS Code still follow `historyKeeper.captureExternalChanges`.

| File | History | Why |
|------|---------|-----|
| `src/app.ts` | Yes | No name in the path starts with a dot |
| `.github/workflows/ci.yml` | Yes | An exception lists `**/.github/**` |
| `.github/.env` | Yes | The exception `**/.github/**` covers every file under `.github`, dot files too |
| `.env` | No | A dot file that no exception lists |
| `.env` with `historyKeeper.excludeDotFiles` set to `false` | Yes | With the rule off, a dot file follows the same rules as any other file |
| `.vscode/settings.json` | No | The built-in list matches `**/.vscode/**` |
| `.env.example` with `**/.env.example` added to `historyKeeper.exclude` | No | `exclude` is checked first and wins over an exception |
| `src/main.ts` in the project `~/.dotfiles/app` | Yes | Only the path inside the project counts |
| `~/.zshrc`, outside every workspace folder | No | The full path has a dot name |

## Commands
These 13 appear in the command palette, under the category History. Three of them show only while a version is open in an editor, either as a read-only history document or as a plain file named like a version, such as a file opened from a `.history` folder. Show Metrics shows only while `historyKeeper.metrics.enabled` is on.

| Command | Title | What it does |
|---------|-------|--------------|
| `historyKeeper.showAll` | History: Show All Versions... | Quick pick of every version in the open projects, newest first. Picking one opens it |
| `historyKeeper.showCurrent` | History: Show Current Version | Opens the real file of the version in the active editor. Palette: only while a version is open |
| `historyKeeper.compareToCurrent` | History: Compare with Current Version | Diff of the version in the active editor and the file as it is now. Palette: only while a version is open |
| `historyKeeper.compareToActive` | History: Compare Active File with Version... | Lists the versions of the active file and compares the one you pick with the file |
| `historyKeeper.compareToPrevious` | History: Compare with Previous Version | Diff of the version in the active editor and the version before it. Palette: only while a version is open |
| `historyKeeper.compareSelected` | History: Compare Selected Versions | Compares the two versions selected in the History view |
| `historyKeeper.restore` | History: Restore Version... | Asks which version of the active file to bring back, then restores it. From a version row it restores that version |
| `historyKeeper.restoreDeleted` | History: Restore Deleted File... | Lists the files that have history but no source, and writes the one you pick back from a version |
| `historyKeeper.purge` | History: Purge Old Versions | Applies `daysLimit`, `maxVersionsPerFile` and `historyKeeper.storage.maxSizeMB` together, in the open projects, in the old places of a storage move that isn't finished, and in `_external`. It deletes the versions the age and count limits drop, then trims each of them to the size limit. A version saved in the last 60 seconds stays, see Storage limit. It says "Purged 12 versions." or "No versions to purge." |
| `historyKeeper.relocateProject` | History: Relocate Project... | Moves the history of a project whose folder moved to the open project. See Moving history |
| `historyKeeper.unpackArchives` | History: Unpack Archives | Writes the versions in monthly archives back as plain version files and sidecars, for going back to plain storage or to an older version. It asks first and shows a progress notification. While `historyKeeper.storage.archive` is `monthly`, the next start would pack them again, so it offers Unpack and Turn Off, which also sets the setting to `off`. It covers the open projects, the old places of a storage move that isn't finished, and `_external`. A project that isn't open keeps its archives: open it in VS Code and run the command there before you go back to 0.1.x. A version whose file name is taken by a different file stays in its archive, a clash that a `Left ...` line in the Output channel names. Move or delete that file, then run the command again |
| `historyKeeper.saveCheckpoint` | History: Save Checkpoint... | Keeps the active file's current content as a checkpoint, with an optional note |
| `historyKeeper.showMetrics` | History: Show Metrics | Opens the metrics page. Also a dashboard button in the History view's title bar. Palette and button: only while `historyKeeper.metrics.enabled` is on. With the setting off, the command only says so. See Metrics |

The other 12 are for the History view. They are hidden from the palette, and they show in the Keyboard Shortcuts editor.

| Command | Title | Where | What it does |
|---------|-------|-------|--------------|
| `historyKeeper.open` | Open | Version row menu | Opens the version as a read-only document |
| `historyKeeper.openToSide` | Open to the Side | Version row menu | The same, beside the current editor |
| `historyKeeper.selectForCompare` | Select for Compare | Version row menu | Picks a version to compare with another one |
| `historyKeeper.compareWithSelected` | Compare with Selected | Version row menu, after Select for Compare | Compares the picked version with this row |
| `historyKeeper.deleteVersion` | Delete | Version row menu | Deletes the selected versions without asking |
| `historyKeeper.deleteFileHistory` | Delete File History | File row menu, title bar of the Current File filter | Deletes every version of the file, after asking |
| `historyKeeper.filterCurrentFile` | Current File | Filter button in the title bar | Lists the active file's versions |
| `historyKeeper.filterAll` | All Files | Filter button in the title bar | Lists every file with history in the open projects |
| `historyKeeper.filterSpecificFile` | Specific File... | Filter button in the title bar | Asks for a name or a glob pattern, and lists the files that match |
| `historyKeeper.filterDeletedFiles` | Deleted Files | Filter button in the title bar | Lists the files that are gone from disk |
| `historyKeeper.showMore` | Show More | The Show more row | Shows the next page of older versions |
| `historyKeeper.refresh` | Refresh | Title bar | Reads the history again |

The version row menu also has Restore Version..., Compare with Current Version, Compare with Previous Version, and Compare Selected Versions when several rows are selected. The row commands are made for the view's menus and buttons.

## Keybindings
History Keeper binds no keys. Add one in Keyboard Shortcuts, or in `keybindings.json`:

```json
{ "key": "ctrl+alt+h", "command": "historyKeeper.showAll", "when": "editorTextFocus" }
```

## Output channel
History Keeper writes to the History Keeper channel in the Output panel, a log channel that shows each line with its level. It logs what went wrong, and a few notes. Lines at debug level, which the channel shows when its level is set to Debug, are not in the table. A command that fails also shows "Couldn't <action>: <reason>" in a message.

| Level | Text | What to do |
|-------|------|------------|
| Warning | `storage.folder "<setting>" is not an absolute path (a leading ~ is expanded); using the extension's own storage folder.` | Set `historyKeeper.storage.folder` to an absolute path or to `~/...`. Until then the global storage folder is used. Once per value |
| Warning | `Ignored the sidecar <path>: not valid JSON: <error>` | Fix the sidecar, or delete it. The version counts as a plain save |
| Warning | `Ignored the sidecar <path>: not a JSON object` | The same |
| Warning | `Ignored the sidecar <path>: unknown kind: <kind>` | Use one of the kinds in File layout. The version counts as a plain save |
| Warning | `Could not read the sidecar <path>: <error>` | Check the file's permissions |
| Warning | `Stopped reading <folder>: folders are nested more than 64 levels deep.` | Versions deeper than that aren't listed. Check for a folder loop |
| Warning | `Skipped <n> version(s) that are not versions of their file in a storage folder.` | A delete named versions that sit outside every storage root, or whose name isn't a version name of the file they say. They were left alone |
| Warning | `Refused to <action> <path>: it resolves to <real path>, outside the storage root <root>.` | A link inside a storage root leads out of it, so History Keeper did not read, write, list, move or delete there. The action is one of read, write, list, move or delete. Remove the link, or move the files it points to into the root. Once per path, and the link is checked again at the next operation |
| Warning | `Refused to <action> <path>: it can't be resolved, so it isn't known where it leads.` | A path inside a storage root, or the root itself, exists but can't be resolved: a link to nothing, a link loop, or a lookup that is denied. History Keeper did not read, write, list, move or delete there. The action is one of read, write, list, move or delete. Fix or remove the link, or the permission. Once per path |
| Warning | `Refused to <action> <path>: it is not directly in a storage root.` | An archive path was not a direct child of one of the storage roots, so History Keeper did not read, write, list, move or delete there. The action is one of read, write, list, move or delete. Nothing needs doing unless it keeps coming back. Then check `historyKeeper.storage.folder`. Once per path |
| Warning | `Couldn't read <archive>: <reason>` | The zip can't be read, for example because of its permissions or a disk error. Its versions are not listed for now. Check the file's permissions. Once per archive |
| Warning | `Didn't list the versions in <archive>: it is damaged and couldn't be rebuilt.` | The zip is damaged beyond repair, so its versions are not listed. Keep the file for a recovery tool, or delete it. Once per archive |
| Warning | `Didn't list the versions in <archive>: it is damaged, and History Keeper doesn't repair files in a workspace you haven't trusted.` | The same, in a workspace you haven't trusted. Trust the workspace and History Keeper rebuilds the zip the next time it lists it. Once per archive |
| Warning | `<archive> is a folder of history, so <month> stays in plain files.` | A folder of history has the name of that month's zip, so new versions of the month are kept as plain files. Rename that folder if you want the zip. Once per archive |
| Warning | `Didn't delete <n> archived version(s) in <archive>: History Keeper doesn't change archives in a workspace you haven't trusted.` | A delete named versions that are in a zip, in a workspace you haven't trusted. The versions stay. Trust the workspace and delete them again |
| Warning | `Kept a plain version of <file>: couldn't write to <archive> (<kind>).` | The version is saved as a plain file instead, and still shows in the History view. The kind says why the zip wasn't written, for example `broken` or `lockTimeout`. Check that the storage folder can be written to. Once per archive and kind |
| Warning | `Didn't move the history of <path>: History Keeper doesn't change archives in a workspace you haven't trusted. Every version stays where it was.` | A rename or move of a file or folder whose history is in zips, in a workspace you haven't trusted. The history stays under the old name, so the renamed file starts a new one. Nothing was lost. Trust the workspace, and later renames move the history |
| Warning | `Didn't move the history in <root>: History Keeper doesn't change archives in a workspace you haven't trusted. Every version stays where it was.` | A storage move or Relocate Project would take zips out of, or into, a storage folder that this window may not change, so nothing moved. The command fails with the same text. Trust the workspace and run it again. The history stays readable where it is |
| Warning | `Left <archive> where it is: History Keeper doesn't change archives in a workspace you haven't trusted.` | A move across two storage folders met a zip in one that this window may not change. The zip stays whole. Trust the workspace and move again |
| Warning | `Left <archive> where it is: couldn't read its versions.` | A move could not list the zip it was about to take versions from. It stays. Check the file's permissions, then move again |
| Warning | `Left <archive> where it is: its versions stay <under the old name or here> (<reason>).` | A move could not lock or change the zip, for example because another window holds its lock, or the disk failed. Its versions stay where they were, and the rest of the move goes on. Run the move again once the reason is gone |
| Warning | `Left <old> where it is: <archive> is a folder of history, not an archive.` | A folder has the name of the zip that a month's versions would move into. They stay. Rename that folder, then move again |
| Warning | `Left <old> where it is: <month> has no room left in <root>.` | The month's zips at the new place are full, so the versions stay where they were. Move again, or free room there |
| Warning | `Left <old> where it is: <new> is a folder in the archive, or <new>.meta.json is the label of another version.` | The new name of a version is taken inside a zip by a folder or by another version's label. The version stays under its old name. Sort out the two, then move again |
| Warning | `Left <old> where it is: it can't be read (<reason>).` | A version in a zip could not be read, so it was not moved. It stays in the zip |
| Warning | `Left <old> where it is: it changed while the history moved, so it stays here.` | A window wrote to the zip during the move. The version arrived at the new place and also stays in the old zip. Nothing is lost |
| Warning | `Left <version> where it is: an archive holds another version under its name.` | While moving plain versions into a month's zip, one was found with other content under the same name. The plain file stays and is read as before. Nothing is lost |
| Warning | `Couldn't move <version> into archives: <reason>` | One plain version could not be moved into a zip and stays plain. The next pass tries again |
| Warning | `Kept <file>: it isn't the version that was moved into an archive from <version>.` | A program wrote to the version's file name while it moved into a zip. The zip has the version it read, and the file that arrived is kept under a temp name in the same folder, ending in `.hk-tmp`, with nothing lost. Look at it, then rename it or delete it |
| Warning | `Kept <staged path>: <public path> changed while the archived version it copied was deleted, and it could not be put back.` | A delete took a version out of a zip, and the plain copy of the same bytes and label was set aside under a temp name, ending in `.hk-tmp`, to be deleted with it. The copy had changed, or something else took its name meanwhile, so it could not go back to its name. It stays under the temp name and nothing is lost. Look at it, then rename it or delete it |
| Warning | `Kept <n> plain versions: couldn't write to <archive> (<kind>).` | A batch of plain versions could not go into a zip, so they stay plain files and still show in the History view. The kind says why, for example `broken` or `lockTimeout`. Check that the storage folder can be written to. Once per archive and kind |
| Warning | `Couldn't move plain versions in <root> into archives: <reason>` | The start-up move of plain versions, in the classic format too, into monthly archives failed in that storage folder. Versions that are plain stay plain, and the other folders go on. It tries again at the next start |
| Warning | `Couldn't move plain versions into archives: <reason>` | The same, for the whole run. It tries again when `storage.archive` turns `monthly` or the workspace is trusted, and at the next start |
| Warning | `Couldn't move <folder> into archives: <reason>` | The look at a folder where an agent wrote checkpoints failed, so they stay plain files. A later change in that folder, a Refresh or the next start tries again |
| Warning | `Couldn't look at <folder> for plain versions: <reason>` | The look into a new folder in a storage folder, for agent checkpoints the file watcher didn't report, failed. They stay plain files until a later change in that folder, a Refresh or the next start |
| Warning | `Left the archives in <root> where they are: History Keeper doesn't change archives in a workspace you haven't trusted.` | Unpack Archives met a storage folder that this window may not change. Its zips stay whole. Trust the workspace and run Unpack Archives again |
| Warning | `Couldn't unpack <archive>: <reason>` | Unpack Archives could not lock or change that zip, so it stays whole and the others go on. One reason is `the plain files it wrote could not be flushed to disk, so it stays whole (<error>)`: the unpacked files and their folders are flushed to disk before the zip is changed, and that failed. Run Unpack Archives again once the reason is gone |
| Warning | `Left <archive>/<version> where it is: <first> is the name of an archive file or of a file kept next to one, so a folder of that name can't be made here.` | Unpack Archives found a version whose history folder would be named like an archive, a lock or a temp file of the storage folder. It stays in the zip and is read from there. Nothing needs doing |
| Warning | `Left <archive>/<version> where it is: <sidecar> holds a different label.` | Unpack Archives found a label at the plain name that isn't the version's own. The version stays in the zip. The same line says `is a label of another version` when the plain version has no label to match, `was taken meanwhile` when a file arrived during the unpack, and `holds a different version or label with the same name` when the plain version differs. Sort out the file named, then run Unpack Archives again |
| Warning | `Left <archive>/<version> where it is: "<name>" isn't a name History Keeper writes.` | The zip holds an entry with a name that climbs out of its folder, is absolute, or has odd characters. It stays in the zip. The same line says `is outside the storage root` for a plain path that leads out of the root |
| Warning | `Left <archive>/<version> where it is: it can't be read from the archive (<reason>).` | Unpack Archives could not read that entry from the zip, so it stays there. The reason says why, for example a damaged entry |
| Warning | `Left <archive>/<version> where it is: it couldn't be written as a plain file (<reason>).` | Unpack Archives could not write the plain file, for example because the disk is full or the folder can't be written to. The version stays in the zip, and no label is left behind. Fix the reason, then run Unpack Archives again |
| Warning | `Couldn't compact <archive>: <reason>` | After deletes, History Keeper tried to shrink the zip and couldn't. The versions in it are fine, only its size stays. The warning shows once for a zip, until the zip changes or compacts. The trim tries again after about 30 seconds, then every 5 minutes, and logs the later failures at debug level. Check that the storage folder can be written to |
| Warning | `Couldn't check the size of the history of <project>: <reason>` | The background check of the size limit failed in that project, for example because of a disk error, so no trim ran. `<project>` is the project's name, or `_external`. A save tries again after 5 minutes. Check that the storage folder can be read |
| Warning | `Couldn't trim the history of <project>: <reason>` | The size limit couldn't be applied to that project, for example because of a disk error. The save or Purge Old Versions that asked for it went through, and the trim removed nothing more. A save tries again after 5 minutes, and Purge Old Versions at once. Check that the storage folder can be written to |
| Warning | `The history of <project> is over <limit>, and only versions the trim keeps are left.` | A trim removed what it may and the project is still over `historyKeeper.storage.maxSizeMB`, because only the version just written, and under `newestVersions` the newest version of each file, are left, or because the versions left are in a full archive that the trim skips (an Info line names it). `<limit>` is the setting, like `100 MB`. Raise the limit, or turn it off with `0`. One message shows for each project in a window, and this line is logged for each such trim |
| Warning | `Couldn't show the notice about the size limit: <error>` | The message that tells you the limit removed versions couldn't be shown. The trim itself went through. Nothing needs doing |
| Warning | `Couldn't remove old versions from <zip or folder>: <reason>` | A save found versions in that zip past your limits and couldn't remove them, or Purge Old Versions couldn't remove the old versions of that storage folder, for example because of a disk error or a damaged file. The save went through. Purge goes on with the other folders and still says how many versions it removed. The old versions stay until a later save or purge can remove them. Check that the storage folder can be written to. A zip is named once per reason |
| Warning | `Couldn't record the storage move: <error>. A reload before it finishes would lose track of it.` | The move is over, but the note that tells a reload it was moving could not be cleared. The next window may ask "Finish moving the history?" once more. Check that the storage folder can be written to. A note that can't be written while a move runs is not this warning: it stops the move with "Couldn't change the storage" below |
| Warning | `<path> is a folder of your project's history, so the storage folder has no project.json. Relocate Project can't find this history after the project moves.` | A source folder named `project.json` took the place of the file that names the project in a storage root. Once per root. Rename that folder, or accept that Relocate Project can't find this project |
| Warning | `Did not move <old project.json>: it only names the project, and <new project.json> is a folder of history.` | A move kept a `project.json` file out of a root where a folder of that name holds history. Nothing was lost |
| Warning | `Left the history of <project root> in <storage root>: the project folder is gone, so it has no .history to move to.` | A switch to `project` mode found history of a project whose folder no longer exists. It stays in its storage folder. To reach it with Relocate Project, switch back to `folder` mode |
| Warning | `Left <old> where it is: <new> reaches it through a link, so the history already sits there.` | A move found that both places are one folder through a link. Nothing was moved or deleted |
| Warning | `Left <old> where it is: <new> is a <folder, file or link to a folder>, not a <folder, file or link to a folder>.` | A move met a different kind of entry at the new place. Rename or remove the one in the way, then move again |
| Warning | `Left <old> where it is: <new> is a <file or link to a folder>, not a folder.` | The same, for a folder reached through a link |
| Warning | `Left <old> where it is: <new> is a <folder or link>, not a file.` | A version's new name is taken by a folder or a link. The version stayed |
| Warning | `Left <old> where it is: <new>.meta.json is a <folder or link>, not a file.` | The same, at the sidecar's name |
| Warning | `Left <old> where it is: <new> is a different file with the same name.` | The new place has a different file under that name. The old one stayed. Sort out the two, then move again |
| Warning | `Left <old> where it is: <new> holds a different version or label with the same name.` | The new place, a plain folder or a zip, has a version with other content, or with another sidecar. The old pair stayed. For a version in a zip the old path is `<archive>/<name>` |
| Warning | `Left <old> where it is: <new> holds the same bytes, but it couldn't be flushed to disk (<reason>).` | The new place already has the same file, maybe from a try that was interrupted, and it could not be flushed to disk, so the old one stayed. Move again once the disk works |
| Warning | `Left <old> where it is: <new> was taken meanwhile.` | Something else wrote to that name during the move. The old entry stayed. Move again |
| Warning | `Left <old> where it is: its label is larger than 64 KiB.` | A move found a plain version whose sidecar is over 64 KiB. Such a sidecar is ignored, and the move doesn't read or copy it, so the pair stayed. Shrink or delete the sidecar, then move again |
| Warning | `Left <old> where it is: <new> is a <folder, file or link> already.` | A link met a link at the new place. The old one stayed |
| Warning | `Kept the entry that was at <label> as <temp name>: it is not, or could not be read as, the move's own label copy.` | A move was taking back its label copy, and what it took from that name was not its own, or could not be read. The entry stays under the temp name in the same folder, ending in `.hk-tmp`, and nothing is put back at the label name. If it is a label you want and no label is at that name, rename it over the label name. Otherwise delete it |
| Warning | `Left <label> where it is: the move could not take back its label copy from there.` | The move's own label copy stayed at the new name and may label a version that isn't this one. Check that version's label |
| Warning | `Left <version> where it is: it is a folder, not a file.` | A delete or a purge found a folder where a version or a sidecar should be. It was not deleted |
| Warning | `Left the versions of <old file> where they are: <new file> reaches the same history through a link.` | A rename found that both files share one history folder through a link |
| Warning | `Rebuilt the damaged archive <archive>: kept <n> entries<, lost <names>>. The damaged file is kept as <copy>.` | A month's archive was cut off, for example by a crash or a power loss while a version was being written. History Keeper rebuilt it from the entries it could still read. The ones it names after "lost" could not be read back. The copy of the damaged file sits next to the archive. Once it's 7 days old, History Keeper deletes it the next time it writes to that month's archive, so a past month's copy can stay longer. It can hold versions you deleted, so delete it yourself if that matters |
| Warning | `The lock <lock file> was taken by another process while a lock moved aside was put back. Left that lock alone.` | Two windows cleared the same stale archive lock at the same moment. Each window checks the archive again before it writes, so nothing needs doing. If it keeps coming, check that the storage folder is on a local disk |
| Warning | `Could not release the lock <lock file>: <error>. It can be deleted once no VS Code window uses this history.` | An archive's lock file could not be removed. Other windows treat it as stale after 15 seconds and go on. You can delete the lock file by hand once no VS Code window has that history open. When the error says a lock could not be put back, another window's lock was moved aside: that window writes its version again, and the moved file is cleaned up later. Check that the storage folder can be written to |
| Warning | `Skipped a burst of changes on disk in <folder>: more than 20 files changed within 3 s.` | Nothing, unless you wanted those changes. A branch switch, a build or an install in that workspace folder causes it. The other folders keep their changes. Files outside the workspace folders count together, named `files outside the workspace folders` |
| Warning | `Closed with history still being written. The last versions may be missing.` | A window closed or reloaded while versions were still being written, and the 4 seconds it waits ran out. The newest saves before closing may have no version. The files themselves are saved |
| Warning | `Couldn't count the history storage: <reason>` | The count of the Storage group on the metrics page failed, and the page says so. Click Refresh on the page to count again. The other groups are not affected |
| Warning | `Couldn't refresh history documents: <error>` | Close and open the version. Refresh the view |
| Warning | `Couldn't check the version picked for compare: <error>` | Pick the version again |
| Warning | `Couldn't set the compare context: <error>` | Only the Compare with Selected menu entry is affected |
| Warning | `Could not keep the History view filter: <error>` | The filter is back to Current File after a reload |
| Info | `<file> is bigger than the size limit, so no version was kept.` | Raise `historyKeeper.maxFileSizeMB`, or ignore it. The file was not read |
| Info | `Kept no version for an earlier save of <file>: a later save changed the file before its bytes were read.` | Two saves came close together, and the file had already changed when the first one was read. Its bytes would have gone under the earlier time, so the later save's version stands for both. Nothing needs doing |
| Info | `Kept no version for a save of <file>: the file changed again before its bytes were read.` | Another program wrote the file right after the save, while it was being read. Its bytes would have gone under the save's time, so no version was kept. Nothing needs doing |
| Info | `Moved <n> plain versions in <root> into archives.` | The start-up move of plain versions, in the classic format too, into monthly archives did its work in that storage folder. Nothing needs doing. The sweep of agent checkpoints says the same at debug level, which the channel shows when its level is set to Debug |
| Info | `Trimmed the history of <project> to <limit>: removed <n> version(s), <mb> MB, <order> first.` | A size trim removed versions. `<order>` is the value of `historyKeeper.storage.trimOrder`. Nothing needs doing |
| Info | `The size trim of the history of <project> removed nothing: the archives holding its versions are busy (locked by another window). It tries again in a little while.` | Another window holds the lock of the zips the trim needed, so it took nothing. A save tries again after about 30 seconds, and Purge Old Versions at once. Logged once for a project until a trim goes through or the project is back under the limit. Nothing needs doing |
| Info | `The size trim of the history of <project> removed nothing: another window is trimming the same history (it holds the size lock). It tries again in a little while.` | One window at a time trims a storage folder, and another window holds the size lock, `history-0000-01.zip.hk-lock`. A save tries again after about 30 seconds. Logged once for a project until a trim goes through or the project is back under the limit. Nothing needs doing |
| Info | `The size trim of the history of <project> removed nothing: the versions it could take were saved in the last minute. It tries again in a little while.` | No size trim takes a version saved in the last 60 seconds, and only such versions were left to take. A save tries again after about 30 seconds. Nothing needs doing |
| Info | `Purge left the size limit of the history of <project> alone: another window is trimming it. Run Purge again in a little while.` | Purge Old Versions waited for the size lock and another window still held it. The age and count limits were applied, but not the size limit. Run Purge Old Versions again later |
| Info | `The size trim of the history of <project> stopped: another window took over its size lock.` | The window lost the size lock part way, for example because it was taken as stale. The trim tried to take the lock back once and couldn't, so it stopped. What it had removed stays removed. A later save or Purge Old Versions trims the rest |
| Info | `The history of <project> is <n> bytes over its limit after the size trim.` | The trim ended above the limit, for example because versions were saved while it ran. A later save or Purge Old Versions trims again. Nothing needs doing |
| Info | `The size trim of the history of <project> left the full archive <archive> alone and took versions from the rest.` | That zip has no room for a rewrite, so the trim skipped it and took versions from the other zips and the plain versions. Logged once for each full zip, until its size or time changes. Nothing needs doing |
| Info | `The size trim of the history of <project> left the full archive <archive> alone, and nothing else could be taken.` | The same, but nothing was left to take outside that zip, so the project may stay over the limit. The warning "The history of ... is over ... and only versions the trim keeps are left" can follow. "Full" means the zip is past its own size or entry capacity, not that the disk is short of space. Raise `historyKeeper.storage.maxSizeMB`, or turn it off with `0` |
| Info | `<n> plain versions in <root> stayed plain.` | The start-up move left some versions as plain files, for example because an archive holds another version under the name, or a program was writing to the file. They are read as before, and the next start tries again |
| Error | `Couldn't keep the original of <file>: <error>` | Check that the storage folder can be written to |
| Error | `Couldn't keep a version of <file>: <error>` | The same |
| Error | `Couldn't read <file> before the save: <error>` | The original of that file wasn't kept. Check the file's permissions |
| Error | `Couldn't read <file> after the save: <error>` | No version of that save was kept. Check the file's permissions, then save again |
| Error | `Couldn't look at the versions of <file>: <error>` | Check that the storage folder can be read |
| Error | `Couldn't look at a change on disk: <error>` | A change made outside VS Code was skipped |
| Error | `Couldn't keep a version of the change on disk in <file>: <error>` | The same. Check that the storage folder can be written to |
| Error | `Couldn't write the held version of <path>: <error>` | The version held for the end of the file's time window was not kept, so the last change of that window has no version. The file itself is fine. Check that the storage folder can be written to |
| Error | `Couldn't end the version window of <path>: <error>` | Ending a file's time window failed, and a held version may be missing. Check that the storage folder can be written to |
| Error | `Couldn't store the list of outside files: <error>` | The list of outside files that this window watches could not be saved. After a reload, a file that is not open may be missing from the watched files until it gets another version |
| Error | `Couldn't update the watched outside files: <error>` | The watched outside files may be out of date. The next tab change or setting change tries again |
| Error | `Couldn't move the history of <old path> to <new path>: <error>` | A rename left the history where it was. Run Relocate Project, or move the files by hand |
| Error | `Couldn't change the storage: <error>` | The mode or folder change failed. Nothing was deleted. The move also stops when its progress can't be written down, before the next storage folder starts to move, so check that the storage folder can be written to. When a move stopped part way, the text ends with how many storage folders moved ("Moved: 2 of 5 roots."), and the next window asks "Finish moving the history?". Check the new folder, then change the setting again |
| Error | `Couldn't look for the history folders of the projects: <error>` | The ignore question may not come |
| Error | `Couldn't check the history folders of the projects: <error>` | The same |
| Error | `The ignore question for <project> failed: <error>` | Add `.history/` to `.gitignore` by hand |
| Error | `Couldn't update .gitignore in <project>: <error>` | The same |
| Error | `Couldn't update <search.exclude or files.watcherExclude> in <project>: <error>` | Add `**/.history/**` to that setting by hand |
| Error | `Couldn't unpack archives: <error>` | The question "Unpack archived history into plain files?", which comes when `historyKeeper.storage.archive` turns `off`, failed to unpack. Run History: Unpack Archives. The versions that were not unpacked stay in their archives and are read as before |
| Error | `Couldn't <action>: <reason>` | A command failed. The action is one of: compare with the current version, compare with the previous version, compare the file with a version, select the version, compare with the selected version, compare the selected versions, show all versions, show the current version, open the version, save a checkpoint, delete the version, delete the file history, purge old versions, relocate the project, unpack archives, restore the version, restore the deleted file |
| Error | `History view refresh failed: <error>` | Run Refresh |

Two notices that follow a move point to this channel. After a storage switch, "<n> entries stayed at the old place because something different was in the way. The Output channel lists them." After Relocate Project, "Moved the history of <old> to <new>. <n> entries stayed in the old folder because something different was in the way. Run Relocate Project again once it's sorted out." In both, look for the warnings that start with "Left" above, fix what they name, then move again.

## For AI agents
[docs/agents-history-keeper.md](docs/agents-history-keeper.md) tells coding agents how to work with the history of a project. An agent can't click or run VS Code commands, so everything goes through the files in the storage folders. The guide has five scenarios:

- Recover lost code: when a function is gone or "it worked yesterday", the agent searches the file's versions for the missing code, diffs a version with the current file and brings back only what is needed.
- See recent changes: before debugging, the agent lists the versions saved today across the project and diffs each with the one before it, to see what changed and when.
- Checkpoint before a risky edit: before a refactor, the agent keeps a copy of each file it will change, with a note that says why. The checkpoint is one Restore away.
- Your edits get history: the agent edits files on disk, and History Keeper keeps a "Changed on disk" version for each file, so you can review and undo the edits per file, without git. Many edits of one file within a time window give its first and its end state, not every step. A checkpoint keeps a step in between. While `historyKeeper.excludeDotFiles` is on, the default, edits to dot files get no history, unless `historyKeeper.includeDotFiles` lists them.
- Bring back a deleted file: the agent finds files whose source is gone but whose history is left, and recreates one from its newest version, only when the file is still absent.

An agent reads versions that are in the monthly zips by extracting the archives it needs into a folder outside the project, then searches and compares there. It writes its checkpoints as plain files, as before, and never changes a zip. History Keeper moves the checkpoints into the zip later. With `historyKeeper.storage.folder` empty, a storage folder the agent finds by itself is for reading only: it writes there after you confirm that it is the one your VS Code uses.

The versions an agent writes have `"source": "agent"` in their sidecar. They show with a purple icon, and the tooltip says "Written by an agent". They are yours to keep or delete like any other version.

An agent can't count on older versions. A project's history stays under `historyKeeper.storage.maxSizeMB` (100 MB by default) and a file keeps at most `historyKeeper.maxVersionsPerFile` versions (100 by default), so the oldest versions, an agent's checkpoints included, can be gone. Files that the built-in exclude list names, like build output and dependencies, get no automatic history: no new versions come from saves. Older versions and checkpoints of such a file can still exist, so the agent looks before it gives up. The guide tells an agent what to do about both.
The guide also gives the rules: where the history lives in each mode, how to compute the folder of a project, the name format, the sidecar, how to read versions out of the zips, how to write a checkpoint so the extension never reads half a file, and what to leave alone.

An agent reads it when your project points to it. Add this to your project's `AGENTS.md` or `CLAUDE.md`:

```md
## File history
When you need an earlier version of a file, a list of recent changes, or a safety
copy before a risky edit, and the project uses the History Keeper extension, follow
https://github.com/VirtualVFix/vscode-history-keeper/blob/main/docs/agents-history-keeper.md
```

Agents that can't fetch web pages need the text itself: copy the guide's Scenarios, Rules and Checklist sections into the same file instead.

## Limits
- History Keeper copies files you save or that change on disk. Binary files edited in custom editors, like images, get no history, because it listens to saves of text files and notebooks.
- VS Code's built-in local history (the Timeline view) is not read, changed or replaced.
- The History view lists the open projects only. It never lists other projects' history or the whole `_external` folder. Open that project to see its history.
- Virtual workspaces are not supported, because the copies need files on disk. Remote windows (SSH, containers, WSL) are not supported either.
- While a storage move is unfinished, including one that stopped part way and is waiting for a retry or a reload, a project's history shows from both places, and new versions go to the old place. `maxVersionsPerFile` can be exceeded until the move completes, because each place is counted on its own.
- A second save in the same second replaces the first version, of any kind. A checkpoint is replaced too when a version is made in the same second.
- A version held for the end of a window never replaces a version of the same second that isn't a plain save: a checkpoint, an original, a safety version, a version with a note or an agent version. The held version is skipped, with a line in the Output channel at debug level.
- When such a version reaches an older zip of the month only while a held version is being written to the latest one, both stay, as two rows of the same second.
- When the label of a version already there can't be read at that moment, the held version is skipped too: what the label says isn't known, so that version stays.
- Versions are named by the second, so with `mergeWindow` above 0 a window whose changes all fall in its first second gives one version: the version kept at the end of the window replaces the first, when that is a plain save. For the same reason, a checkpoint or a safety version made in the same second as a held version written just before it replaces that held version.
- A crash or a kill of VS Code can lose up to one window of the latest state, because a held version is only in memory until the window ends. The file itself still has that state. Closing or reloading the window writes the held versions.
- A window watches only its own outside files. Files outside the workspace folders are watched when they are open in a tab or got a version in this window, so a change made outside VS Code to one that you never opened or saved there gets no version.
- On Linux and macOS, a backslash is part of a file name. A file outside the workspace folders whose name has a backslash gets history when you save it in VS Code, but a change made to it outside VS Code gets no version, because VS Code doesn't report it. Windows is not affected, because a name can't hold a backslash there.
- Deleting a file outside the workspace folders, or under `files.watcherExclude`, doesn't mark its history as deleted in the History view until you run Refresh.
- When one workspace folder sits inside another, versions of the inner folder's files that are kept in the outer project's storage don't show in the History view.
- Nested workspace folders count as one group under the outer folder when bursts of changes on disk are counted: a burst in the inner folder skips the waiting changes of the outer one too, and the warning names the outer folder.
- On VS Code versions where the workspace watcher follows `files.watcherExclude` (1.81 is one), versions that a program writes into a project's `.history` show only after the next Refresh once the ignore question has added `**/.history/**` there. Current stable VS Code still reports the change. Folder mode and `_external` are not affected.
- On VS Code 1.81, after VS Code's own file watcher process restarts, files outside the workspace folders are no longer watched until the window reloads. A change made to one of them outside VS Code then gets no version, and what a program writes into a storage folder outside the workspace (folder mode, `_external`) shows only after Refresh. Workspace files keep being watched.
- "Not Now" on the ignore question is the same as "Never for This Project" once `.history` exists, because the question comes only when the folder is first created. Add the lines by hand to change your mind.
- The safety version of a restore, made while the file has unsaved changes, is the editor's text in the file's encoding, with its BOM. A checkpoint made while the file has unsaved changes keeps the editor's text as UTF-8. When the file uses another encoding, that checkpoint is not byte for byte what the editor would write. A file without unsaved changes is copied as it is on disk.
- A change made outside VS Code in the last few seconds before a window closes or reloads gets no version. Closing waits for versions that are already being written, for a checkpoint from Save Checkpoint and for a Restore from the moment you answer until its write is done, the safety version and the restore itself. It doesn't wait for a question still on screen, or for changes that wait to be captured.
- A rename that only changes letter case, like `Src` to `src`, or a storage folder changed from `/H` to `/h`, is handled on case-insensitive disks, the default on macOS and Windows. On Linux, a case-insensitive mount is unguarded and unverified.
- On VS Code builds from before the editor tells extensions a file's encoding (1.81 is one), Restore reads an open file's encoding from its bytes and `files.encoding`. A file reopened with another encoding, or guessed by `files.autoGuessEncoding`, may be refused or need closing first.
- A version restored into an open file takes the file's line ending, as pasted text does, so one Undo can bring the old text back. To get a version's line endings as they are, close the file and run Restore again.
- A file in the storage root with a name that isn't a version name is ignored, and a purge never deletes it.
- History Keeper reads, writes and deletes inside each storage root only. A link inside a root that leads out of it is refused, and so is a path that can't be resolved (a link to nothing, a link loop, a lookup that is denied). The Output channel says so. The link check resolves each folder once per operation, so a link swapped in during one save or move is caught at the next operation.
- A folder named `project.json` in a storage root is left alone and warned about once. That root keeps no identity file, so Relocate Project can't find its project, until the folder is removed.
- The history of a project that was closed during a stopped move stays where it is when you choose Keep Both.
- The note that a storage move is unfinished is kept in VS Code's workspace state. It survives a reload. A crash of VS Code before that state is saved can lose it. The versions not yet moved then stay at the old place, out of view until the storage settings point there again.
- A project that was closed during an unfinished move, and whose folder is gone, is skipped when the move goes to `project` mode, because there is no `.history` to move to. Its leftover history at the other place shows only after Relocate Project.
- When a move finds a label (the `.meta.json` file of a version) at the new place, it decides by the label's bytes alone whether the move wrote it. A label with exactly the same bytes, written by someone else at the same moment, could be taken for the move's own.
- When a move takes back its label copy, a label that another program writes at that name at the same moment can end up under a temp name ending in `.hk-tmp` next to the label name. The Output channel names it. If VS Code stops during that step, the entry stays under the temp name too, and nothing is warned about then.
- On VS Code's disk provider, a rename that must not replace anything first checks the destination, then does a plain rename. If another writer puts a regular file, version or link at that exact name in that short interval, it is overwritten and lost. This applies when a save places a new version, and when history moves (after a rename in VS Code, a storage move or Relocate Project) places a version, its label or another file. A folder that arrives there is still protected: the save or move fails and the folder stays.
- A save gets no version when the file changes again while its bytes are read, since the bytes may not be the saved ones. A write from outside VS Code in the same instant as a save's read can cost that save its version.
- A lock file stops only the programs that use it. Editing a zip with `zip` or an archive manager while VS Code writes to it can lose versions, and no tool reports the loss.
- After a crash, if the disk has no hard links, two windows that break the same stale lock at the same moment could both write once. A size check before each write catches most of it.
- On network drives and synced folders, exclusive file creation, hard links and `fsync` may not hold, so the locks may not either. Keep a storage folder on a local disk.
- A program that reads a zip while History Keeper writes it can see a broken file. That lasts milliseconds for a save, and as long as a migration or a rewrite runs. Read it again.
- A crash or a power loss in the middle of a write loses the version being written (a torn write). History Keeper rebuilds the rest of the zip from the zip itself, and keeps a copy of the damaged file next to it for at least 7 days. The copy can hold versions you deleted, so delete it yourself if that matters.
- Versions that retention (`daysLimit`, `maxVersionsPerFile`) or Purge Old Versions drop stay in the zip as unreadable dead bytes until the zip is compacted. Delete Version and Delete File History remove the bytes at once. A trim for the size limit compacts the zips it touched when their dead bytes keep the project over the limit on disk.
- The size limit works from what this window knows, and the check runs in the background after a save. It measures a project in full when it has no size for it, when the size is 5 minutes old, or when the size says the project is over the limit. What other windows write to the same storage folder shows late, so a project can stay over the limit for a few minutes. Only one window at a time trims a storage folder. A save never waits for the size check. While a trim runs, a save waits at most for the batch in progress; compacting a very large zip is one batch. So a project can pass the limit by a few versions before the trim runs.
- A size trim never removes a version saved in the last 60 seconds. A trim after a save never removes the version just written either, and under `newestVersions` it keeps the newest version of each file. A project can stay over the limit when only those are left, or when the versions left are in a full archive, which the trim skips. A warning says so once for each project in a window, and the Output channel logs it. A trim that ends over the limit, fails, or is blocked by an untrusted workspace is tried again by a save only after 5 minutes, unless you change the limit or the order, which ends the wait at once. A trim held back only by another window's lock, or only by the 60 seconds, is tried again after about 30 seconds.
- A project with a storage move that stopped part way, so it sits in two places, gets no size trim until the move finishes or is dropped.
- Backup and sync tools copy the whole zip of a month again after each change, where they used to copy one small file. Setting `historyKeeper.storage.archive` to `off` avoids that for a storage folder inside a synced folder.
- On Windows, another program that holds a zip open can make a write fail. The save then keeps a plain version, which moves into the zip at the next migration pass.
- History from before the upgrade moves into the zips in the background. Until that is done, a project's history is partly plain files and partly in zips, and the History view shows both.
- A move into the zips that stopped part way can leave copies of plain files under hidden names ending in `.hk-tmp`. A later pass deletes each copy only once it has checked that the zip holds the same bytes. Until then the copy stays, and so does its folder.
- In a workspace you haven't trusted, a storage move or Relocate Project that would take zips out of or into a project's `.history` is refused before anything moves, and a rename of a file whose history is in zips moves none of that history. Trust the workspace first.
- When another window holds the lock of a zip for longer than the wait, a storage move stops at that zip. The history stays listed from both places, and the next start asks again to finish moving it.
- Open windows that still run 0.1.x after the upgrade write plain files, and they don't see zips in their deletes, purges and storage moves until they reload.
- An agent can't delete its checkpoint as a file once History Keeper has moved it into a zip. Delete it in the History view.
- 0.1.x doesn't read zips. Run History: Unpack Archives before you go back to it. The command covers the open projects, the old places of a storage move that isn't finished, and `_external`. A project that isn't open keeps its zips, so open it and run the command there too. Resolve the clash behind each `Left ...` line first.
- On a disk without hard links, Unpack Archives creates each plain file exclusively where it belongs, instead of linking a flushed copy there. When that write or its flush fails, for example on a full disk, it deletes the file it created, if the name still leads to that same file. A file another program put at the name stays, and so does anything at the name when the create failed before it made a file. A crash in the middle of the write, or a cleanup that itself fails, can leave a partial file, which can be the version or its `.meta.json` label. The next Unpack Archives then leaves that one version in its zip and names it in a `Left ...` line, such as `<sidecar> holds a different label` or `holds a different version or label with the same name`. Delete the file the line names, then run Unpack Archives again.
- Unpack Archives names a version that stays in its zip with a `Left ...` line, once per run. If the zip changes during the run and a retry then unpacks that version after all, the earlier line stays in the Output channel.
- In a workspace you haven't trusted, Unpack Archives leaves the zips in a project's own `.history` as they are. It warns that some archives stayed, and the Output channel says why. Trust the workspace and run it again.
