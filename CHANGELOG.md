# Changelog
**Project files**:

> [README.md](README.md): features, settings and limits
> [docs/release-history-keeper.md](docs/release-history-keeper.md): how this file turns into a release

All notable changes to History Keeper are listed here, newest first.

## Links
- [History Keeper repository](https://github.com/VirtualVFix/vscode-history-keeper)

## Unreleased
- Changed the default of `historyKeeper.tree.location` to `historyKeeper`: the History view has its own activity bar icon and fills the side bar. Set it to `explorer` to put it back in the Explorer.
- Fixed the History view's row menus showing on rows of other extensions' views that use the same item type.
- Changed the activity bar icon: it is drawn to fill its space, like other icons.

## 0.1.0
- First release.
- Added a version of each file on every save, for text files and notebooks, named `<name>_<yyyyMMddHHmmss><ext>` in local time. Before the first save of a file without history, the file as it is on disk is kept as the original (`historyKeeper.saveOriginal`).
- Added two storage modes, set with `historyKeeper.storage.mode`. `project` (default) keeps `.history` inside each project. `folder` keeps one `<name>-<hash>` folder per project in `historyKeeper.storage.folder`, with a `project.json` that names the project. An empty folder setting uses the extension's `history` folder in VS Code's global storage, and `~` expands to the home folder.
- Added history for files outside every workspace folder, in both modes, under `_external` in the storage folder. `historyKeeper.enabled: workspace` turns it off. The default of `enabled` is `always`.
- Added the rules for what gets a version: `enabled`, `exclude`, `maxFileSizeMB`, `skipUnchanged` and `mergeWindow`, and the purge rules `daysLimit` and `maxVersionsPerFile`, which run after each save and with Purge Old Versions. `daysLimit: 0` keeps everything.
- Added sidecars, `<version file name>.meta.json`, with a kind (`save`, `original`, `disk`, `beforeRestore`, `checkpoint`), an optional note and an optional `source: "agent"`. They move and are deleted with their version.
- Added the History view, in the Explorer or in its own activity bar container (`historyKeeper.tree.location`). It has four filters (Current File, All Files, Specific File..., Deleted Files), date groups, paging with a Show more row (`historyKeeper.tree.pageSize`), multi-select, an icon per kind, notes, and a purple icon and tooltip line for versions that an agent wrote. It refreshes on save, on editor change and when a program writes into a storage folder.
- Added read-only `historykeeper:` documents, so a version opens with syntax highlighting and can't be edited by accident.
- Added Compare with Current Version, Compare with Previous Version, Compare Selected Versions, Select for Compare with Compare with Selected, Compare Active File with Version... and Show All Versions..., with diff titles that name the file and both times (`historyKeeper.dateLocale`).
- Added Restore Version..., which keeps the current content as a `beforeRestore` version first and replaces an open file in one undoable edit, and Restore Deleted File....
- Added Save Checkpoint..., which keeps the active file's current content with an optional note.
- Added Delete, Delete File History and Purge Old Versions.
- Added history that follows renames and moves of files and folders (`historyKeeper.trackRenames`), and the question "Move existing history?" with Move and Keep Both when `storage.mode` or `storage.folder` changes. Added Relocate Project... for a project folder that moved in `folder` mode.
- Added versions for changes that another program makes on disk (`historyKeeper.captureExternalChanges`: `off`, `tracked` by default, `all`). A file is kept after one quiet second, and a burst of more than 20 files within 3 seconds is skipped.
- Added the question "Keep .history out of git and search?" with Yes, Not Now and Never for This Project, and `historyKeeper.suggestIgnore` to turn it off.
- Added a History Keeper channel in the Output panel for warnings and errors.
- Added `docs/agents-history-keeper.md`, a guide that tells AI coding agents how to recover lost code, see recent changes, write a checkpoint, get history for their own edits and bring back a deleted file, with the rules for the history files and a checklist.
- Added `docs/release-history-keeper.md`, CI on GitHub Actions and a release workflow.
- Reads an existing `.history` folder in the classic format without changes.
- Off for virtual workspaces. Runs in Restricted Mode. Needs VS Code 1.81 or newer.
