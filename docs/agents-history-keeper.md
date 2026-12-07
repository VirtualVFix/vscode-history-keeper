# History Keeper: history guide for AI agents
**Project files**:

> [README.md](../README.md): every History Keeper feature, setting and limit

Instructions for AI coding agents that work in a project whose users run the History Keeper extension (`virtualvfix.vscode-history-keeper`). History Keeper keeps a copy of every file the user saves, as plain files in a `.history` folder or in one storage folder. An agent can list, search, diff and copy those files with its own tools, write a checkpoint before a risky edit, and rely on the extension to keep a version of each file it edits on disk. Follow these rules so the extension reads your files without a warning and the user's history stays whole.

## Links
- [History Keeper repository](https://github.com/VirtualVFix/vscode-history-keeper)
- [VS Code settings and where they are stored](https://code.visualstudio.com/docs/getstarted/settings)

## Scenarios
You can't run VS Code commands. Everything you do with history goes through files, and the rules below say how to find them and how to write one. In VS Code, the user sees a version you write in the History view with a purple icon and the tooltip line "Written by an agent". They keep it or delete it like any other version.

The shell blocks use POSIX `sh` and work on macOS and Linux. Every path is quoted, so paths with spaces work. The project-wide `find` blocks stop at 65 levels below the history folder, as deep as the extension reads, so they never list a version it doesn't. Run the two blocks below first. Every other block says what it needs.

Set these first:

<!-- sh: set -->
```sh
root="/Users/me/projects/alpha"    # the project's folder, no trailing slash
file="$root/src/a.test.ts"         # the file you work on, an absolute path
mode=project                       # historyKeeper.storage.mode: project or folder
folder=                            # historyKeeper.storage.folder, empty when it is empty
```

Then find where the file's versions live. It sets `hist` (the storage root of the project), `vdir` (the folder with this file's versions), `name` and `ext` (the file name split as the extension splits it), and three helpers: `only_versions` reads paths on stdin and prints the ones the extension reads as versions, in one pass, `versions` lists the versions of `$file`, newest first, and `source_of` gives the source file of a version of a project file:

<!-- sh: locate -->
```sh
# needs: root file mode folder
d14='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'

# the storage folder: ~ expands, empty means the extension's folder in VS Code's global storage
case $folder in
  '~') folder=$HOME ;;
  '~/'*) folder="$HOME/${folder#??}" ;;
esac
case $folder in /*) ;; *) folder= ;; esac   # a relative path is not used
if [ -z "$folder" ]; then
  case $(uname -s) in
    Darwin) appdata="$HOME/Library/Application Support" ;;
    *) appdata="${XDG_CONFIG_HOME:-$HOME/.config}" ;;
  esac
  folder="$appdata/Code/User/globalStorage/virtualvfix.vscode-history-keeper/history"
fi

# the file name split like Node's path.parse: a dot that starts the name is not an extension
base=${file##*/}
case $base in
  *.*) name=${base%.*}; ext=.${base##*.} ;;
  *)   name=$base; ext= ;;
esac
if [ -z "$name" ]; then name=$base; ext=; fi

# ${root%/} is the root without a trailing slash, so a project at / works: "$root"/ would be //
case $file in
  "${root%/}"/*)
    rel=${file#"${root%/}"/}
    case $rel in */*) sub=/${rel%/*} ;; *) sub= ;; esac
    if [ "$mode" = project ]; then
      hist="${root%/}/.history"
    else
      pname=$(basename "$root" | LC_ALL=C sed 's/[^A-Za-z0-9._-][^A-Za-z0-9._-]*/-/g' | cut -c1-50)
      if [ "$root" = / ]; then pname=; fi
      hash=$(printf %s "$root" | { shasum -a 1 2>/dev/null || sha1sum; } | cut -c1-8)
      hist="$folder/${pname:-project}-$hash"
    fi
    vdir="$hist$sub"
    ;;
  *)
    # a file outside the project: _external, in both modes
    hist="$folder/_external"
    vdir="$hist${file%/*}"
    ;;
esac

only_versions() {   # reads paths on stdin, prints those whose file name is a version name the extension reads
  LC_ALL=C awk '
    function valid(s,   p, ts, rest, y, m, d, last, name) {
      # the last "_" plus 14 digits that leaves nothing, or "." and an extension without a dot, after it
      for (p = length(s) - 14; p >= 2; p--) {
        ts = substr(s, p + 1, 14)
        rest = substr(s, p + 15)
        if (substr(s, p, 1) == "_" && ts ~ /^[0-9]+$/ && (rest == "" || rest ~ /^\.[^.]*$/)) break
      }
      if (p < 2) return 0
      # the timestamp: month 1-12, a day the month has (leap years included), hour 0-23, minute and second 0-59
      y = substr(ts, 1, 4) + 0; m = substr(ts, 5, 2) + 0; d = substr(ts, 7, 2) + 0
      if (m < 1 || m > 12 || d < 1 || substr(ts, 9, 2) + 0 > 23 || substr(ts, 11, 2) + 0 > 59 || substr(ts, 13, 2) + 0 > 59) return 0
      last = (m == 2) ? ((y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)) ? 29 : 28) : (m == 4 || m == 6 || m == 9 || m == 11) ? 30 : 31
      if (d > last) return 0
      # name and extension must split back at the last dot, and a dot that starts the name is not an extension
      name = substr(s, 1, p - 1)
      if (rest == "") return !(name != ".." && index(substr(name, 2), ".") > 0)
      return !(name == "." && rest == ".")
    }
    { base = $0; sub(/^.*\//, "", base) }
    valid(base)
  '
}

versions() {   # the version files of $file, newest first
  for v in "$vdir/$name"_$d14"$ext"; do
    [ -f "$v" ] && printf '%s\n' "$v"
  done | only_versions | LC_ALL=C sort -r
}

source_of() {   # the source file of a version file of a project file, for a name only_versions lets through
  s=$(printf '%s\n' "$1" | sed 's/^\(.*\)_[0-9]\{14\}\(\.[^./]*\)\{0,1\}$/\1\2/')
  printf '%s\n' "${root%/}${s#"$hist"}"
}

printf '%s\n' "$vdir"
```

### 1. Recover lost code
Use it when the user says "it worked yesterday", or a function or a block is gone and git doesn't have it, because it was never committed. The history has every version the user saved, so you can find the last one that had the code.

1. Set the variables and find the folder (the two blocks above).
2. List the versions of the file, newest first. When the folder has none, the file has no history. Search the project's other history folders (step 4), or tell the user.
3. Find the newest version that contains the missing text.
4. When you don't know which file held it, search every version in the project.
5. Diff that version, the newest one that contains the text, with the current file, and read the difference. When no version contains the text, there is nothing to diff.
6. Bring back only what is needed: edit the current file and paste the missing part. Replace the whole file with that same version only when the user asks, and write a checkpoint of the current content first (scenario 3), so the replacement can be undone.
7. Tell the user which version you used, by its time.

Steps 2, 3 and 5. The block sets `v` to the newest version that contains the text, and leaves it empty when none does:

<!-- sh: recover -->
```sh
# needs: set, locate
text='parseConfig'                       # the code you are looking for
versions                                 # step 2: every version, newest first
matches=$(versions | while IFS= read -r v; do   # step 3: the versions that contain the text, newest first
  grep -qF -e "$text" "$v" && printf '%s\n' "$v"
done)
if [ -n "$matches" ]; then printf '%s\n' "$matches"; fi
v=$(printf '%s\n' "$matches" | sed -n 1p)       # the newest of them; sed -n 2p is the one before it
if [ -n "$v" ]; then diff -u "$v" "$file"; fi   # step 5. Exit status 1 only means "they differ"
```

Step 4, over the project's whole history. It lists the versions that contain the text, and skips sidecars, temp files, `project.json` and every other file the extension doesn't read as a version:

<!-- sh: recover-project -->
```sh
# needs: set, locate
text='parseConfig'
find "$hist" -maxdepth 65 -type f -name "*_$d14*" | only_versions | while IFS= read -r v; do   # the extension reads folders at most 64 levels deep
  grep -qF -e "$text" "$v" && printf '%s\n' "$v"
done
```

To replace the whole file with the version `v` (step 6, only when asked, after a checkpoint):

<!-- sh: recover-replace -->
```sh
# needs: set, locate, and v from the block above
if [ -f "$v" ]; then cp -- "$v" "$file"; else echo "no version found, nothing copied"; fi
```

### 2. See recent changes
Use it before you debug something that "just broke". The versions saved today show what the user changed and when, which is often faster than reading the code.

1. Set the variables and find the folder.
2. List the versions saved today across the project, newest first. A version made by a change on disk counts too. Files outside the project are under `$folder/_external`.
3. For a file of interest, set `file` to it, find the folder again, and diff each version with the one before it. The newest version against the current file shows what is not saved yet.
4. Read the diffs from the newest. Tell the user what changed and at what time.

Steps 2 and 3:

<!-- sh: recent -->
```sh
# needs: set, locate
today=$(date +%Y%m%d)
find "$hist" -maxdepth 65 -type f -name "*_$d14*" |
  sed -n 's/^.*_\('"$today"'[0-9]\{6\}\)\(\.[^./]*\)\{0,1\}$/\1 &/p' |
  LC_ALL=C sort -r |
  cut -d' ' -f2- |
  only_versions   # only names the extension reads

# one file: each version against the one before it, newest pair first
versions | { prev=; while IFS= read -r v; do
  if [ -n "$prev" ]; then diff -u "$v" "$prev"; fi
  prev=$v
done; }
```

### 3. Checkpoint before a risky edit
Use it before a refactor, a migration, a mass rename or any edit you may have to take back. A checkpoint is a copy of the file in the history, with a note that says why. When the user wants the change undone, the checkpoint is one Restore away, and they don't need git.

1. Set the variables and find the folder, once for each file you will touch.
2. Skip a file that is bigger than `historyKeeper.maxFileSizeMB`, a file inside a history folder, and a file that holds secrets, like `.env` or a key, unless the user asks. A copy goes into the history folder, which may not be ignored by git.
3. Write the note: one short line that says why, with no double quotes or backslashes.
4. Write the sidecar, then the version, each to a temp name that ends in `.hk-tmp`, and link them into place with `ln`, which fails when the name exists. The sidecar goes first (Rule 10). When the name was taken, start again at the next second.
5. Check the folder: the version and its `.meta.json` are both there.
6. Do your edit. Tell the user which files you checkpointed, and what the note says. The History view shows each one with a bookmark icon in purple.
7. To undo, the user runs History: Restore Version... on the checkpoint. You can copy the checkpoint back over the file with `cp` yourself, as in scenario 1, when the user asks.

<!-- sh: checkpoint -->
```sh
# needs: set, locate
note='Before splitting parse()'   # step 3
limit_mb=5                        # historyKeeper.maxFileSizeMB, 0 means no limit, 0.5 works too
size=$(wc -c < "$file")
if awk -v m="$limit_mb" -v s="$size" 'BEGIN { exit !(m > 0 && s > m * 1048576) }'; then
  echo "bigger than maxFileSizeMB, no checkpoint: $file"
else
  meta=$(printf '{\n  "kind": "checkpoint",\n  "note": "%s",\n  "source": "agent"\n}' "$note")
  mkdir -p "$vdir"
  for try in 1 2 3 4 5; do
    vname="${name}_$(date +%Y%m%d%H%M%S)${ext}"   # local time, as the extension reads it
    stmp="$vdir/$vname.meta.json.$$.hk-tmp"
    vtmp="$vdir/$vname.$$.hk-tmp"
    # ln fails when the name exists, so it never replaces a file of the user
    if printf '%s\n' "$meta" > "$stmp" && cp -- "$file" "$vtmp" && [ ! -e "$vdir/$vname" ] &&
       ln -- "$stmp" "$vdir/$vname.meta.json" 2>/dev/null; then
      if ln -- "$vtmp" "$vdir/$vname" 2>/dev/null; then
        rm -f -- "$stmp" "$vtmp"
        break
      fi
      # the version name was taken in between: take your sidecar back, unless the extension wrote its own
      if printf '%s\n' "$meta" | cmp -s - "$vdir/$vname.meta.json"; then rm -f -- "$vdir/$vname.meta.json"; fi
    fi
    rm -f -- "$stmp" "$vtmp"
    vname=
    sleep 1                         # the next second gives a new name
  done
  if [ -n "$vname" ]; then ls -1 "$vdir"; else echo "no checkpoint written: $file"; fi
fi
```

### 4. Your edits get history
Use it when you edit files on disk, outside VS Code's own save. While the project is open in a VS Code window, History Keeper watches its folders. About 3 seconds after the last change to a file, it keeps a version of kind `disk` ("Changed on disk", a pencil icon). On a slow or busy machine it can take longer: it waits 3 seconds from the moment it hears of the change, and waits more while related events keep arriving. The user can review and undo your edits per file, without git. A file outside the workspace folders is watched too, while it is open in a tab or got a version in that window, and when `historyKeeper.watchOutsideFiles` is on (the default).

1. Read `historyKeeper.captureExternalChanges` (Rule 2). `tracked` is the default: it keeps changes to files that already have history or are open in an editor. `all` keeps every file. `off` keeps nothing.
2. With `tracked`, a file the user never saved or opened has no history yet. Write a checkpoint of it first (scenario 3). The checkpoint gives it history, and your edit is then kept as a `disk` version.
3. Edit the files. A file you edit gets its version about 3 seconds later. A version is kept only when the content differs from the newest version, and a change that equals it is never kept. `historyKeeper.mergeWindow` (5 seconds by default) limits how many versions one file gets: its first change is kept at once and opens a window of that many seconds, the changes inside the window are not written, and the last of them is kept when the window ends, under the time it was made. So many edits of one file in a short time give its first state and its end state, not every step. To keep a state in between, write a checkpoint of it (scenario 3), which is always written at once, or ask the user to set `mergeWindow` to `0`, which keeps every change. Edits that are `mergeWindow` seconds or more apart usually each get a version.
4. Don't change more than 20 files of one workspace folder within 3 seconds. A burst like that, a branch switch or an install, is skipped. Bursts are counted per workspace folder: a build in another folder doesn't drop your edits. A workspace folder inside another one counts with the outer folder. The extension judges a burst by the files' change times as well as by when the events arrive, so a burst still counts when its events reach the extension late or spread out. Files with old change times, as an archive gives them, count by when they arrive too. For a big edit, write checkpoints first (scenario 3) and work in batches.
5. Wait about 4 seconds after your last write, and up to `mergeWindow` seconds more when you changed the file several times within a window, because its end state is kept at the end of the window. Then look at the newest version of a file you changed. Its sidecar says `"kind": "disk"`. When there is none yet, wait a few seconds more and look again, because a slow machine can keep the version later. Don't rely on a `disk` version before that. Without a VS Code window that has the project open, nothing is captured. Then tell the user, and rely on a checkpoint.
6. A `disk` version has no `source`: the extension can't tell who wrote the file. Don't treat it as yours, and don't delete it (Rule 13).

Step 5:

<!-- sh: disk-check -->
```sh
# needs: set, locate
v=$(versions | sed -n 1p)
printf '%s\n' "$v"
cat "$v.meta.json" 2>/dev/null || echo '{ "kind": "save" }'
if diff -u "$v" "$file"; then echo 'the newest version equals the file'; fi
```

### 5. Bring back a deleted file
Use it when a file is gone, deleted by a command, a branch switch or a mistake, and its content isn't in git. The history of a deleted file stays, so the newest version is its last saved content.

1. Set the variables and find the folder.
2. List the files that have history but no source. This works for files inside the project. A file outside it has its history under `$folder/_external`.
3. Pick the file. Ask the user when several look right.
4. Set `file` to the deleted file's path, and find the folder again. The newest version is the last content.
5. Recreate the file from it. Create the folder first when it is gone too. The block creates the file only when it is absent: it restores nothing, and says so, when the file exists or has no version. That holds also for a file that another process or the user creates between the check and the write, which the block never replaces.
6. Tell the user which file you brought back, and which version you used, by its time. The History view lists the file again, without "deleted".

Steps 2, 4 and 5:

<!-- sh: deleted -->
```sh
# needs: set, locate
find "$hist" -maxdepth 65 -type f -name "*_$d14*" | only_versions | while IFS= read -r v; do   # sidecars, temp files and other names drop out
  s=$(source_of "$v")
  [ -e "$s" ] || printf '%s\n' "$s"
done | LC_ALL=C sort -u
```

<!-- sh: deleted-restore -->
```sh
# needs: set, locate, with file set to the deleted file's path and the locate block run again
newest=$(versions | sed -n 1p)
if [ -e "$file" ] || [ -L "$file" ]; then
  echo "the file exists, nothing restored: $file"
elif [ -z "$newest" ]; then
  echo "no version found, nothing restored: $file"
else
  mkdir -p "${file%/*}/"
  # noclobber: the write fails and changes nothing when a file has appeared since the check
  if ! ( set -C; cat -- "$newest" > "$file" ) 2>/dev/null; then
    echo "the file exists or can't be written, nothing restored: $file"
  fi
fi
```

## Rules
1. The user's versions are the user's data. A version without `"source": "agent"` in its sidecar, whether it is a `save`, an `original`, a `disk`, a `beforeRestore` or a checkpoint the user made, is for reading. Search, diff and copy it. Never edit, rename, move or delete one, or its sidecar. Never empty a history folder, also not to clean up.
2. Find the settings. Look for `historyKeeper.` in the `settings` of the `.code-workspace` file when the project is opened as a workspace, else in `.vscode/settings.json`, then in the user's `settings.json`. Settings files may hold comments, so search them as text. `historyKeeper.storage.folder` is machine-scoped: it is in the user's settings only. In a multi-root workspace, VS Code ignores window-scoped settings in a folder's `.vscode/settings.json`. The defaults hold when a setting is missing. The user's `settings.json` is at `~/Library/Application Support/Code/User/settings.json` on macOS, `~/.config/Code/User/settings.json` on Linux and `%APPDATA%\Code\User\settings.json` on Windows.

   <!-- sh: settings -->
   ```sh
   # needs: set
   grep -s 'historyKeeper\.' "$root/.vscode/settings.json"
   ```

3. In `project` mode, the default, the storage root of a project is `<root>/.history`. `<root>` is the workspace folder that holds the file, the innermost one when folders are nested.
4. In `folder` mode, the storage root is `<storage folder>/<name>-<hash>`. Build it from the project's root path, as VS Code writes it (`Uri.fsPath`): no trailing separator, links not resolved, and a lower case drive letter on Windows.
   - `<name>` is the base name of the root. Each run of characters outside `A-Z`, `a-z`, `0-9`, `.`, `_` and `-` becomes one `-`, and the result is cut to 50 characters. A root with no base name, like `/`, gives `project`. Dashes the name already has stay as they are.
   - `<hash>` is the first 8 hex characters of the SHA-1 of the root path, as UTF-8 text. The locate block computes both.
   - `/w/alpha` gives `alpha-afcf74e2`. `/Users/dev/projects/my app` gives `my-app-4d8d9df6`.
   - The storage root also holds a `project.json` with the project's `name` and `root`. Don't edit it. When a folder named `project.json` is in the way, the root has none, and the Output channel says so once.
   - The extension writes `project.json` when it keeps a version in that root, such as at the next save. A checkpoint of yours in a new storage root leaves it without one: your version is kept and shows in the History view, and the root gets its `project.json`, with the project's name, at the next save. Until then the grep below doesn't find that root. Don't write `project.json` yourself.

   When you can't tell which folder is the project's, look for the `project.json` that names its root, or ask the user. Don't guess a folder:

   <!-- sh: project-json -->
   ```sh
   # needs: set, locate
   grep -lF "\"root\": \"$root\"" "$folder"/*/project.json
   ```

5. Find the storage folder. `historyKeeper.storage.folder` is an absolute path, and `~` means the home folder. It holds the project folders of `folder` mode and the `_external` folder of both modes. When it is empty, it is the `history` folder inside the extension's global storage, which sits in the user data of VS Code. A relative path isn't used: the extension logs a warning and uses the same global storage folder.

   | System | Storage folder when the setting is empty |
   |--------|------------------------------------------|
   | macOS | `~/Library/Application Support/Code/User/globalStorage/virtualvfix.vscode-history-keeper/history` |
   | Linux | `~/.config/Code/User/globalStorage/virtualvfix.vscode-history-keeper/history`. `$XDG_CONFIG_HOME` takes the place of `~/.config` when it is set |
   | Windows | `%APPDATA%\Code\User\globalStorage\virtualvfix.vscode-history-keeper\history` |

   VS Code builds with another name, like Insiders, use their own name in place of `Code`.
6. A file outside every workspace folder has its versions under `<storage folder>/_external/`, in a folder that mirrors the file's full path without its leading `/`: `/home/me/notes/todo.md` has its versions in `<storage folder>/_external/home/me/notes/`. This holds in both modes. On Windows, `C:\x\y` becomes `_external\C\x\y` and `\\server\share\p` becomes `_external\UNC\server\share\p`. Where a file's versions live:

   | The file | Folder of its versions |
   |----------|------------------------|
   | In the project, `project` mode | `<root>/.history/<the file's folder inside the project>` |
   | In the project, `folder` mode | `<storage folder>/<name>-<hash>/<the file's folder inside the project>` |
   | Outside the project, both modes | `<storage folder>/_external/<the file's full folder, without the leading />` |

   While a storage move is unfinished (it stopped part way, or waits for a retry or a reload), a file's versions can sit in more than one place: where the storage settings pointed before, and where they point now. The History view reads them all, and new versions go to the old place. The files on disk don't show that a move is unfinished, so when a version you expect is missing, ask the user whether a storage move is unfinished and where history was kept before, and look there too. Don't write checkpoints while a move is unfinished: tell the user, and wait until it's done.

7. A version is named `<name>_<yyyyMMddHHmmss><ext>`, in the folder that mirrors the source file's folder. The time is local time, to the second, as `date +%Y%m%d%H%M%S` prints it. The source file name splits at its last dot into `<name>` and `<ext>` (with its dot), unless the dot starts the name:

   | Source file | Version |
   |-------------|---------|
   | `main.ts` | `main_20261205103000.ts` |
   | `a.test.ts` | `a.test_20261205103000.ts` |
   | `.env` | `.env_20261205103000` |
   | `.env.local` | `.env_20261205103000.local` |
   | `Makefile` | `Makefile_20261205103000` |

   The extension ignores a name that doesn't match, so a typo hides the version without a warning. List the folder after you write.
8. A version of the same name is replaced by the next save in the same second, whatever its kind. Never write a name that exists, because that replaces the user's version. Link the files into place with `ln`, never `mv` or `cp`, so a name that appears in the meantime makes the link fail (Rule 10). Use the current time. A time in the past is dropped by the next purge once it is older than `daysLimit`, and a time in the future sorts above everything the user saves next.
9. A sidecar sits next to a version and is named `<version file name>.meta.json`, like `main_20261205103000.ts.meta.json`. It holds JSON with two-space indentation, the keys in this order, and a final newline:

   ```json
   {
     "kind": "checkpoint",
     "note": "Before splitting parse()",
     "source": "agent"
   }
   ```

   | Key | Rule |
   |-----|------|
   | `kind` | One of the kinds below. Left out means `save` |
   | `note` | Optional. One line, no double quotes or backslashes. Shows as the row's description. Leave the key out when there is none |
   | `source` | `"agent"` on everything you write. Any other value is dropped. Never write it on a version the user made |

   | Kind | Made by | What you do |
   |------|---------|-------------|
   | `save` | A save in VS Code. It has no sidecar | Read only |
   | `original` | The extension, before the first save of a file without history | Read only |
   | `disk` | The extension, for a change made on disk | Read only. It has no `source` |
   | `beforeRestore` | The extension, for the content a restore replaced | Read only |
   | `checkpoint` | Save Checkpoint, or you | Write these, with `"source": "agent"` |

   A version needs a sidecar only for a kind other than `save`, a note or a source. A sidecar that isn't valid JSON, isn't an object or has an unknown `kind` is ignored with one line in the Output channel, and its version counts as a `save`.
10. Write a checkpoint in this order, so the extension never reads half a file. The sidecar goes first, because the version shows up in the History view as soon as its name appears, and it must have its kind and note by then.
    1. Write the sidecar to a temp name: `<version file name>.meta.json.<unique>.hk-tmp`.
    2. Write the version's copy to a temp name: `<version file name>.<unique>.hk-tmp`.
    3. Link the sidecar into place, then the version, with `ln`. A link fails when the name exists, so it never replaces a file of the user, where a rename with `mv` would. Do it only when both temp files were written in full and no version has the name yet.
    4. Delete the temp names. The linked files stay.
    5. When the version's link fails, the extension saved a version at that name in the meantime. Delete your sidecar at that name if it still holds your text, since the extension may have written its own there, and start again at the next second. On any other failure, delete your temp files and leave the folder as it was.

    The extension ignores names that end in `.hk-tmp`, and a temp name never looks like a version name. Don't end a temp name in `.tmp` or `.json`: `Makefile_20261205103000.tmp` is the name of a version of a file called `Makefile.tmp`. The checkpoint block in scenario 3 does all of this. When it prints "no checkpoint written" and no version with that name appeared, the folder may not support hard links, as on some FAT, exFAT or network drives: tell the user, or ask them to run History: Save Checkpoint... in VS Code. If your run stops halfway, delete the `.hk-tmp` files of yours that are left.
11. A VS Code window with the project open watches the storage roots it uses, so a version or a sidecar you write shows in the History view within a moment, with its kind and note, with no refresh. One limit: on VS Code builds where that watcher follows `files.watcherExclude`, such as 1.81, a version you write into a project's `.history` shows only after the user runs Refresh, once the question about ignoring `.history` has added `**/.history/**` there. Folder mode and `_external` are not affected. A version you write is always kept: `mergeWindow` holds back neither a checkpoint nor an agent version, and a version held for the end of a window never replaces yours, it is skipped. Only another version written at once in the same second replaces it (Rule 8). It is a version like any other when the purge runs: `daysLimit` drops it when it gets old (30 days by default), and `maxVersionsPerFile` drops the oldest first.
12. Respect the settings the user made:
    - `historyKeeper.enabled` `never`: write nothing.
    - A file bigger than `historyKeeper.maxFileSizeMB` (5 by default, `0` means no limit): write no checkpoint.
    - Never write a checkpoint of a file that is itself inside a storage root, a `.history` folder included.
    - `historyKeeper.exclude` doesn't stop Save Checkpoint, so it doesn't stop yours. But it says the user wants no history of those files, so skip a file the globs match unless the user asks. A copy of a secret is still a copy: leave `.env` and key files out unless the user asks.
13. Clean up only what you made. A version is yours when its sidecar has `"source": "agent"`. Delete a checkpoint of yours when you made it in this session and don't need it, or when the user asks. Delete its version and its sidecar together. Leave `disk` versions alone, since they carry no `source`, and leave everything else that Rule 1 calls the user's data.

    <!-- sh: cleanup -->
    ```sh
    # needs: set, locate, and vname from the checkpoint block
    find "$hist" -maxdepth 65 -type f -name '*.meta.json' -exec grep -l '"source": "agent"' {} +   # every sidecar you or another agent wrote
    s="$vdir/$vname.meta.json"
    if grep -q '"source": "agent"' "$s"; then rm -f -- "${s%.meta.json}" "$s"; fi
    ```

14. Changes you make on disk get a `disk` version only while a VS Code window has the project open, and about 3 seconds after the last change to that file. While a file keeps changing, `mergeWindow` keeps its first state and then its state at the end of each window, not every step (scenario 4, step 3). The wait can run longer on a slow or busy machine: it counts from the arrival of the event, and grows while related events keep arriving. A burst of more than 20 files within 3 seconds in one workspace folder is skipped, with that folder's files that changed in the 3 seconds before it. The other workspace folders keep their changes; a folder nested in another counts with the outer one. A burst is judged by the files' change times as well as by arrival, so a burst that reaches the extension late or bunched is still skipped, and writes spread out by arrival don't avoid it. Files with back-dated change times, as an archive gives them, count by arrival too. A file outside the workspace folders is watched only while it is open in a tab, or got a version in that window (it was saved there, or a change on disk was kept), and only when `historyKeeper.watchOutsideFiles` is on and `captureExternalChanges` is not `off`. Ask the user to open such a file in VS Code before you edit it. A checkpoint (scenario 3) keeps its content, but doesn't make it watched.
15. In `project` mode, `.history` sits inside the project. Don't commit it. When the project's `.gitignore` doesn't list it, offer to add `.history/`, and don't stage it with a blanket `git add`. A command that deletes ignored files, like `git clean -x` or `git clean -X`, deletes the history too. Don't run it without telling the user.
16. The shell blocks work on macOS and Linux. On Windows, apply the same rules by hand: the names, the layout, the sidecar and the order of the writes are the same, and the hash input is the root path as VS Code writes it, with a lower case drive letter.
17. Tell the user what you wrote: the files, the version names or their times, and the note. Tell them that History: Restore Version... brings a checkpoint back.

## Settings
Read these before you write. They decide where the history is and what the extension keeps. A missing setting has its default.

| Setting | Values | Default | What it means for you |
|---------|--------|---------|-----------------------|
| `historyKeeper.enabled` | `never`, `always`, `workspace` | `always` | `never`: write nothing. `workspace`: files outside the workspace folders get no history |
| `historyKeeper.storage.mode` | `project`, `folder` | `project` | Where the storage root is (Rules 3 and 4) |
| `historyKeeper.storage.folder` | Absolute path, `~` allowed | `""` | The folder of `folder` mode and of `_external`. Empty means the global storage folder (Rule 5) |
| `historyKeeper.captureExternalChanges` | `off`, `tracked`, `all` | `tracked` | Whether your edits on disk get a `disk` version (scenario 4) |
| `historyKeeper.watchOutsideFiles` | `true`, `false` | `true` | Whether files outside the workspace folders get `disk` versions, when they are open in a tab or got a version in the window (scenario 4) |
| `historyKeeper.mergeWindow` | Seconds, 0 or more | `5` | While a file keeps changing, its first state and its state at the end of each window are kept, not every step. Checkpoints and agent versions are always written at once (scenario 4) |
| `historyKeeper.maxFileSizeMB` | Number, 0 or more | `5` | Write no checkpoint of a bigger file. `0` means no limit |
| `historyKeeper.daysLimit` | Whole number, 0 or more | `30` | Versions older than this many days are purged. `0` turns off deletion by age; `maxVersionsPerFile` is a separate limit that still deletes the oldest versions beyond its count. With both at `0`, no version is deleted automatically |
| `historyKeeper.maxVersionsPerFile` | Whole number, 0 or more | `0` | The oldest versions beyond this are purged. `0` means no limit by count |
| `historyKeeper.exclude` | Array of globs | see the README | Files the extension keeps no history of. It doesn't stop a checkpoint, and Restore asks the user whether to keep a copy |

Leave these alone unless the user asks. They are the user's habits, not the project's:

- `historyKeeper.storage.mode` and `historyKeeper.storage.folder`. Changing them makes every window ask whether to move the history.
- `historyKeeper.daysLimit` and `historyKeeper.maxVersionsPerFile`. They decide what the extension deletes.
- `historyKeeper.mergeWindow` and `historyKeeper.watchOutsideFiles`. They decide how many versions a file gets and which files are watched. Ask the user for `mergeWindow` `0` when you need a version of every step, and don't set it yourself.
- The `historyKeeper.tree.*` settings, `historyKeeper.dateLocale` and `historyKeeper.suggestIgnore`.

## Example
A checkpoint of `src/parse.ts` in a project `alpha` in `project` mode, end to end. The block needs nothing from the blocks above, and the file must exist:

<!-- sh: example -->
```sh
root="/Users/me/projects/alpha"
file="$root/src/parse.ts"
note='Before splitting parse()'

vdir="$root/.history/src"            # project mode: <root>/.history/<folder of the file>
name=parse; ext=.ts                  # parse.ts splits at its last dot
meta=$(printf '{\n  "kind": "checkpoint",\n  "note": "%s",\n  "source": "agent"\n}' "$note")
mkdir -p "$vdir"
for try in 1 2 3 4 5; do
  vname="${name}_$(date +%Y%m%d%H%M%S)${ext}"
  stmp="$vdir/$vname.meta.json.$$.hk-tmp"
  vtmp="$vdir/$vname.$$.hk-tmp"
  if printf '%s\n' "$meta" > "$stmp" && cp -- "$file" "$vtmp" && [ ! -e "$vdir/$vname" ] &&
     ln -- "$stmp" "$vdir/$vname.meta.json" 2>/dev/null; then
    if ln -- "$vtmp" "$vdir/$vname" 2>/dev/null; then rm -f -- "$stmp" "$vtmp"; break; fi
    if printf '%s\n' "$meta" | cmp -s - "$vdir/$vname.meta.json"; then rm -f -- "$vdir/$vname.meta.json"; fi
  fi
  rm -f -- "$stmp" "$vtmp"
  vname=
  sleep 1
done
if [ -n "$vname" ]; then
  ls -1 "$vdir"
  cat "$vdir/$vname.meta.json"
else
  echo "no checkpoint written: $file"
fi
```

At 10:30:00 on 5 December 2026 it leaves these two files next to each other, and nothing else:

```text
.history/src/parse_20261205103000.ts
.history/src/parse_20261205103000.ts.meta.json
```

The sidecar reads:

```json
{
  "kind": "checkpoint",
  "note": "Before splitting parse()",
  "source": "agent"
}
```

In a VS Code window with the project open, the History view shows the version under Today with the note "Before splitting parse()", a bookmark icon in purple and the tooltip line "Written by an agent". History: Restore Version... on it brings the content back, and keeps what the file has then as a `beforeRestore` version.

In `folder` mode, only the folder changes. `vdir` is `<storage folder>/alpha-<hash>/src`, and the locate block computes it. For a file outside the project, it is `<storage folder>/_external/<the file's folder>`.

## Checklist
**Before you finish**:

- [ ] You found the settings (Rule 2), the mode and the storage folder (Rules 3 to 5), or asked the user.
- [ ] The version folder of each file is the one Rule 6 gives. You checked it with `ls`.
- [ ] Each version is named `<name>_<14 digits><ext>`, in local time, with the name split as Rule 7 says. No name existed before you wrote it.
- [ ] Each checkpoint has a sidecar with `"kind": "checkpoint"`, a one-line note and `"source": "agent"`. The sidecar was linked into place before the version.
- [ ] You wrote temp files that end in `.hk-tmp`, linked them into place with `ln` and deleted the temp names. No `.hk-tmp` file of yours is left in the folder.
- [ ] You wrote no checkpoint of a file bigger than `maxFileSizeMB`, of a secret, or when `enabled` is `never`.
- [ ] You did not edit, rename, move or delete a version without `"source": "agent"`, or a `project.json`.
- [ ] You deleted only checkpoints of your own, with their sidecars.
- [ ] For edits on disk, you checked `captureExternalChanges`, kept bursts under 20 files in 3 seconds, and looked at the newest version about 4 seconds after your last write (plus `mergeWindow` seconds when you changed a file several times), then again a few seconds later when it was missing. You wrote a checkpoint of each state in between that you want to keep, and you knew that a file outside the workspace folders is watched only when it is open or was saved in VS Code.
- [ ] In `project` mode, `.history` is not staged for a commit, and `.gitignore` lists it, or the user was told it doesn't.
- [ ] You told the user which files you wrote history for, and what the notes say.
