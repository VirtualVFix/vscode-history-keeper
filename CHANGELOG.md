# Changelog
**Project files**:

> [README.md](README.md): features, settings and limits
> [docs/release-history-keeper.md](docs/release-history-keeper.md): how this file turns into a release

All notable changes to History Keeper are listed here, newest first.

## Links
- [History Keeper repository](https://github.com/VirtualVFix/vscode-history-keeper)

## Unreleased
- Fixed Restore writing another version than the one you picked. Restore now checks the bytes it is about to write against the version you were asked about, and follows it when a sweep or a move put it elsewhere. When it is gone or was replaced by another version of the same name, nothing is restored, no safety version is kept, and a warning says so.
- Fixed Unpack Archives writing over a file that appears at the name while it unpacks. Each plain file is created only where nothing is, and a write that fails removes the file it made, only while the name still leads to that file: a file another program put there stays, even an empty one. The count it reports now counts the same version in two projects twice.
- Fixed versions being lost when power fails during a conversion. Before Unpack Archives, the start-up move into zips or a storage move removes a zip or a plain copy, what replaces it is flushed to disk first: the versions, their folders, and a storage folder the move creates with the folders above it. When that fails, the zip or the plain copy stays where it is.
- Fixed a retry removing versions because a copy that an earlier, interrupted attempt left was visible but not yet on disk. Before the start-up move, the sweep, a cleanup or a move removes a plain file or a zip entry because a zip or a plain file already holds the same version, it flushes that copy and its folders to disk. When that fails, nothing is removed.
- Fixed a failed move of history from a zip to plain files leaving a label behind that blocked the retry. The move takes back what it placed, and a retry finishes the version and its label.
- Fixed a held save replacing a checkpoint that another window wrote in the same second while the save waited. The save is skipped, as for a checkpoint of this window. A checkpoint that reaches an older zip of the month only while the save is written there stays too, next to the saved version.
- Fixed plain copies with other labels hiding behind a zip's version of the same bytes. A plain copy with another note or kind, or with a label over 64 KiB, is a version of its own, also when the two notes differ only after the first 1,000 characters that show: it shows, and Delete Version on the zip's row keeps it. A plain copy that the delete set aside, and that can't go back because something else took its name, stays under a temp name, and the Output channel names it.
- Fixed a zip that two names share through hard links changing under both names. It is copied to a file of its own before the first write.
- Fixed a save, a rewrite or a repair producing a zip whose own reader refuses it, when the list of entry names in it grows past 64 MB. Every write checks that first. A save goes to the next part of the month. A rewrite, such as a rename or move to longer paths, is refused and the zip stays as it is. A damaged part that couldn't be repaired within that limit is left alone, and a save for it stays a plain version.
- Fixed a failed repair being remembered as permanent damage. A lock that timed out or a disk error no longer stops later reads and saves from using the zip.
- Fixed the start-up move reading whole batches of versions into memory with no size limit. It now works in batches of at most 32 MB, and a version with its label larger than that stays plain, without being read. A file that grows after it was measured is read only up to its measured size, and stays plain.
- Fixed an agent checkpoint written into a new folder in the storage folder staying a plain file until VS Code started again, on Linux. The file watcher there can report only the new folder, so History Keeper now looks inside a new folder for the checkpoints in it.
- Fixed the sweep of agent checkpoints taking a pair that changed after the sweep chose it. The sweep checks each pair again before it moves it, and leaves a pair that a user version replaced, or one that was written to again.
- Fixed a label file over 64 KiB being read into memory when History lists versions. Such a label is ignored and its version counts as a `save`, also when it grows past 64 KiB while it is read: no more than that is read. So is a label in a zip that stores more than 128 KiB, whatever size it records. A note longer than 1,000 characters is cut to that when it is read. The file on disk is not changed.
- Fixed the History view keeping deleted versions after the first change to a zip that was already listed, until a manual Refresh.
- Fixed listing a project's versions opening and checking each zip again for every label. A listing reads each zip once.
- Fixed Windows paths that differ only in letter case, like `C:\work` and `c:\work`, getting separate merge windows and separate history lookups. They share one.
- Fixed a queued save or change on disk keeping a file after you excluded it, or turned history off, while it waited. The rules are checked again before the write. Save Checkpoint still keeps the file.
- Fixed a change on disk to an outside file being kept after you turned off `historyKeeper.watchOutsideFiles`, or after the file left the watched files. Bytes read before it left are dropped too, also when they waited for an earlier change of the same file to be kept.
- Fixed a file that only got a checkpoint from Save Checkpoint dropping out of the watched outside files when its tab closed. It stays watched, as after a save.
- Fixed a disk that keeps letter case apart being taken for one that ignores it, when a folder next to the history folder had the same name in another case and the same date. Versions in zips of two files whose folders differ only by case, like `Src/a.ts` and `src/a.ts`, could show as one file's history, and Delete File History or Purge of one could take the other's versions. The check now looks the folder up under its name in the other case and lists the folder above it. Only one folder showing under both names means the disk ignores case.
- Fixed a zip being deleted when it still held an entry with another name that ends in `.meta.json`, like `notes.meta.json`. Only a version's label, `<version file name>.meta.json`, is a sidecar. Any other such entry keeps its bytes and keeps the zip. Labels of versions that are gone are still cleaned up.
- Changed the agents guide: a label over 64 KiB is ignored and a note is cut to 1,000 characters, so an agent keeps both short. A checkpoint in a plain `.history` is moved into the monthly archives only while its label still says it is the agent's, and it stays a plain file when its label is larger than 64 KiB.
- Fixed a history document whose version the background sweep moved into a zip. Compare with Current, Show Current File, Open and the History view's Current File work on it as before, and it never stands for another version of the same name.
- Fixed Unpack Archives and the question after you switch archives off. When `historyKeeper.storage.archive` changes while the question is open, they unpack nothing and say so.
- Fixed the question about keeping `.history` out of git. A `.gitignore` that is a link, or isn't a file, is left alone and an error is logged. The question comes again in a later session.
- Changed the README text on Unpack Archives and Purge Old Versions. They cover the open projects, the old places of a storage move that isn't finished, and `_external`. A project that isn't open keeps its zips, and the README says how to finish it before you go back to 0.1.x.
- Changed the agents guide. Checkpoints and restored files are linked into place with the two-argument `link`, which never writes into a folder. Zips that are links are skipped, and a name that a zip holds twice is refused. Cleanup deletes only the session's own unchanged checkpoint. The guide finds the storage folder of the VS Code build in use, or asks. Its diffs name both paths as they are, with no quotes or time added on any system.

## 0.2.0
- Changed where new versions go: into one zip per storage folder and month, `history-YYYY-MM.zip`, instead of one file each. A very busy month continues in `history-YYYY-MM.2.zip`, then `.3.zip`. Versions that are plain files are still read, and the History view shows both.
- Added `historyKeeper.storage.archive`, `monthly` by default. `off` writes new versions as plain files, and still shows the versions that are already in zips.
- Changed workspaces you haven't trusted: new versions in the project's `.history` stay plain files, and archives there are never changed. A damaged zip is not repaired, and a delete of an archived version is refused, with a line in the Output channel.
- Changed renames, storage moves and Relocate Project: history in zips moves with the rest, to the new name or the new storage folder, and a version that clashes with a different one at the new place stays where it was and is named in the Output channel. In a workspace you haven't trusted, a rename or storage move that would need to change zips moves nothing, and says so.
- Added the move of old history into zips at startup: versions that are plain files, including a `.history` folder in the classic format, are packed into the monthly zips in the background. A version that can't go in stays a plain file, and is read as before. It runs again when `historyKeeper.storage.archive` turns `monthly` and when you trust the workspace. Only roots this window may change take part, so a project's own `.history` waits for trust.
- Added the sweep of agent checkpoints: a version that an agent wrote as a plain file, with a sidecar, goes into the monthly zip once it has been quiet for 2 seconds. A History view refresh runs it too.
- Added a guard for a history document that is open while its version moves into a zip: it keeps its text, and never shows another version in its place.
- Added History: Unpack Archives, which writes the versions in monthly zips back as plain version files with their sidecars, for going back to plain storage or to an older version. A version whose file name is taken stays in its zip, and the Output channel names it. While `historyKeeper.storage.archive` is `monthly` it offers Unpack and Turn Off, because the next start would pack the versions again.
- Added a question when `historyKeeper.storage.archive` turns from `monthly` to `off` and the history holds zips: "Unpack archived history into plain files?" with Unpack and Keep Archives. Keep Archives leaves the zips, and they stay in the History view.
- Added Output channel warnings for zips that can't be read, listed, written, deleted from or compacted, for a folder that has the name of a month's zip, and for a path that is not directly in a storage folder.
- Changed the agents guide for the monthly zip archives. An agent reads versions that are in zips by extracting the months it needs into a folder outside the project, checks the month's archive for a free name before it writes a checkpoint as a plain file, and never changes a zip.
- Changed `historyKeeper.mergeWindow`, now `5` seconds by default. While a file keeps changing, History Keeper keeps its first version at once and then the state at the end of each window, at most one version per window. 10 changes in 5 seconds usually give 2 versions. It applies to saves and to changes on disk. Checkpoints, originals, safety versions before a restore, versions with a note and agent versions are always kept at once, and a held version is written before them. A held version never replaces one of those made in the same second: it is skipped. `0` keeps every change.
- Changed the meaning of an explicit `historyKeeper.mergeWindow`: a value you set keeps its number, but a save within the window no longer replaces the newest version.
- Changed closing or reloading a window: it writes the versions held for the end of a window, within the 4 second wait. A wait for another window's archive lock now ends within half a second, so closing never waits long on it.
- Added `historyKeeper.watchOutsideFiles`, on by default. Files outside the workspace folders that are open in a tab, or got a version in this window, are watched, and their changes made outside VS Code are kept like the workspace's. `captureExternalChanges`, `exclude` and `enabled` apply. The window remembers up to 100 such files across reloads.
- Added Output channel errors for a held version that couldn't be written, a window that couldn't end, and the list of outside files that couldn't be stored or updated.

## 0.1.2
- Fixed a burst of changes in one workspace folder dropping the changes made on disk in the other folders. Bursts are now counted per folder, and the warning names it.
- Fixed Restore Deleted File writing over a file that came back while you picked a version. It now writes only when the file is still absent, and says so when it isn't.
- Fixed Restore corrupting an open file that isn't UTF-8: it now reads the version in the file's encoding and keeps its BOM. When the two differ, Restore stops, names both encodings and asks you to close the file and run Restore again, which writes the version's bytes as they are.
- Fixed History documents and diffs showing UTF-16 versions as garbled text. They now open as text.
- Fixed Restore replacing text you typed while it kept the safety version. Now it restores nothing and says so.
- Changed Restore of a file that gets no history, because of `historyKeeper.exclude` or `historyKeeper.enabled`: it now asks "Restore Without a Copy" or "Restore and Keep a Copy" first, and Cancel changes nothing.
- Changed the safety version that Restore keeps for an unsaved document: it is written in the document's encoding, with its BOM.
- Fixed closing or reloading a window losing the last versions: it now waits up to 4 seconds for versions still being written, and logs a warning when that time runs out.
- Fixed Restore trusting a byte order mark on a broken file. A mark counts only when the rest of the version decodes cleanly in that encoding. Otherwise the encoding is unknown: Restore into an open file stops with the encoding warning, and a closed file gets the bytes as they are. History documents and diffs still show such a version as text, with replacement characters for the broken bytes.
- Fixed Restore of a closed file writing over a file that was opened or changed on disk while it kept the safety version. The file is checked again right before the write, and nothing is restored when it differs.
- Fixed Restore writing after its question went stale. When the file's `exclude`, `enabled` or storage setting, or the folder its versions go to, changes before the write, or while the safety version waits to be written behind other writes, Restore writes nothing and asks again for the new state.
- Fixed closing or reloading a window losing a checkpoint from Save Checkpoint or the safety version of a Restore. Both are now waited for, up to the same 4 seconds. A question still on screen is not.
- Fixed the ignore question reading `.gitignore` as plain lines. It now reads the root `.gitignore` like git does, with wildcards, `**`, escapes, directory-only lines, `!` lines and "last matching line wins". It adds `.history/` only when the folder isn't ignored, so asking again changes nothing. A `!` line that takes the folder back is matched without regard to case, so in doubt the line is added.
- Fixed the agents guide: recovering lost code copies the newest version that contains the text, and copies nothing when none does. The project-wide searches list only real versions, stop at the depth the extension reads (65 levels below the history folder), and a project at the root `/` finds its history in both storage modes.
- Fixed the agents guide's deleted-file example replacing a file that appears after its check.
- Fixed the description of `historyKeeper.daysLimit`, in the settings, the README and the agents guide. `0` turns off deletion by age only, and `maxVersionsPerFile` still deletes the oldest versions beyond its count.
- Fixed a saved version holding what was on disk when the queue got to it. A version now keeps the bytes as they were when the file was saved, and the time of the save.
- Fixed a save whose bytes a later save replaced before they were read: the later bytes are no longer kept under the earlier time. The Output channel notes that no version was kept for the earlier save.
- Fixed storage following links out of a storage folder. A link inside a storage root that leads elsewhere is refused and logged, and delete, purge and retention remove one file at a time, never a folder with something in it.
- Fixed storage following links that can't be resolved. A link to nothing, a link loop or a lookup that is denied inside a storage folder is refused and logged too, and nothing is read, written or deleted there.
- Fixed a folder that appears where a version is being saved being deleted. The folder stays, and that save fails.
- Changed how a storage move (`historyKeeper.storage.mode` or `historyKeeper.storage.folder`) treats a clash. Identical versions merge. An entry that clashes with a different one stays in place and is named in the Output channel, and a message says how many stayed.
- Fixed a storage move that stops part way losing track of itself. It is kept, and the next window asks "Finish moving the history?" to resume it.
- Fixed an interrupted storage move hiding versions. Every version stays findable while the move waits, before and after a reload. A move whose progress can't be written down doesn't start that step, and the error says so.
- Fixed a version and its label that arrive during a storage move being deleted or relabeled. They are kept, except in the short interval described under Limits in the README, and the entry that clashed stays at the old place. A label written at the new name while the move takes back its own copy is never overwritten: it stays, or is kept under a `.hk-tmp` name, usually named in the Output channel.
- Fixed a storage move to another disk that stops part way leaving a partial file. Nothing partial is left, and the retry finishes with the version's note and kind.
- Fixed Relocate Project... dropping clashing entries. They stay in the old folder, the message says how many, and the command can be run again. It lists only storage folders whose name matches their `project.json`.
- Fixed a storage root with a folder named `project.json`: the folder is left alone and warned about once, and `project.json` files are never merged into one another.
- Fixed changes made outside VS Code. A version is kept about 3 seconds after the last change, once no burst has started, so a burst that shows itself late no longer leaves versions. Edits 2 seconds apart both get a version.
- Fixed a burst of changes on disk whose notices arrive late or bunched together: it is now recognised by the files' own change times too, so its files get no versions.
- Fixed the size limit being checked after the file was read. It is checked first, for saves and for changes made outside VS Code.
- Changed the activity bar icon: it is drawn to fill its space, like other icons.
- Fixed Restore writing its safety version to another history folder than the one in its question. When a storage move finishes first, Restore writes nothing and asks again.
- Fixed closing or reloading a window losing a confirmed Restore. Closing now waits for all of it, from your answer through the safety version to the restored file, within the same 4 seconds.
- Changed the agents guide: it says that a version on disk can come later than 3 seconds on a slow machine, that a burst is judged by the files' change times too, and that a file's versions can sit in two places during an unfinished storage move.

## 0.1.1
- Changed the default of `historyKeeper.tree.location` to `historyKeeper`: the History view has its own activity bar icon and fills the side bar. Set it to `explorer` to put it back in the Explorer.
- Fixed the History view's row menus showing on rows of other extensions' views that use the same item type.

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
