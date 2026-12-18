# History Keeper: history guide for AI agents
**Project files**:

> [README.md](../README.md): every History Keeper feature, setting and limit

Instructions for AI coding agents that work in a project whose users run the History Keeper extension (`virtualvfix.vscode-history-keeper`). History Keeper keeps a copy of every file the user saves. It writes the copies into monthly zip archives, one `history-YYYY-MM.zip` for each storage root and month, and the same folders can hold older copies as plain files. You read history through a view: you extract the months you need into a folder outside the project and use your own tools there. Writing stays simple. You write a checkpoint before a risky edit as a plain file, and the extension moves it into the month's archive later. It also keeps a version of each file you edit on disk. The extension keeps a project's history under a size limit and removes the oldest versions first by default, so older versions may be gone (see Settings). Follow these rules so the extension reads your files without a warning, the archives stay whole and the user's history stays complete.

## Links
- [History Keeper repository](https://github.com/VirtualVFix/vscode-history-keeper)
- [VS Code settings and where they are stored](https://code.visualstudio.com/docs/getstarted/settings)

## Scenarios
You can't run VS Code commands. Everything you do with history goes through files, and the rules below say how to find them and how to write one. In VS Code, the user sees a version you write in the History view with a purple icon and the tooltip line "Written by an agent". They keep it or delete it like any other version.

The shell blocks use POSIX `sh` and work on macOS and Linux. Every path is quoted, so paths with spaces work. The writing blocks put files into place with the two-argument `link`, which both systems have. A system without `link`, such as a BusyBox build that leaves it out, writes no checkpoint: the block prints "no checkpoint written", and you tell the user. The project-wide `find` blocks stop at 65 levels below the history folder, as deep as the extension reads, so they never list a version it doesn't. Run the two blocks below first. To read history, run the blocks of "Reading the archives" next. Every block says what it needs.

Variables and functions don't carry over between shell commands. Run one task's blocks, from `set` to `view-drop`, in one shell command: paste them together, in order, into a single script and run it with `sh` (`sh script.sh` or `sh -c '…'`), not with your login shell, which may be zsh and reads some lines differently. Don't turn on `set -e`: the blocks read the exit status of commands that are allowed to fail.

When a view is left from an earlier command, its variables are gone but its folder is still there under `$TMPDIR` (or `/tmp`), named `hk-view.` and six characters. Run `set`, `locate` and `zip-tools` in the new command, set `view` to the path of that folder, and run `view-drop`. A run that stopped half way can also leave `hk-try.*`, `hk-names.*` or `hk-bad.*` there. Those hold copies of history too: delete the ones your run left.

Set these first:

<!-- sh: set -->
```sh
root="/Users/me/projects/alpha"    # the project's folder, no trailing slash
file="$root/src/a.test.ts"         # the file you work on, an absolute path
mode=project                       # historyKeeper.storage.mode: project or folder
folder=                            # historyKeeper.storage.folder, empty when it is empty
```

Then find where the file's versions live. It sets `hist` (the storage root of the project), `vdir` (the folder with this file's versions), `name` and `ext` (the file name split as the extension splits it), and `store` and `store_vdir`, which keep the real storage root and version folder while `hist` and `vdir` point into a view. It also defines five helpers: `only_versions` reads paths on stdin and prints the ones the extension reads as versions, in one pass, `versions` lists the plain versions of `$file`, newest first, `source_of` gives the source file of a version of a project file, and `own_aside` and `own_back` let the writing blocks remove a file of theirs without ever removing another file that took its name (Rule 10).

With `folder` empty, the storage folder is the extension's folder in the global storage of the VS Code that runs, and its path depends on the build and the user data folder (Rule 5). A file in the project in `project` mode doesn't need it. In `folder` mode, and for a file outside the project, the block looks for it in the app-data folder of the system (`*/User/globalStorage/...`, so Insiders builds are found) and in `~/.vscode-server/data`. When exactly one exists, the block uses it for reading and prints `storage folder:` and its path, then `not confirmed:`. It may be a build that no longer runs, while VS Code runs with a custom user data folder, so the block keeps it in `sf_found`, and the writing blocks refuse while `sf_found` is set. Ask the user whether VS Code keeps its history there, set `folder` to it and run `locate` again: that clears `sf_found`. The storage folder in use is `sf`, and `locate` never changes `folder`. When none or several exist, it prints that the storage folder is unknown, lists the ones it found, and leaves `hist`, `vdir`, `store` and `store_vdir` empty. Then ask the user which folder is the active one, set `folder` to it and run `locate` again. The writing blocks (`checkpoint`, `deleted-restore` and `cleanup`) refuse and write nothing while `store` is empty.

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

# the file name split like Node's path.parse: a dot that starts the name is not an extension
base=${file##*/}
case $base in
  *.*) name=${base%.*}; ext=.${base##*.} ;;
  *)   name=$base; ext= ;;
esac
if [ -z "$name" ]; then name=$base; ext=; fi

# the storage folder is needed in folder mode and for a file outside the project, which goes to _external in both modes
case $file in
  "${root%/}"/*) if [ "$mode" = project ]; then sf_need=; else sf_need=yes; fi ;;
  *) sf_need=yes ;;
esac

# an empty folder is the global storage folder of the VS Code that runs. Its path depends on the build (Code, Code - Insiders)
# and on the user data folder, so look for it and use it only when exactly one exists. A folder found that way may be a
# stale build's while VS Code runs with a custom user data folder: it is for reading, and sf_found keeps the writing blocks
# from writing there until folder is set to it. sf is the storage folder in use; folder stays what you set
sf=$folder; sf_unknown=; sf_found=
if [ -z "$folder" ] && [ -n "$sf_need" ]; then
  case $(uname -s) in
    Darwin) appdata="$HOME/Library/Application Support" ;;
    *) appdata="${XDG_CONFIG_HOME:-$HOME/.config}" ;;
  esac
  sf_nl='
'
  sf_count=0; sf_one=; sf_list=
  for sf_dir in "$appdata"/*/User/globalStorage/virtualvfix.vscode-history-keeper/history \
                "$HOME/.vscode-server/data/User/globalStorage/virtualvfix.vscode-history-keeper/history"; do
    if [ -d "$sf_dir" ]; then
      sf_count=$((sf_count + 1)); sf_one=$sf_dir; sf_list="${sf_list}found: ${sf_dir}${sf_nl}"
    fi
  done
  if [ "$sf_count" -eq 1 ]; then
    sf=$sf_one; sf_found=$sf_one
    printf 'storage folder: %s\n' "$sf"
    printf 'not confirmed: ask the user whether the running VS Code keeps its history there, then set folder to it and run locate again before you write\n'
  else
    sf_unknown=yes
    printf 'the storage folder is unknown (%s found): ask the user which one is active, set folder to it and run locate again\n' "$sf_count"
    printf '%s' "$sf_list"
  fi
fi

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
      hist="$sf/${pname:-project}-$hash"
    fi
    vdir="$hist$sub"
    ;;
  *)
    # a file outside the project: _external, in both modes
    hist="$sf/_external"
    vdir="$hist${file%/*}"
    ;;
esac
if [ -n "$sf_unknown" ]; then hist=; vdir=; fi   # no guess: the writing blocks refuse while store is empty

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

versions() {   # the plain version files of $file, newest first
  for v in "$vdir/$name"_$d14"$ext"; do
    [ -f "$v" ] && printf '%s\n' "$v"
  done | only_versions | LC_ALL=C sort -r
}

source_of() {   # the source file of a version file of a project file, for a name only_versions lets through
  s=$(printf '%s\n' "$1" | sed 's/^\(.*\)_[0-9]\{14\}\(\.[^./]*\)\{0,1\}$/\1\2/')
  printf '%s\n' "${root%/}${s#"$store"}"
}

own_aside() {   # moves the name $1 to the private name do_aside in its folder; 0 when it moved the staged file $2 with the checksum $3, 1 another file, 2 nothing
  # decide only after the move: a rename on one file system is atomic, so a file that takes the name later is never the
  # one you remove
  do_aside="$1.$$.hk-aside"
  if [ -L "$1" ] || [ -e "$do_aside" ] || [ -L "$do_aside" ] || ! mv -- "$1" "$do_aside" 2>/dev/null; then return 2; fi
  if [ ! -L "$do_aside" ] && [ "$do_aside" -ef "$2" ] && [ "$(cksum < "$do_aside")" = "$3" ]; then return 0; fi
  return 1
}

own_back() {   # puts the file own_aside moved from $1 back with link, which fails when another file took the name meanwhile: then it stays aside, and the line says where
  if link "$1.$$.hk-aside" "$1" 2>/dev/null; then
    rm -f -- "$1.$$.hk-aside"
  else
    echo "kept $1.$$.hk-aside: it had the name $1, which another file took meanwhile"
  fi
}

store=$hist          # the real storage root and version folder: a view changes hist and vdir, never these two
store_vdir=$vdir

if [ -z "$sf_unknown" ]; then printf '%s\n' "$vdir"; fi
```

### Reading the archives
The extension writes new versions into zip archives, so most of a file's history is not a plain file you can list. Don't read an archive in place. Extract the months you need into a new folder outside the project, the view, and run the blocks below on it. The extraction gives back the plain layout (Rule 18), so `versions`, `only_versions`, `source_of` and the project-wide `find` blocks run on the view unchanged. Older plain versions stay readable: the view copies them in too.

`zip-tools` picks `unzip`, or `python3` when `unzip` is missing, and defines the helpers below. It ends by printing the store's archives. Rule 19 says why each helper works the way it does.

The blocks need Info-ZIP `unzip`, which macOS and most Linux systems have. Another `unzip`, such as the one in BusyBox, doesn't take the options the blocks use and may not read names the same way. When `zip-tools` picks one, set `zip_tool=python3` right after the block.

| Helper | What it does |
|--------|--------------|
| `zips [MONTH]` | Prints the store's archives, one path per line, byte-sorted. `zips 2026-12` prints that month's archive and its later parts. It lists only names the extension reads: months 01 to 12, and parts from `.2` up, so a folder with such a name is never listed. An archive that is a link is skipped too, as the store skips it (Rule 19) |
| `zip_try CMD [ARGS...]` | Runs a command, and runs it again after 1 second when it fails, up to three more times. Returns the last status |
| `zip_names ZIP [PREFIX [SUFFIX]]` | Prints the entry names of one archive, without folder entries, or only those that start with `PREFIX` and end with `SUFFIX`, matched byte for byte. `unzip` runs in a UTF-8 locale when the system has one. An empty archive (0 bytes) has no names: it prints nothing and returns 0 at once, with no retry. After four failed runs it says so on stderr and returns 1 |
| `zip_versions` | Prints the versions of `$file` in every archive as `ZIP`, a tab and `ENTRY`, newest first. Matches the folder and the name exactly. When an archive can't be listed, it still prints what it found and returns 1 |
| `zip_has ZIP ENTRY` | Tells whether one archive holds exactly the entry `ENTRY`: it returns 0 when it does and 1 when it doesn't, also for an empty archive (0 bytes), which it doesn't read. It never compares printed names. A look-alike that differs in one byte, in a second, or by a `?` or `[` gives 1. After four failed runs it says so on stderr and returns 2 |
| `zip_copies ZIP ENTRY` | Prints how many records of the archive are named exactly `ENTRY`, counted from `zip_names`: 1 for a normal entry, more for a name the archive holds twice. It returns 1 when the names can't be listed |
| `zip_get ZIP ENTRY OUT` | Writes one entry to the file `OUT`, which is a temp file and never a restore target. Checks the size the archive lists, and reads again when it is short. It first counts the entry with `zip_copies`: an entry the archive holds more than once is refused at once (it returns 1, names the entry and the archive on stderr, and doesn't retry or write `OUT`), because the records differ and the store reads only the last (Rule 19) |

<!-- sh: zip-tools -->
```sh
# needs: set, locate
if command -v unzip >/dev/null 2>&1; then
  zip_tool=unzip
elif command -v python3 >/dev/null 2>&1; then
  zip_tool=python3   # python3 -I -c with zipfile: exact names, no patterns
else
  zip_tool=
  echo "no unzip or python3: can't read the archives" >&2
fi

# In the C locale (no LANG or LC_ALL) unzip prints a name outside ASCII as ?? and can't match one, so it runs under a UTF-8 locale
zip_locales=$(locale -a 2>/dev/null | grep -iE '\.utf-?8$')
zip_locale=
for zl in C.UTF-8 C.utf8 en_US.UTF-8; do   # the ones that most systems have, when listed; else the first UTF-8 locale
  if printf '%s\n' "$zip_locales" | grep -Fxq "$zl"; then zip_locale=$zl; break; fi
done
if [ -z "$zip_locale" ]; then zip_locale=$(printf '%s\n' "$zip_locales" | head -n 1); fi

zip_unzip() {   # unzip under that locale; an empty zip_locale leaves the locale as it is
  LC_ALL=$zip_locale unzip "$@"
}

zip_try() {   # runs a command; when it fails, waits 1 second and runs it again, up to three more times
  zt_run=1
  while :; do
    "$@" && return 0
    zt_status=$?
    if [ "$zt_run" -ge 4 ]; then return "$zt_status"; fi
    zt_run=$((zt_run + 1))
    sleep 1
  done
}

zips() {   # the store's archives, one path per line, byte-sorted; zips 2026-12 gives that month's archive and its parts
  # only the names the extension reads: months 01 to 12, parts from .2 up with no leading zero; a folder or a link is never listed
  if [ -z "$store" ]; then return 0; fi   # the storage folder is unknown: there is no store to list
  for zz in "$store"/history-"$1"*.zip; do
    if [ -f "$zz" ] && [ ! -L "$zz" ]; then printf '%s\n' "$zz"; fi
  done | grep -E '/history-[0-9]{4}-(0[1-9]|1[0-2])(\.([2-9]|[1-9][0-9]{1,5}))?\.zip$' | LC_ALL=C sort
}

zip_pattern() {   # the name $1 as an unzip pattern: [ * ? and \ escaped, and a leading - so it isn't read as an option
  printf '%s' "$1" | sed 's/[][*?\\]/\\&/g; s/^-/\\-/'
}

zn_run() {   # one try: the entry names of the archive $1 into the file $2, only those that start with $3 and end with $4
  case $zip_tool in
    unzip)
      if [ -z "$3" ] && [ -z "$4" ]; then
        zip_unzip -Z1 "$1" > "$2"
        return $?
      fi
      zip_unzip -Z1 "$1" "$(zip_pattern "$3")*$(zip_pattern "$4")" > "$2" 2>/dev/null
      zn_status=$?
      if [ "$zn_status" -eq 11 ]; then zn_status=0; fi   # 11: no entry matched, so the list is empty
      return "$zn_status" ;;
    python3)
      python3 -I -c 'import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    sys.stdout.buffer.write("".join(i.filename + "\n" for i in z.infolist() if i.filename.startswith(sys.argv[2]) and i.filename.endswith(sys.argv[3])).encode("utf-8"))' "$1" "$3" "$4" > "$2" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

zip_names() {   # the entry names of the archive $1, one per line, folder entries left out; with $2 and $3 only the names that start with $2 and end with $3
  if [ -f "$1" ] && [ ! -s "$1" ]; then return 0; fi   # a 0-byte archive is an empty one: no tool run, no retry
  zn_file=$(mktemp "${TMPDIR:-/tmp}/hk-names.XXXXXX") || return 1
  if zip_try zn_run "$1" "$zn_file" "$2" "$3"; then   # a failed try leaves nothing in the output: only the run that worked is printed
    grep -v '/$' "$zn_file"
    rm -f -- "$zn_file"
    return 0
  fi
  rm -f -- "$zn_file"
  echo "can't read $1: tried 4 times" >&2
  return 1
}

zip_versions() {   # the versions of $file in the archives, as ZIP<TAB>ENTRY lines, newest first; returns 1 when an archive couldn't be listed
  zv_dir=${store_vdir#"$store"}   # the folder of the entries: empty at the root, else /src
  zv_dir=${zv_dir#/}
  zv_head=${zv_dir:+$zv_dir/}${name}_   # every entry of $file starts with this, then 14 digits and the extension
  zv_bad=$(mktemp "${TMPDIR:-/tmp}/hk-bad.XXXXXX") || return 1   # a pipeline runs in subshells, so a failure is carried out in this file
  zips | while IFS= read -r zv_zip; do
    # zip_names keeps only the names that start with the head and end with the extension, both matched byte for byte. Some
    # unzip builds print a byte they can't show (in UTF-8 names, one of 0x80 to 0x9F) as ?, so awk reads only the length, the
    # digits and the extension (high bytes as ?) of a line, and the entry is built from the head
    { zip_names "$zv_zip" "$zv_head" "$ext" || echo bad > "$zv_bad"; } | only_versions | LC_ALL=C HK_ZIP="$zv_zip" HK_HEAD="$zv_head" HK_EXT="$ext" awk '
      BEGIN {
        zip = ENVIRON["HK_ZIP"]; head = ENVIRON["HK_HEAD"]; ext = ENVIRON["HK_EXT"]; n = length(head)
        gsub(/[^\001-\177]/, "?", ext)
      }
      {
        if (length($0) != n + 14 + length(ext)) next
        stamp = substr($0, n + 1, 14)
        if (stamp ~ /[^0-9]/) next
        tail = substr($0, n + 15)
        gsub(/[^\001-\177]/, "?", tail)
        if (tail != ext) next
        print stamp "\t" zip "\t" head stamp ENVIRON["HK_EXT"]
      }'
  done | LC_ALL=C sort -r | cut -f2-
  zv_status=0
  if [ -s "$zv_bad" ]; then zv_status=1; fi
  rm -f -- "$zv_bad"
  return "$zv_status"
}

zh_run() {   # one try: sets zh_found to yes or no; fails when the archive $1 couldn't be read
  zh_found=no
  case $zip_tool in
    unzip)   # the escaped name selects the entry byte for byte, whatever unzip prints; exit 11 means no entry matched
      zip_unzip -Z1 "$1" "$(zip_pattern "$2")" > /dev/null 2>&1 ;;
    python3)
      python3 -I -c 'import sys, zipfile; sys.exit(0 if sys.argv[2] in zipfile.ZipFile(sys.argv[1]).namelist() else 11)' "$1" "$2" > /dev/null 2>&1 ;;
    *) return 1 ;;
  esac
  zh_status=$?
  case $zh_status in
    0) zh_found=yes ;;
    11) ;;
    *) return 1 ;;
  esac
}

zip_has() {   # 0 when the archive $1 holds exactly the entry $2, 1 when it doesn't, 2 when it can't be read
  if [ -f "$1" ] && [ ! -s "$1" ]; then return 1; fi   # a 0-byte archive is an empty one: no tool run, no retry
  if zip_try zh_run "$1" "$2"; then
    if [ "$zh_found" = yes ]; then return 0; fi
    return 1
  fi
  echo "can't read $1: tried 4 times" >&2
  return 2
}

zg_once() {   # one try: the entry $2 of the archive $1 into the file $3, then a check of its size
  case $zip_tool in
    unzip)
      zg_pat=$(zip_pattern "$2")   # unzip reads names as patterns
      zip_unzip -p "$1" "$zg_pat" > "$3" || return 1
      # the size the archive lists is in the last line of unzip -l: the total, a count and "file"
      zg_want=$(zip_unzip -l "$1" "$zg_pat" | awk '$1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && $3 ~ /^files?$/ { print $1 }')
      [ -n "$zg_want" ] && [ "$(wc -c < "$3" | tr -d ' ')" = "$zg_want" ]
      ;;
    python3)
      python3 -I -c 'import os, shutil, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    info = z.getinfo(sys.argv[2])
    with z.open(info) as src, open(sys.argv[3], "wb") as dst:
        shutil.copyfileobj(src, dst)
if os.path.getsize(sys.argv[3]) != info.file_size:
    sys.exit(1)' "$1" "$2" "$3" 2>/dev/null
      ;;
    *) return 1 ;;
  esac
}

zip_copies() {   # prints how many records of the archive $1 are named exactly $2; fails when the names can't be listed
  # zip_names keeps the names that start with the entry, so one of the entry's own length is the entry, however unzip prints it
  zc_names=$(zip_names "$1" "$2") || return 1   # zip_names says on stderr why it can't list
  zc_len=$(printf '%s' "$2" | wc -c | tr -d ' ')
  printf '%s\n' "$zc_names" | LC_ALL=C awk -v n="$zc_len" 'length($0) == n { c++ } END { print c + 0 }'
}

zip_get() {   # writes the entry $2 of the archive $1 into the file $3, and reads again when the read fails or comes up short
  # an entry the archive holds twice is refused before any read: the store reads the last record, a tool may stream both or keep the first
  zg_count=$(zip_copies "$1" "$2") || return 1
  if [ "$zg_count" -gt 1 ]; then
    echo "$1 holds $2 more than once: not read" >&2
    return 1
  fi
  if zip_try zg_once "$1" "$2" "$3"; then return 0; fi
  echo "can't read $2 from $1: tried 4 times" >&2
  return 1
}

zips
```

The `view` block builds the view. Its first line is the one you edit: `*` extracts every month, and a month like `2026-12` extracts only that archive and its later parts. The block then does five things:

1. It makes the view with `mktemp -d` under `$TMPDIR` (or `/tmp`), outside the project. When that folder is the project root, the store, or inside either, it removes the folder and prints `the view would be inside the project or the storage root: set TMPDIR to a folder outside them. No view made.` It compares the real paths too, so a link or a doubled `/` doesn't hide where the folder is. It leaves `view`, `hist` and `vdir` as they were, so a view you built before stays open, and with no view the blocks below read only the plain files of the store. Otherwise it extracts each archive, on each try, into a folder of its own, deletes everything there that is not a regular file or a folder (links above all), and moves each file into the view only where the name is free. The folder of the try is removed afterwards, so a try that failed half way leaves nothing behind, and nothing is written outside the view. An empty archive (0 bytes) is skipped. An archive that still fails after four tries is named on stderr, and the view goes on without it. In each try it also lists the archive's names, before it copies anything. A name that one archive holds in two records stays out of the view, whichever archive a copy came from, and the block prints `twice: <ZIP><TAB><ENTRY>` for it (Rule 19).
2. It copies the plain versions of the storage root into the view, each with its sidecar, where the name is free. A name that an archive holds twice stays free: no plain version fills its place. When a plain version and an archive entry have the same name and the same bytes, you get one file. When the bytes differ, it prints `differs: <the plain path>` and keeps the archived one in the view. Read both.
3. It prints `case: <ZIP><TAB><ENTRY>` for every entry whose path differs from another entry's only by case. On a case-insensitive disk (the macOS and Windows default) only one of them lands in the view. Get the others with `zip_get "$ZIP" "$ENTRY" "$out"` with the values from the line.
4. It sets `hist` to the view and `vdir` to the file's folder in it. `store` and `store_vdir` still hold the real ones.
5. It prints the new `vdir` as its last line.

<!-- sh: view -->
```sh
# needs: set, locate, zip-tools
months='*'   # or one month, like 2026-12
view_extract() {   # one try: every entry of the archive $1 into the new folder $2, never over a file that is there
  case $zip_tool in
    unzip) zip_unzip -q -n "$1" -d "$2" ;;
    python3)
      python3 -I -c 'import os, shutil, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    for info in z.infolist():
        parts = info.filename.split("/")
        if info.filename.endswith("/") or "" in parts or "." in parts or ".." in parts:
            continue
        # only regular files: a link entry (Unix mode in the high half of external_attr) is never written
        if ((info.external_attr >> 16) & 0o170000) not in (0, 0o100000):
            continue
        target = os.path.join(sys.argv[2], *parts)
        if os.path.lexists(target):
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with z.open(info) as src, open(target, "wb") as dst:
            shutil.copyfileobj(src, dst)' "$1" "$2" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

view_norm() {   # the path $1 as text, with a doubled or trailing / dropped
  printf '%s' "$1" | sed 's|//*|/|g; s|/$||'
}

view_real() {   # the real path of the folder $1, with links resolved; its text when it can't be entered, as for a folder that isn't there yet
  { (cd -- "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"; } | sed 's|//*|/|g; s|/$||'
}

view_inside() {   # 0 when the folder $1 is the project root, the storage root, or inside either: by its text and by its real path
  for vi_v in "$(view_norm "$1")" "$(view_real "$1")"; do
    for vi_b in "$(view_norm "$root")" "$(view_real "$root")" "$(view_norm "$store")" "$(view_real "$store")"; do
      case "$vi_v/" in "$vi_b"/*) return 0 ;; esac
    done
  done
  return 1
}

view_keep() {   # the files of the extracted folder $1 go into the view, only where the name is free
  chmod -R u+rwX "$1" 2>/dev/null   # a folder of mode 0555 or a file of mode 0000 in the archive would stop the pruning and the copy
  find "$1" ! -type f ! -type d -exec rm -f -- {} +   # links and other special files are deleted, never followed
  find "$1" -type f | while IFS= read -r vk_file; do
    vk_to="$view/${vk_file#"$1"/}"
    if [ -e "$vk_to" ] || [ -L "$vk_to" ]; then rm -f -- "$vk_file"; fi   # the name is taken: the first one stays
  done
  cp -R "$1"/. "$view"/
}

view_twice_names() {   # one try: ZIP<TAB>ENTRY for every name the archive $1 holds in more than one record; fails when it can't list the names
  vt_file=$(mktemp "${TMPDIR:-/tmp}/hk-names.XXXXXX") || return 1
  if zn_run "$1" "$vt_file" '' ''; then
    grep -v '/$' "$vt_file" | LC_ALL=C sort | uniq -d | HK_ZIP="$1" awk '{ print ENVIRON["HK_ZIP"] "\t" $0 }'
    vt_status=0
  else
    vt_status=1
  fi
  rm -f -- "$vt_file"
  return "$vt_status"
}

view_pull() {   # one try for the archive $1, in a folder of its own: a try that fails half way leaves nothing in the view
  vp_dir=$(mktemp -d "${TMPDIR:-/tmp}/hk-try.XXXXXX") || return 1
  # the names the archive holds twice are noted before anything is copied: a listing that fails fails the try
  if view_extract "$1" "$vp_dir" </dev/null && view_twice_names "$1" >> "$view_twice" && view_keep "$vp_dir"; then vp_status=0; else vp_status=1; fi
  chmod -R u+rwX "$vp_dir" 2>/dev/null   # a try that failed half way may hold a folder the removal can't enter
  rm -rf -- "$vp_dir"
  return "$vp_status"
}

view_before=$view   # a view that is already there stays when this one is refused
if [ -n "$store" ]; then view=$(mktemp -d "${TMPDIR:-/tmp}/hk-view.XXXXXX"); else view=; fi   # no store, no view folder
if [ -z "$store" ]; then
  view=$view_before
  echo 'the storage folder is unknown: ask the user for it, set folder to it and run locate again. No view made.'
elif [ ! -d "$view" ]; then
  view=$view_before
  echo "can't make a folder for the view" >&2
elif view_inside "$view"; then   # a view in the project or the store would be read as history
  rm -rf -- "$view"
  view=$view_before
  echo 'the view would be inside the project or the storage root: set TMPDIR to a folder outside them. No view made.'
else
  case $months in '*') vm= ;; *) vm=$months ;; esac
  view_twice=$(mktemp "${TMPDIR:-/tmp}/hk-names.XXXXXX")   # the names an archive holds twice, as ZIP<TAB>ENTRY lines

  # 1. the archives of the months; a 0-byte archive is an empty one
  zips "$vm" | while IFS= read -r z; do
    if [ ! -s "$z" ]; then continue; fi
    if ! zip_try view_pull "$z"; then
      echo "can't read $z: tried 4 times" >&2
    fi
  done

  # a name an archive holds twice is out of the view, whichever archive put a copy there, and prints a twice: line
  cut -f2- "$view_twice" | while IFS= read -r t; do
    case "/$t/" in */../*|*/./*|*//*) continue ;; esac   # a name that can't have been extracted is not removed
    rm -f -- "$view/$t"
  done
  LC_ALL=C sort -u "$view_twice" | sed 's/^/twice: /'
  view_nl='
'
  view_skip="$view_nl$(cut -f2- "$view_twice")$view_nl"   # one name per line, with a newline on both sides
  rm -f -- "$view_twice"

  # 2. the plain versions, where the name is free; not where an archive holds the name twice
  find "$store" -maxdepth 65 -type f -name "*_$d14*" 2>/dev/null | only_versions | while IFS= read -r p; do
    pr=${p#"$store"/}
    case $view_skip in *"$view_nl$pr$view_nl"*) continue ;; esac
    t="$view/$pr"
    if [ ! -e "$t" ]; then
      mkdir -p "${t%/*}"
      cp -- "$p" "$t"
      if [ -f "$p.meta.json" ] && [ ! -e "$t.meta.json" ]; then cp -- "$p.meta.json" "$t.meta.json"; fi
    elif ! cmp -s "$p" "$t"; then
      echo "differs: $p"
    fi
  done

  # 3. names that differ only by case
  zips "$vm" | while IFS= read -r z; do
    zip_names "$z" 2>/dev/null | HK_ZIP="$z" awk '{ print ENVIRON["HK_ZIP"] "\t" $0 }'
  done | LC_ALL=C awk -F '\t' '
    { n++; zipof[n] = $1; entry[n] = $2; key[n] = tolower($2); if (!($2 in seen)) { seen[$2] = 1; names[key[n]]++ } }
    END { for (i = 1; i <= n; i++) if (names[key[i]] > 1) printf "case: %s\t%s\n", zipof[i], entry[i] }'

  hist=$view
  vdir="$view${store_vdir#"$store"}"
  printf '%s\n' "$vdir"
fi
```

Run `view-drop` when you are done reading, and before you write anything. It deletes the view (only a folder named `hk-view.*`), puts `hist` and `vdir` back to the store and empties `view`. The writing blocks (`checkpoint`, `example`, `deleted-restore` and `cleanup`) refuse while `hist` or `vdir` points into the view: they print `hist or vdir points into the view: run view-drop first. Nothing written.` and write nothing.

<!-- sh: view-drop -->
```sh
# needs: view
case ${view##*/} in
  hk-view.*) rm -rf -- "$view" ;;
esac
hist=$store
vdir=$store_vdir
view=
```

What each task uses, by system. On macOS and Linux the blocks do it. On Windows you do the same by hand (Rule 16):

| Task | macOS | Linux | Windows |
|------|-------|-------|---------|
| List the archives | `zips` | `zips` | `Get-ChildItem $hist -Filter 'history-*.zip'` |
| List a file's versions | `zip_versions`: `unzip -Z1`, then an exact `awk` match | `zip_versions`. Without `unzip` it uses `python3` | `tar -tf $zip` (Windows 10 1803 and later ship `tar.exe`) |
| Get one version | `zip_get`: `unzip -p`, then a size check | `zip_get`, or `python3 -I -c` with `zipfile` | `tar -xf $zip -C $tmp $entry` |
| Search, to recover lost code | `view`, then `recover-project` or `grep -rl` | `view`, then `recover-project` or `grep -rl` | `tar -xf $zip -C $tmp`, then `Select-String` |
| Diff a version with the file | `diff -u -L OLD -L NEW OLD NEW` | `diff -u -L OLD -L NEW OLD NEW` | `git diff --no-index` |
| Deleted files | `deleted`: `zip_names` of every month, then `source_of` and `test -e` | `deleted` | `tar -tf`, then `Test-Path` |
| Restore a deleted file | `deleted-restore`: a temp file next to the target, then `link` | `deleted-restore` | `tar -xf` into a temp folder, then `New-Item -ItemType HardLink`, or a copy that refuses to overwrite |

### 1. Recover lost code
Use it when the user says "it worked yesterday", or a function or a block is gone and git doesn't have it, because it was never committed. The history has the versions the user saved that the limits kept (see Settings), so you can find the last one that had the code. The oldest versions may be gone, and a file in the built-in exclude list gets no automatic history, so look for older versions of it before you give up.

1. Set the variables, find the folder and build the view: the blocks `set`, `locate`, `zip-tools` and `view` above. Leave `months` at `*` to read every month, or name the month when you know when the code was lost.
2. List the versions of the file, newest first. They come from the archives and the plain files. Only when the folder has none, check whether the file is excluded: by the built-in list, by `historyKeeper.exclude` or by the dot rule. Exclusion stops new versions only, so a file that is excluded has none when it never had any. Then search the project's other history folders (step 4), or tell the user.
3. Find the newest version that contains the missing text.
4. When you don't know which file held it, search every version in the project.
5. Diff that version, the newest one that contains the text, with the current file, and read the difference. When no version contains the text, there is nothing to diff.
6. Bring back only what is needed: edit the current file and paste the missing part. Replace the whole file with that same version only when the user asks. Then run `view-drop` and write a checkpoint of the current content first (scenario 3), so the replacement can be undone. Build the view again, run the recover block again and then the replace block.
7. Tell the user which version you used, by its time. Run `view-drop`.

Steps 2, 3 and 5. The block sets `v` to the newest version that contains the text, and leaves it empty when none does:

<!-- sh: recover -->
```sh
# needs: set, locate, zip-tools, view
text='parseConfig'                       # the code you are looking for
versions                                 # step 2: every version, newest first
matches=$(versions | while IFS= read -r v; do   # step 3: the versions that contain the text, newest first
  grep -qF -e "$text" "$v" && printf '%s\n' "$v"
done)
if [ -n "$matches" ]; then printf '%s\n' "$matches"; fi
v=$(printf '%s\n' "$matches" | sed -n 1p)       # the newest of them; sed -n 2p is the one before it
# step 5. -L puts each path in the header as it is, with no quotes or time on any system. Exit status 1 only means "they differ"
if [ -n "$v" ]; then diff -u -L "$v" -L "$file" "$v" "$file"; fi
```

Step 4, over the project's whole history. It lists the versions that contain the text, and skips sidecars, temp files, `project.json` and every other file the extension doesn't read as a version:

<!-- sh: recover-project -->
```sh
# needs: set, locate, zip-tools, view
text='parseConfig'
find "$hist" -maxdepth 65 -type f -name "*_$d14*" | only_versions | while IFS= read -r v; do   # the extension reads folders at most 64 levels deep
  grep -qF -e "$text" "$v" && printf '%s\n' "$v"
done
```

To replace the whole file with the version `v` (step 6, only when asked, after a checkpoint):

<!-- sh: recover-replace -->
```sh
# needs: set, locate, zip-tools, view, and v from the block above
if [ -f "$v" ]; then cp -- "$v" "$file"; else echo "no version found, nothing copied"; fi
```

### 2. See recent changes
Use it before you debug something that "just broke". The versions saved today show what the user changed and when, which is often faster than reading the code.

1. Set the variables and find the folder. Build the view of the current month: in the `view` block, change the first line to `months=$(date +%Y-%m)`. Today's versions are in this month's archive or still plain files, and the view copies every plain file.
2. List the versions saved today across the project, newest first. A version made by a change on disk counts too. Files outside the project are under `<storage folder>/_external`: set `file` to the outside file and run `locate`, which finds the folder.
3. For a file of interest, run `view-drop`, set `file` to it, run `locate` and `view` again, and diff each version with the one before it. The newest version against the current file shows what is not saved yet.
4. Read the diffs from the newest. Tell the user what changed and at what time. Run `view-drop`.

Steps 2 and 3:

<!-- sh: recent -->
```sh
# needs: set, locate, zip-tools, view
today=$(date +%Y%m%d)
find "$hist" -maxdepth 65 -type f -name "*_$d14*" |
  sed -n 's/^.*_\('"$today"'[0-9]\{6\}\)\(\.[^./]*\)\{0,1\}$/\1 &/p' |
  LC_ALL=C sort -r |
  cut -d' ' -f2- |
  only_versions   # only names the extension reads

# one file: each version against the one before it, newest pair first
versions | { prev=; while IFS= read -r v; do
  if [ -n "$prev" ]; then diff -u -L "$v" -L "$prev" "$v" "$prev"; fi   # -L: the paths as they are
  prev=$v
done; }
```

### 3. Checkpoint before a risky edit
Use it before a refactor, a migration, a mass rename or any edit you may have to take back. A checkpoint is a copy of the file in the history, with a note that says why. When the user wants the change undone, the checkpoint is one Restore away, and they don't need git. A checkpoint is a version like any other, so the limits can remove it later, the oldest first by default (see Settings). Don't plan on it staying for long.

1. Set the variables and find the folder, once for each file you will touch, and run `zip-tools`. When a view is still there, run `view-drop` first: the block refuses to write inside it.
2. Skip a file that is bigger than `historyKeeper.maxFileSizeMB`, a file inside a history folder, and a file that holds secrets, like `.env` or a key, unless the user asks. A copy goes into the history folder, which may not be ignored by git.
3. Write the note: one short line that says why, with no double quotes or backslashes. The extension cuts a note to its first 1,000 characters when it reads it, so keep it far shorter.
4. Write the sidecar, then the version, each to a temp name that ends in `.hk-tmp`, and put them into place with `link SRC DST`. It takes the two absolute paths and fails when anything has the name, a folder included, and it never writes into a folder. The sidecar goes first (Rule 10). Before the `link`, look for the name in the month's archive too, because `link` can't see it (Rule 8). When the name was taken, in the folder or in the archive, or a link was refused, start again at the next second. When an archive still can't be listed after four tries, the block writes nothing and prints `can't read <ZIP>, no checkpoint written: <file>`. The example block does the same, and tries its listing four times, with a second between the tries. When `store` is empty, because `locate` couldn't tell the storage folder, the block writes nothing and says so (Rule 5). The block sets `vsum` to the checksum of the staged version before it links it, and keeps the two staged files, which are the same files as the pair: `cleanup` needs all three (Rule 13), and `checkpoint-keep` removes the staged files when you keep the checkpoint.
5. Check that the version and its `.meta.json` are both there, in the folder, or in the month's archive. Right after the block they are in the folder, and it lists them. Once the extension has moved the pair into the archive (Rule 10), look for both names in the output of `zip_names`.
6. Do your edit. Tell the user which files you checkpointed, and what the note says. The History view shows each one with a bookmark icon in purple.
7. To undo, the user runs History: Restore Version... on the checkpoint. You can copy the checkpoint back over the file with `cp` yourself, as in scenario 1, when the user asks. When it is in an archive, read it through the view.

<!-- sh: checkpoint -->
```sh
# needs: set, locate, zip-tools
note='Before splitting parse()'   # step 3
limit_mb=5                        # historyKeeper.maxFileSizeMB, 0 means no limit, 0.5 works too
vname=; vsum=                     # set when the checkpoint is in place; cleanup needs both
inview=
if [ -n "$view" ]; then
  for h in "$hist" "$vdir"; do case "$h/" in "$view"/*) inview=yes ;; esac; done
fi
size=$(wc -c < "$file")
if [ -n "$inview" ]; then
  echo 'hist or vdir points into the view: run view-drop first. Nothing written.'
elif [ -z "$store" ]; then
  echo "the storage folder is unknown, no checkpoint written: $file. Ask the user for it, set folder to it and run locate again."
elif [ -n "$sf_found" ]; then
  echo "the storage folder is not confirmed, no checkpoint written: $file. Ask the user whether VS Code keeps its history in $sf_found, set folder to it and run locate again."
elif awk -v m="$limit_mb" -v s="$size" 'BEGIN { exit !(m > 0 && s > m * 1048576) }'; then
  echo "bigger than maxFileSizeMB, no checkpoint: $file"
else
  meta=$(printf '{\n  "kind": "checkpoint",\n  "note": "%s",\n  "source": "agent"\n}' "$note")
  vrel=${vdir#"$store"}; vrel=${vrel#/}   # the folder of the entry in the archive: empty at the root
  unreadable=
  for try in 1 2 3 4 5; do
    stamp=$(date +%Y%m%d%H%M%S)   # local time, as the extension reads it
    vname="${name}_${stamp}${ext}"
    ym=${stamp%????????}; month="${ym%??}-${ym#????}"
    # Rule 8: link can't see the month's archive, so look for the name there first
    state=$(zips "$month" | while IFS= read -r z; do
      if zip_has "$z" "${vrel:+$vrel/}$vname"; then has=0; else has=$?; fi   # a status of 1 or 2 must not stop a shell that has set -e
      if [ "$has" -eq 0 ]; then echo taken; break; fi
      if [ "$has" -eq 2 ]; then echo "unreadable $z"; break; fi
    done)
    case $state in
      taken) vname=; sleep 1; continue ;;   # the next second gives a new name
      unreadable\ *) unreadable=${state#unreadable }; vname=; echo "can't read $unreadable, no checkpoint written: $file"; break ;;
    esac
    mkdir -p "$vdir"
    stmp="$vdir/$vname.meta.json.$$.hk-tmp"
    vtmp="$vdir/$vname.$$.hk-tmp"
    # link fails when anything has the name, a folder included, so it never replaces a file of the user or writes into a folder.
    # vsum is the checksum of the staged copy, taken before the version is public: cleanup deletes the version only while it
    # still has these bytes
    if printf '%s\n' "$meta" > "$stmp" && cp -- "$file" "$vtmp" && vsum=$(cksum < "$vtmp") && [ ! -e "$vdir/$vname" ] &&
       link "$stmp" "$vdir/$vname.meta.json" 2>/dev/null; then
      if link "$vtmp" "$vdir/$vname" 2>/dev/null; then
        break   # keep stmp and vtmp: they are the same files as the pair, and cleanup or checkpoint-keep removes them
      fi
      # the version name was taken in between: take your sidecar back, only while it is still your file with your text;
      # own_aside moves it aside before you decide, so a sidecar that took the name meanwhile is put back, never removed
      if own_aside "$vdir/$vname.meta.json" "$stmp" "$(printf '%s\n' "$meta" | cksum)"; then
        rm -f -- "$do_aside"
      elif [ "$?" -eq 1 ]; then
        own_back "$vdir/$vname.meta.json"
      fi
    fi
    rm -f -- "$stmp" "$vtmp"
    vname=; vsum=
    sleep 1                         # the next second gives a new name
  done
  if [ -n "$vname" ]; then ls -1 "$vdir" | grep -v '\.hk-tmp$'; elif [ -z "$unreadable" ]; then echo "no checkpoint written: $file"; fi
fi
```

When you keep the checkpoint, run `checkpoint-keep` in the same shell once you are done with it. It removes the two staged files, which hold the same bytes as the pair, and leaves the pair. To delete the checkpoint instead, run `cleanup` (Rule 13), which removes them too.

<!-- sh: checkpoint-keep -->
```sh
# needs: stmp and vtmp from the checkpoint block
for t in "$stmp" "$vtmp"; do if [ -n "$t" ]; then rm -f -- "$t"; fi; done   # your staged files only: the pair keeps its names
stmp=; vtmp=
```

### 4. Your edits get history
Use it when you edit files on disk, outside VS Code's own save. While the project is open in a VS Code window, History Keeper watches its folders. About 3 seconds after the last change to a file, it keeps a version of kind `disk` ("Changed on disk", a pencil icon). On a slow or busy machine it can take longer: it waits 3 seconds from the moment it hears of the change, and waits more while related events keep arriving. The user can review and undo your edits per file, without git. A file outside the workspace folders is watched too, while it is open in a tab or got a version in that window, and when `historyKeeper.watchOutsideFiles` is on (the default). Not every file gets a version. Build output, dependencies and the other files of the built-in exclude list get none. While `historyKeeper.excludeDotFiles` is on (the default), your edits to dot files get no history, unless `historyKeeper.includeDotFiles` lists them. An exception covers every file under it: `.github/.env` gets history under the default `**/.github/**` exception, though `.env` stays out. With `historyKeeper.excludeDotFiles` off, dot files follow the same rules as any other file: `historyKeeper.enabled`, `historyKeeper.exclude` and `historyKeeper.captureExternalChanges` still apply, and a file in a storage folder still gets no history. `historyKeeper.exclude` is checked first and wins: a file it matches gets none, even when `historyKeeper.includeDotFiles` lists it (Rule 12).

1. Read `historyKeeper.captureExternalChanges`, `historyKeeper.excludeDotFiles` and `historyKeeper.includeDotFiles` (Rule 2). `tracked` is the default: it keeps changes to files that already have history or are open in an editor. `all` keeps every file. `off` keeps nothing.
2. With `tracked`, a file the user never saved or opened has no history yet. Write a checkpoint of it first (scenario 3). The checkpoint gives it history, and your edit is then kept as a `disk` version. This doesn't work for a file that `historyKeeper.exclude` matches, or, while `historyKeeper.excludeDotFiles` is on, for a dot file that `historyKeeper.includeDotFiles` doesn't list: the checkpoint is kept, but your later edits to the file get no version. Tell the user, and write a checkpoint of such a file only when the user asks (Rule 12).
3. Edit the files. A file you edit gets its version about 3 seconds later. A version is kept only when the content differs from the newest version, and a change that equals it is never kept. `historyKeeper.mergeWindow` (5 seconds by default) limits how many versions one file gets: its first change is kept at once and opens a window of that many seconds, the changes inside the window are not written, and the last of them is kept when the window ends, under the time it was made. So many edits of one file in a short time give its first state and its end state, not every step. To keep a state in between, write a checkpoint of it (scenario 3), which is always written at once, or ask the user to set `mergeWindow` to `0`, which keeps every change. Edits that are `mergeWindow` seconds or more apart usually each get a version.
4. Don't change more than 20 files of one workspace folder within 3 seconds. A burst like that, a branch switch or an install, is skipped. Bursts are counted per workspace folder: a build in another folder doesn't drop your edits. A workspace folder inside another one counts with the outer folder. The extension judges a burst by the files' change times as well as by when the events arrive, so a burst still counts when its events reach the extension late or spread out. Files with old change times, as an archive gives them, count by when they arrive too. For a big edit, write checkpoints first (scenario 3) and work in batches.
5. Wait about 4 seconds after your last write, and up to `mergeWindow` seconds more when you changed the file several times within a window, because its end state is kept at the end of the window. Then build the view of the current month (`months=$(date +%Y-%m)` in the `view` block, after `view-drop` when a view is there) and look at the newest version of a file you changed. Its sidecar says `"kind": "disk"`. When there is none yet, wait a few seconds more, build the view again and look again, because a slow machine can keep the version later. Don't rely on a `disk` version before that. Without a VS Code window that has the project open, nothing is captured. Then tell the user, and rely on a checkpoint.
6. A `disk` version has no `source`: the extension can't tell who wrote the file. Don't treat it as yours, and don't delete it (Rule 13).

Step 5, on the view of the current month, built after the wait:

<!-- sh: disk-check -->
```sh
# needs: set, locate, zip-tools, view, built after the wait for the current month
v=$(versions | sed -n 1p)
printf '%s\n' "$v"
cat "$v.meta.json" 2>/dev/null || echo '{ "kind": "save" }'
if diff -u -L "$v" -L "$file" "$v" "$file"; then echo 'the newest version equals the file'; fi   # -L: the paths as they are
```

One limit for a file outside the workspace folders. On Linux and macOS a backslash is part of a file name. Such a file whose name has a backslash gets history when the user saves it in VS Code, but your edits to it on disk get no `disk` version, because VS Code's file watcher doesn't report them. Tell the user, and don't rely on a `disk` version of that file. Windows is not affected, because a name can't hold a backslash there.

### 5. Bring back a deleted file
Use it when a file is gone, deleted by a command, a branch switch or a mistake, and its content isn't in git. The history of a deleted file stays, so the newest version is its last saved content.

1. Set the variables and find the folder, and run `zip-tools`. This scenario needs no view. When one is still there, run `view-drop`.
2. List the files that have history but no source. The block reads the entry names of every archive and the plain files, and extracts nothing. A `can't read` line on stderr means an archive couldn't be listed, so the list may be missing files: run the block again a little later. This works for files inside the project. A file outside it has its history under `<storage folder>/_external`: set `file` to the outside file and run `locate`, which finds the folder.
3. Pick the file. Ask the user when several look right.
4. Set `file` to the deleted file's path, and find the folder again. The newest version is the last content, whether it sits in an archive or in a plain file.
5. Recreate the file from it. The block writes the version to a temp file next to the target (`<file>.<pid>.hk-tmp`), checks that it has the size of the version, puts it into place with `link SRC DST`, which fails when anything has the name, a folder included, and never writes into a folder, and deletes the temp file. It never writes the target itself, so a read that fails half way leaves no partial file. Create the folder first when it is gone too. The block restores nothing, and says so, when the file exists or has no version, or when `store` is empty because `locate` couldn't tell the storage folder (Rule 5). It also restores nothing when an archive can't be read, because that archive may hold a newer version: it prints `can't read every archive, nothing restored: <file>`. It restores nothing either when the newest version is a name its archive holds twice (Rule 19): ask the user. That holds also for a file that another process or the user creates between the check and the link, which the block never replaces.
6. Tell the user which file you brought back, and which version you used, by its time. The History view lists the file again, without "deleted".

Steps 2, 4 and 5:

<!-- sh: deleted -->
```sh
# needs: set, locate, zip-tools
{
  find "$store" -maxdepth 65 -type f -name "*_$d14*"   # the plain versions
  zips | while IFS= read -r z; do   # the entry names of every month, put under the store as an extraction would
    zip_names "$z" | HK_STORE="$store" awk '{ print ENVIRON["HK_STORE"] "/" $0 }'
  done
} | only_versions | while IFS= read -r v; do   # sidecars, temp files and other names drop out
  s=$(source_of "$v")
  [ -e "$s" ] || printf '%s\n' "$s"
done | LC_ALL=C sort -u
```

<!-- sh: deleted-restore -->
```sh
# needs: set, locate, zip-tools, with file set to the deleted file's path and the locate block run again
inview=
if [ -n "$view" ]; then
  for h in "$hist" "$vdir"; do case "$h/" in "$view"/*) inview=yes ;; esac; done
fi
if [ -n "$inview" ]; then
  echo 'hist or vdir points into the view: run view-drop first. Nothing written.'
elif [ -z "$store" ]; then
  echo "the storage folder is unknown, nothing restored: $file. Ask the user for it, set folder to it and run locate again."
elif [ -n "$sf_found" ]; then
  echo "the storage folder is not confirmed, nothing restored: $file. Ask the user whether VS Code keeps its history in $sf_found, set folder to it and run locate again."
elif [ -e "$file" ] || [ -L "$file" ]; then
  echo "the file exists, nothing restored: $file"
else
  tab=$(printf '\t')
  newest=$(versions | sed -n 1p)      # the newest plain version
  zfail=
  zall=$(zip_versions) || zfail=yes   # an archive that can't be listed may hold a newer version
  zline=$(printf '%s\n' "$zall" | sed -n 1p)   # the newest archived one: ZIP, a tab, ENTRY
  if [ -n "$zfail" ]; then
    echo "can't read every archive, nothing restored: $file"
  elif [ -z "$newest" ] && [ -z "$zline" ]; then
    echo "no version found, nothing restored: $file"
  else
    pstamp=0; zstamp=0                # the 14 digits of each name
    if [ -n "$newest" ]; then pstamp=${newest##*/}; pstamp=${pstamp#"${name}_"}; pstamp=${pstamp%"$ext"}; fi
    if [ -n "$zline" ]; then
      zzip=${zline%%"$tab"*}; zentry=${zline#*"$tab"}
      zstamp=${zentry##*/}; zstamp=${zstamp#"${name}_"}; zstamp=${zstamp%"$ext"}
    fi
    zcopies=1                         # how many records the archive holds of a name that a plain version ties with
    if [ -n "$newest" ] && [ -n "$zline" ] && [ "$pstamp" -eq "$zstamp" ]; then
      zcopies=$(zip_copies "$zzip" "$zentry") || zcopies=0
    fi
    if [ "$zcopies" -ne 1 ]; then
      echo "the archive holds $zentry more than once or can't be listed, nothing restored: $file"
    else
      tmp="$file.$$.hk-tmp"           # next to the target, so the link stays on one disk; both paths are absolute
      mkdir -p "${file%/*}/"
      if [ -n "$newest" ] && [ "$pstamp" -ge "$zstamp" ]; then   # a plain version wins a tie
        cp -- "$newest" "$tmp" && [ "$(wc -c < "$newest" | tr -d ' ')" = "$(wc -c < "$tmp" | tr -d ' ')" ]
      else
        zip_get "$zzip" "$zentry" "$tmp"
      fi
      got=$?
      if [ "$got" -ne 0 ]; then
        echo "can't read the version, nothing restored: $file"
      elif ! link "$tmp" "$file" 2>/dev/null; then   # link fails when anything, a folder too, has appeared at the name since the check
        echo "the file exists or can't be written, nothing restored: $file"
      fi
      rm -f -- "$tmp"
    fi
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

   The default path depends on the VS Code build and on its user data folder. A build with another name, like Insiders, uses its own name in place of `Code`. A custom user data folder or a remote server keeps the extension's storage elsewhere, for a server under `~/.vscode-server/data`. So confirm which one is active before you trust the table. The `locate` block looks for `*/User/globalStorage/virtualvfix.vscode-history-keeper/history` in the system's app-data folder and for the server's folder, and uses a storage folder only when exactly one exists, and then only for reading: it prints `not confirmed:`, and the writing blocks write nothing until `folder` is set to it. When none exists, or more than one does, the folder is unknown: `locate` says so and leaves `hist`, `vdir` and `store` empty, and the writing blocks write nothing. Ask the user which folder the running VS Code uses, set `folder` to it and run `locate` again. Don't pick one yourself. A `folder` counts as confirmed only when the user gave it, or when you read it from `historyKeeper.storage.folder` in their settings file; a path you guessed doesn't count.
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
8. A version of the same name is replaced by the next save in the same second, whatever its kind. Never write a name that exists, because that replaces the user's version. A name can exist in the folder or in the month's archive. `link` fails for the first, a folder included, and can't see the second, so before the `link`, look for the name in that month's archive and in its later parts, and take the next second when it is there. The month is the one in the version's name, so it is the current month. A listing that still fails after its retries (Rule 19) writes nothing. Put the files into place with `link`, never `mv` or `cp`, so a name that appears in the meantime makes the link fail (Rule 10). Use the current time. A time in the past is dropped by the next purge once it is older than `daysLimit`, and a time in the future sorts above everything the user saves next.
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
   | `note` | Optional. One line, no double quotes or backslashes. Shows as the row's description. The extension cuts a note to its first 1,000 characters when it reads it, and leaves the file as it is. Leave the key out when there is none |
   | `source` | `"agent"` on everything you write. Any other value is dropped. Never write it on a version the user made |

   | Kind | Made by | What you do |
   |------|---------|-------------|
   | `save` | A save in VS Code. It has no sidecar | Read only |
   | `original` | The extension, before the first save of a file without history | Read only |
   | `disk` | The extension, for a change made on disk | Read only. It has no `source` |
   | `beforeRestore` | The extension, for the content a restore replaced | Read only |
   | `checkpoint` | Save Checkpoint, or you | Write these, with `"source": "agent"` |

   A version needs a sidecar only for a kind other than `save`, a note or a source. A sidecar that isn't valid JSON, isn't an object or has an unknown `kind` is ignored with one line in the Output channel, and its version counts as a `save`. A sidecar larger than 64 KiB (65,536 bytes) is ignored too, without being read, and so is a sidecar entry in an archive that stores more than 128 KiB, even when it records a small size. Its version gets the default label: it counts as a `save`, so it has no `source`, no purple icon and no sweep into an archive. The sidecar of a checkpoint is a few lines, so this matters only for a sidecar that something else wrote. Never write one near that size.
10. Write a checkpoint in this order, so the extension never reads half a file. The sidecar goes first, because the version shows up in the History view as soon as its name appears, and it must have its kind and note by then.
    1. Write the sidecar to a temp name: `<version file name>.meta.json.<unique>.hk-tmp`.
    2. Write the version's copy to a temp name: `<version file name>.<unique>.hk-tmp`.
    3. Link the sidecar into place, then the version, with `link` in its two-argument form, `link SRC DST`, with both paths absolute and no option. A link fails when anything has the name, a folder included, so it never replaces a file of the user, where a rename with `mv` would, and it never writes into a folder, where a link made into a directory name would. Do it only when both temp files were written in full, no version has the name yet, and the month's archive doesn't have it either (Rule 8).
    4. Keep the temp names while you may still delete the checkpoint: they are the same files as the pair, and `cleanup` checks the pair against them (Rule 13). Delete them when you keep the checkpoint (`checkpoint-keep`), or let `cleanup` delete them. The linked files stay.
    5. When the version's link fails, the extension saved a version at that name in the meantime, and may have written its own sidecar there too. Take your sidecar back only while the name still holds your file with your text, and never remove a public name after you checked it, since another file can take the name between the check and the removal. Move the name aside first, to a private name of yours in the same folder (`<name>.<unique>.hk-aside`), with `mv`: a rename on one disk is atomic. Don't end that name in `.hk-tmp`: the extension reads `<name>.<unique>.hk-tmp` as a staged copy of `<name>`, and for a file with no extension `<version name>.<unique>` reads as a version name, so it could delete the file you set aside. Then check the private name: still your temp file (`[ A -ef B ]`), not a link, with your text. If it is yours, delete the private name. If it isn't, put it back with `link`, which fails when another file took the name meanwhile: then leave it under the private name and tell the user both paths. Start again at the next second. On any other failure, delete your temp files and leave the folder as it was. `own_aside` and `own_back` in `locate` do this, and the checkpoint block, the example and `cleanup` use them.

    A checkpoint stays a plain file: you never write into an archive (Rule 20). The extension finds a plain version whose sidecar has `"source": "agent"` and moves the pair into the month's archive once both files have been quiet for 2 seconds. It checks the pair again right before it moves it, and leaves a pair that was changed or replaced after it was chosen, for example by a version of the user at that name, until a later pass finds it quiet and still yours. It does this when it sees the files change, at start and on Refresh, so a checkpoint can sit in the folder for a while, and the same version can be in the folder and in the archive for a moment (Rule 19). A checkpoint stays plain while `historyKeeper.storage.archive` is `off`, and in a project's own `.history` while the user hasn't trusted the workspace.

    The extension ignores names that end in `.hk-tmp`, and a temp name never looks like a version name. Don't end a temp name in `.tmp` or `.json`: `Makefile_20261205103000.tmp` is the name of a version of a file called `Makefile.tmp`. The checkpoint block in scenario 3 does all of this. When it prints "no checkpoint written" and no version with that name appeared, the folder may not support hard links, as on some FAT, exFAT or network drives: tell the user, or ask them to run History: Save Checkpoint... in VS Code. If your run stops halfway, delete the `.hk-tmp` files of yours that are left. Leave a `.hk-aside` file: it may be another file a block moved aside and couldn't put back. Show it to the user.
11. A VS Code window with the project open watches the storage roots it uses, so a version or a sidecar you write shows in the History view within a moment, with its kind and note, with no refresh. One limit: on VS Code builds where that watcher follows `files.watcherExclude`, such as 1.81, a version you write into a project's `.history` shows only after the user runs Refresh, once the question about ignoring `.history` has added `**/.history/**` there. Folder mode and `_external` are not affected. Another limit on 1.81: after VS Code's own file watcher process restarts, a storage root outside the workspace folders (folder mode, `_external`) is no longer watched until the window reloads, so what you write there shows after Refresh, and the extension moves your checkpoint into its archive then. A version you write is always kept: `mergeWindow` holds back neither a checkpoint nor an agent version, and a version held for the end of a window never replaces yours, it is skipped. Only another version written at once in the same second replaces it (Rule 8). It is a version like any other when the purge runs: `daysLimit` drops it when it gets old (30 days by default), and `maxVersionsPerFile` (100 by default) drops the oldest first. `historyKeeper.storage.maxSizeMB` (100 MB for a project by default) removes versions too, the oldest first unless the user chose another `historyKeeper.storage.trimOrder`. A trim after a save never takes the version just written, and no size trim takes a version saved in the last 60 seconds. So a checkpoint of yours can be gone later, and so can older versions you want to read.
12. Respect the settings the user made:
    - `historyKeeper.enabled` `never`: write nothing.
    - A file bigger than `historyKeeper.maxFileSizeMB` (5 by default, `0` means no limit): write no checkpoint.
    - Never write a checkpoint of a file that is itself inside a storage root, a `.history` folder included.
    - `historyKeeper.exclude` and `historyKeeper.excludeDotFiles` don't stop Save Checkpoint, so they don't stop yours. But they say the user wants no history of those files, so skip a file the `exclude` globs match unless the user asks. A built-in list always adds to those globs: build output, dependencies, caches, logs, compiled files and the like (the README lists it under Built-in excludes) get no automatic history, so skip them too. A `!` entry in `historyKeeper.exclude` takes some files back from the list. Skip a dot file too: a file with a folder or file name in its path that starts with a dot, which `historyKeeper.excludeDotFiles` (on by default) keeps out unless `historyKeeper.includeDotFiles` lists it. A file in the project is judged by its path inside the project, so a project under `~/.dotfiles` is fine. A file outside the project is judged by its full path, so `~/.zshrc` is a dot file. `historyKeeper.exclude` is checked first and wins over the exceptions, so `.vscode/settings.json` stays out by default. With `historyKeeper.excludeDotFiles` set to `false`, the user wants history of dot files too: treat them like any other file, under the rules above and the `exclude` globs. A copy of a secret is still a copy: leave `.env` and key files out unless the user asks.
13. Clean up only what you made. A version is yours only when you wrote it in this session. A version with `"source": "agent"` that you didn't write is another session's or another agent's: leave it. Delete a checkpoint of yours when you made it in this session and don't need it, or when the user asks. Delete its version and its sidecar together, and only while the checkpoint is still a plain file. The block below deletes only the pair the checkpoint block wrote in the same shell. Each name must still be the very file the block linked, the same file as its staged copy (`[ A -ef B ]`), the sidecar must still be the exact text of `meta`, byte for byte, and the version must still have the checksum in `vsum`, which the block took from the staged bytes. It never removes a name it only looked at: it moves both names aside to private names first (`own_aside`, Rule 10), checks them there, and removes them only when both are still your files with your bytes. A file that took a name after the checks is put back with `link` (`own_back`), or, when yet another file took the name meanwhile, left under its private name, and the block prints both paths. A pair that was rewritten, replaced, copied over or made by someone else is kept, and the block names it. While a name is aside it is missing for a moment, which deletes nothing. It removes the staged files in every case. It lists no other sidecars. Once the extension has moved the pair into the month's archive, the block refuses and says so: ask the user to delete it in the History view, and never open the archive to remove it (Rule 20). Leave `disk` versions alone, since they carry no `source`, and leave everything else that Rule 1 calls the user's data.

    <!-- sh: cleanup -->
    ```sh
    # needs: set, locate, and vname, meta, vsum, stmp and vtmp from the checkpoint block
    inview=
    if [ -n "$view" ]; then
      for h in "$hist" "$vdir"; do case "$h/" in "$view"/*) inview=yes ;; esac; done
    fi
    if [ -n "$inview" ]; then
      echo 'hist or vdir points into the view: run view-drop first. Nothing written.'
    elif [ -z "$store" ]; then
      echo 'the storage folder is unknown, nothing deleted: ask the user for it, set folder to it and run locate again.'
    elif [ -n "$sf_found" ]; then
      echo "the storage folder is not confirmed, nothing deleted: $vdir/$vname. Ask the user whether VS Code keeps its history in $sf_found, set folder to it and run locate again."
    else
      s="$vdir/$vname.meta.json"; v="$vdir/$vname"
      # only the pair the checkpoint block linked in this shell: each name still the staged file it was linked from (-ef),
      # the sidecar still the exact text of meta, and the version still the bytes of the staged checksum
      if [ -n "$vname" ] && [ -n "$vsum" ] && [ "$s" -ef "$stmp" ] && [ "$v" -ef "$vtmp" ] &&
         printf '%s\n' "$meta" | cmp -s - "$s" && [ "$(cksum < "$v")" = "$vsum" ]; then
        # move both names aside before you decide: a file that took a name since the checks is put back, never removed, and
        # the pair goes only when both names held your files
        so=2
        if own_aside "$v" "$vtmp" "$vsum"; then vo=0; else vo=$?; fi
        if [ "$vo" -eq 0 ]; then
          if own_aside "$s" "$stmp" "$(printf '%s\n' "$meta" | cksum)"; then so=0; else so=$?; fi
        fi
        if [ "$vo" -eq 0 ] && [ "$so" -eq 0 ]; then
          rm -f -- "$v.$$.hk-aside"
          rm -f -- "$s.$$.hk-aside"
        else
          if [ "$vo" -ne 2 ]; then own_back "$v"; fi
          if [ "$so" -ne 2 ]; then own_back "$s"; fi
          echo "kept $vname and its sidecar: another file took one of their names"
        fi
      else
        echo "$vname is not a plain checkpoint of yours. If it is in the month's archive, ask the user to delete it in the History view."
      fi
      for t in "$stmp" "$vtmp"; do if [ -n "$t" ]; then rm -f -- "$t"; fi; done   # the staged files are yours in every case
      stmp=; vtmp=
    fi
    ```

14. Changes you make on disk get a `disk` version only while a VS Code window has the project open, and about 3 seconds after the last change to that file. While a file keeps changing, `mergeWindow` keeps its first state and then its state at the end of each window, not every step (scenario 4, step 3). The wait can run longer on a slow or busy machine: it counts from the arrival of the event, and grows while related events keep arriving. A burst of more than 20 files within 3 seconds in one workspace folder is skipped, with that folder's files that changed in the 3 seconds before it. The other workspace folders keep their changes; a folder nested in another counts with the outer one. A burst is judged by the files' change times as well as by arrival, so a burst that reaches the extension late or bunched is still skipped, and writes spread out by arrival don't avoid it. Files with back-dated change times, as an archive gives them, count by arrival too. A file outside the workspace folders is watched only while it is open in a tab, or got a version in that window (it was saved there, or a change on disk was kept), and only when `historyKeeper.watchOutsideFiles` is on and `captureExternalChanges` is not `off`. Ask the user to open such a file in VS Code before you edit it. A checkpoint (scenario 3) keeps its content, but doesn't make it watched.
15. In `project` mode, `.history` sits inside the project. Don't commit it. When the project's `.gitignore` doesn't list it, offer to add `.history/`, and don't stage it with a blanket `git add`. A command that deletes ignored files, like `git clean -x` or `git clean -X`, deletes the history too. Don't run it without telling the user.
16. The shell blocks work on macOS and Linux. They use `[ A -ef B ]` (the same file), which POSIX leaves out of `test` but every `sh` on those systems has: bash as macOS `sh`, dash, ksh, zsh and BusyBox. `own_aside` relies on `mv` within one folder being a rename, which is atomic on one disk. On Windows, apply the same rules by hand: the names, the layout, the sidecar and the order of the writes are the same, and the hash input is the root path as VS Code writes it, with a lower case drive letter. Read an archive with `tar.exe` (`tar -tf` lists the names and `tar -xf $zip -C $tmp $entry` extracts one, on Windows 10 1803 and later), search the extracted folder with `Select-String`, link a checkpoint or a restored file into place with `New-Item -ItemType HardLink`, which fails when the name exists, and compare with `git diff --no-index`. Don't pipe `tar -xOf` in PowerShell 5.1: it re-encodes the bytes. `tar` reads entry names as patterns too, as `unzip` does, so for a name with `[`, `*` or `?`, extract the whole month into a temp folder and pick the file there.
17. Tell the user what you wrote: the files, the version names or their times, and the note. Tell them that History: Restore Version... brings a checkpoint back.
18. The archive layout. With `historyKeeper.storage.archive` on `monthly`, the extension writes new versions into one zip per storage root and month, directly in the storage root: `history-YYYY-MM.zip`, like `history-2026-12.zip`. `_external` has its own archives. The month comes from the version's own timestamp, in local time, not from the day the extension writes it. A month that passes 30,000 entries or 2 GB continues in `history-YYYY-MM.N.zip`, like `history-2026-12.2.zip`, so read every part of a month.
    - Each entry is named like the plain layout names the file, with `/` as separator: `src/app/main_20261205103000.ts`. Extracting an archive into a folder gives back the plain layout.
    - A sidecar is an entry next to its version: `src/app/main_20261205103000.ts.meta.json`. Only `<version file name>.meta.json` is a sidecar. An entry or plain file with any other name ending in `.meta.json`, like `notes.meta.json`, is not one. The extension leaves it alone and never deletes a zip that holds one. Still, keep your own files out of storage roots.
    - `project.json` stays a plain file at the root of a `folder` mode storage root. It is never in an archive.
    - A root can hold other files that are not versions: `history-YYYY-MM.zip.hk-lock` while a window writes, a `.hk-stale` file, which is a stale lock moved aside while a window judges or breaks it (`<archive>.hk-lock.<token>.hk-stale`), a `.hk-damaged` copy of an archive that was rebuilt after a crash, which the extension deletes after 7 days and which may hold versions the user deleted, `.hk-tmp` files, a `.hk-aside` file, another file that an agent's block moved aside and couldn't put back (Rule 10), and `history-0000-01.zip.hk-lock`, History Keeper's size lock, which a window holds while it trims the size of the storage folder and which belongs to no archive. Skip them all and leave them alone.
    - At every start, and when `historyKeeper.storage.archive` turns back to `monthly`, the extension moves the plain versions into archives in the background: the history from before the upgrade, what was written while the setting was `off`, and versions a save couldn't put in an archive. Until it is done, a file's history is partly plain and partly archived, and both are read. A plain version whose name the archive holds with other bytes stays plain.
19. Read archives through the view or the helpers, never in place:
    - Never use `zipgrep`. It starts `unzip` once for each entry, and one month takes about half a minute. Extract, then search the folder.
    - Match names exactly. `unzip` reads a name as a pattern, so `[`, `*` and `?` in a file name match other files too. Pick entries by an escaped name or prefix, or list the names and compare them as strings (`zip_versions` does both). The `unzip` that comes with macOS prints some bytes of names outside ASCII as `?`, Chinese and Japanese names among them, so a listed name can differ from the real one. When a path from `deleted` or a `case:` line has a `?` where the file name has another character, run that block again with `zip_tool=python3` set after `zip-tools`. Escape `[`, `*` and `?` with `\` in the one name you pass to `unzip`, and a leading `-` too, so a name that starts with a dash gives only that entry (`zip_get` does).
    - A read can fail while the extension writes. Retry it after a second, up to three more times, before you call an archive broken (`zip_try`). A read that comes up short counts as failed: `zip_get` checks the size the archive lists.
    - Never write a restore target from a pipe. An `unzip -p > file` that fails half way leaves a partial file, which a restore then refuses to replace. Get the version into a temp file next to the target, check it, and link it into place (`deleted-restore`).
    - The same version can be in an archive and in a plain file at the same time. Same name and same bytes count once. Under one name with other bytes, the view keeps the archived one, prints `differs:` and names the plain path. Read both.
    - Two names that differ only by case are two entries in a zip, but one file on a case-insensitive disk. The view prints a `case:` line for each of them, and only one lands in the view. Get the others with `zip_get`. On a case-insensitive disk the extension also treats folders whose names differ only by case as one folder, while the helpers match names exactly. After a folder rename that only changed case, look under the old spelling too.
    - A link named like an archive is no archive. The store skips it, so `zips`, `view` and the checkpoint check skip it too. Don't follow it, and don't count its names as taken.
    - Another tool can write an archive that holds one name in two records. The store reads the last record, while a tool may stream both or keep the first, so no helper picks one. `zip_get` refuses such a name and says on stderr that the archive holds it more than once, `view` leaves it out and prints `twice: <ZIP><TAB><ENTRY>`, also when a plain version has that name, and `deleted-restore` then restores nothing. Don't work around it: tell the user and ask which record counts. A `twice:` line whose entry has a `?` may be two names that the `unzip` of macOS prints alike, and a copy of that name can stay in the view. Run `view-drop`, set `zip_tool=python3` and build the view again.
    - Run view-drop before writing. The writing blocks refuse while `hist` or `vdir` is the view.
20. Never modify an archive. Don't change, rewrite, delete or move one, and don't edit, add or remove an entry in it: no `zip -d`, `zip -u` or `zip -m`, and no archive manager. These tools don't take History Keeper's lock, so their write and a write of the extension can overlap, and entries are lost without any tool reporting it. When a version in an archive has to go, ask the user to delete it in the History view.

## Settings
Read these before you write. They decide where the history is and what the extension keeps. A missing setting has its default.

| Setting | Values | Default | What it means for you |
|---------|--------|---------|-----------------------|
| `historyKeeper.enabled` | `never`, `always`, `workspace` | `always` | `never`: write nothing. `workspace`: files outside the workspace folders get no history |
| `historyKeeper.storage.mode` | `project`, `folder` | `project` | Where the storage root is (Rules 3 and 4) |
| `historyKeeper.storage.folder` | Absolute path, `~` allowed | `""` | The folder of `folder` mode and of `_external`. Empty means the global storage folder (Rule 5) |
| `historyKeeper.storage.archive` | `monthly`, `off` | `monthly` | `monthly`: new versions go into the month's archive (Rule 18). `off`: new versions are plain files, and the user may be asked whether to unpack the archived history. Archives and plain files are read either way |
| `historyKeeper.captureExternalChanges` | `off`, `tracked`, `all` | `tracked` | Whether your edits on disk get a `disk` version (scenario 4) |
| `historyKeeper.watchOutsideFiles` | `true`, `false` | `true` | Whether files outside the workspace folders get `disk` versions, when they are open in a tab or got a version in the window (scenario 4) |
| `historyKeeper.mergeWindow` | Seconds, 0 or more | `5` | While a file keeps changing, its first state and its state at the end of each window are kept, not every step. Checkpoints and agent versions are always written at once (scenario 4) |
| `historyKeeper.maxFileSizeMB` | Number, 0 or more | `5` | Write no checkpoint of a bigger file. `0` means no limit |
| `historyKeeper.daysLimit` | Whole number, 0 or more | `30` | Versions older than this many days are purged. `0` turns off deletion by age. Two separate limits still delete versions: `maxVersionsPerFile` the oldest beyond a file's count, and `storage.maxSizeMB` versions over a project's size. With all three at `0`, no version is deleted automatically |
| `historyKeeper.maxVersionsPerFile` | Whole number, 0 or more | `100` | The oldest versions beyond this are purged. `0` means no limit by count. `daysLimit` and `storage.maxSizeMB` are separate limits that can still delete versions |
| `historyKeeper.storage.maxSizeMB` | Number, 0 or more | `100` | Most megabytes of history for one project, all its zips and plain versions together. Over it, the next save or purge removes versions, in the order of `historyKeeper.storage.trimOrder`, down to a little under the limit. A trim after a save never takes the version just written, and no trim, a purge included, takes a version saved in the last 60 seconds. `0` means no limit. Older versions may be gone (below) |
| `historyKeeper.storage.trimOrder` | `oldestVersions`, `newestVersions`, `oldestFiles` | `oldestVersions` | Which versions a trim removes first: the oldest versions, the newest ones (each file keeps its newest), or the whole history of the file with the oldest first version |
| `historyKeeper.exclude` | Array of globs | `[]` | Files the extension keeps no history of, added to a built-in list that always applies: caches, dependencies, build output, logs, compiled files and the like. A `!` entry, like `!**/build/**`, takes files back from both. It doesn't stop a checkpoint, and Restore asks the user whether to keep a copy (Rule 12) |
| `historyKeeper.excludeDotFiles` | `true`, `false` | `true` | A file with a folder or file name in its path that starts with a dot gets no history, unless `historyKeeper.includeDotFiles` lists it. A file in the project is judged by its path inside the project, a file outside it by its full path. `historyKeeper.exclude` is checked first and wins (Rule 12, scenario 4) |
| `historyKeeper.includeDotFiles` | Array of globs | see the README | The exceptions to the dot rule, like `.github/`, `.gitignore` and `.env.example` by default. An exception covers every file under it, so `.github/.env` gets history. `.env` and `.vscode/settings.json` stay out |

Older versions may be gone. History Keeper keeps a project's history under `historyKeeper.storage.maxSizeMB` and a file under `historyKeeper.maxVersionsPerFile` versions. When a project goes over its size limit, a trim removes versions: the oldest first by default, or by `historyKeeper.storage.trimOrder` (`newestVersions` removes the newest ones and keeps each file's newest, `oldestFiles` removes the whole history of one file at a time, except the version just written and any version saved in the last 60 seconds). Only a trim after a save keeps the version just written: Purge has no such protection, because it doesn't know which version a save wrote. No size trim, a purge included, removes a version saved within the last 60 seconds, whoever saved it. A purge applies `daysLimit`, `maxVersionsPerFile` and `storage.maxSizeMB` together, and only one window at a time trims a storage folder. The check runs in the background after a save, so the trim can come a little after the save that pushed the project over the limit. So a version you listed earlier, or a checkpoint of yours, can be gone the next time you look. Don't expect older versions to be there: read what is there, and tell the user when you needed one that is gone. Files that the built-in exclude list names, like build output and dependencies, get no automatic history: saves and changes on disk make no new versions of them. Excluding a file stops its automatic history only. Older versions of it, checkpoints saved for it and the versions of a file that a `!` entry took back can still be there, so list the folder before you decide a file has none.

In Restricted Mode, a workspace the user hasn't trusted, History Keeper uses only the user's values of `historyKeeper.daysLimit`, `historyKeeper.maxVersionsPerFile`, `historyKeeper.storage.maxSizeMB` and `historyKeeper.storage.trimOrder`. A value set in the workspace or in a folder doesn't count there. Read these four from the user's settings, and don't expect an edit to `.vscode/settings.json` to change what gets deleted.

Leave these alone unless the user asks. They are the user's habits, not the project's:

- `historyKeeper.storage.mode` and `historyKeeper.storage.folder`. Changing them makes every window ask whether to move the history.
- `historyKeeper.storage.archive`. It decides whether every window writes archives or plain files, and turning it off can ask the user to unpack what is archived.
- `historyKeeper.daysLimit`, `historyKeeper.maxVersionsPerFile`, `historyKeeper.storage.maxSizeMB` and `historyKeeper.storage.trimOrder`. They decide what the extension deletes. Don't raise a limit to keep your own checkpoint.
- `historyKeeper.mergeWindow` and `historyKeeper.watchOutsideFiles`. They decide how many versions a file gets and which files are watched. Ask the user for `mergeWindow` `0` when you need a version of every step, and don't set it yourself.
- `historyKeeper.exclude`, `historyKeeper.excludeDotFiles` and `historyKeeper.includeDotFiles`. They decide which files get history. Don't change them, or add a `!` entry, to make a file of yours get a version.
- The `historyKeeper.tree.*` settings, `historyKeeper.dateLocale` and `historyKeeper.suggestIgnore`.

## Example
A checkpoint of `src/parse.ts` in a project `alpha` in `project` mode, end to end. The block needs nothing from the blocks above, except that it refuses while a view is there, and the file must exist:

<!-- sh: example -->
```sh
root="/Users/me/projects/alpha"
file="$root/src/parse.ts"
note='Before splitting parse()'

vdir="$root/.history/src"            # project mode: <root>/.history/<folder of the file>
name=parse; ext=.ts                  # parse.ts splits at its last dot
loc=$(locale -a 2>/dev/null | grep -iE '\.utf-?8$' | head -n 1)   # in the C locale unzip prints a name outside ASCII as ??
own_aside() {   # as in locate: moves the name $1 aside; 0 when it moved the staged file $2 with the checksum $3, 1 another file, 2 nothing
  do_aside="$1.$$.hk-aside"
  if [ -L "$1" ] || [ -e "$do_aside" ] || [ -L "$do_aside" ] || ! mv -- "$1" "$do_aside" 2>/dev/null; then return 2; fi
  if [ ! -L "$do_aside" ] && [ "$do_aside" -ef "$2" ] && [ "$(cksum < "$do_aside")" = "$3" ]; then return 0; fi
  return 1
}
own_back() {   # as in locate: puts the file back at $1 with link, or keeps it aside and says where
  if link "$1.$$.hk-aside" "$1" 2>/dev/null; then
    rm -f -- "$1.$$.hk-aside"
  else
    echo "kept $1.$$.hk-aside: it had the name $1, which another file took meanwhile"
  fi
}
inview=
if [ -n "$view" ]; then
  for h in "$hist" "$vdir"; do case "$h/" in "$view"/*) inview=yes ;; esac; done
fi
if [ -n "$inview" ]; then
  echo 'hist or vdir points into the view: run view-drop first. Nothing written.'
else
  meta=$(printf '{\n  "kind": "checkpoint",\n  "note": "%s",\n  "source": "agent"\n}' "$note")
  vsum=                              # the checksum of the staged version, for cleanup
  unreadable=
  for try in 1 2 3 4 5; do
    stamp=$(date +%Y%m%d%H%M%S)
    vname="${name}_${stamp}${ext}"
    ym=${stamp%????????}; month="${ym%??}-${ym#????}"
    # the name in the month's archive and its later parts? link can't see it, so look first
    taken=
    pat=$(printf '%s' "src/$vname" | sed 's/[][*?\\]/\\&/g')   # unzip reads a name as a pattern: escape [ * ? and \
    for z in "$root/.history"/history-"$month"*.zip; do
      [ -f "$z" ] || continue
      if [ -L "$z" ]; then continue; fi   # a link is no archive of the store
      [ -s "$z" ] || continue   # a 0-byte archive is an empty one
      # only the names the extension reads: months 01 to 12, parts from .2 up
      printf '%s\n' "$z" | grep -Eq '/history-[0-9]{4}-(0[1-9]|1[0-2])(\.([2-9]|[1-9][0-9]{1,5}))?\.zip$' || continue
      reads=1
      while :; do   # four tries, a second apart, as zip_try does
        # the escaped name selects the entry byte for byte, whatever unzip prints: exit 0 is taken, 11 is free
        if LC_ALL=$loc unzip -Z1 "$z" "$pat" > /dev/null 2>&1; then zs=0; else zs=$?; fi   # not a bare command: 11 must not stop a shell that has set -e
        if [ "$zs" -eq 0 ]; then taken=yes; break; fi
        if [ "$zs" -eq 11 ]; then break; fi
        if [ "$reads" -ge 4 ]; then unreadable=$z; break; fi
        reads=$((reads + 1)); sleep 1
      done
      if [ -n "$unreadable" ]; then break; fi
    done
    if [ -n "$unreadable" ]; then
      vname=
      echo "can't read $unreadable, no checkpoint written: $file"
      break
    fi
    if [ -n "$taken" ]; then vname=; sleep 1; continue; fi
    mkdir -p "$vdir"
    stmp="$vdir/$vname.meta.json.$$.hk-tmp"
    vtmp="$vdir/$vname.$$.hk-tmp"
    # vsum from the staged copy, before the link; on success stmp and vtmp stay for cleanup or checkpoint-keep
    if printf '%s\n' "$meta" > "$stmp" && cp -- "$file" "$vtmp" && vsum=$(cksum < "$vtmp") && [ ! -e "$vdir/$vname" ] &&
       link "$stmp" "$vdir/$vname.meta.json" 2>/dev/null; then
      if link "$vtmp" "$vdir/$vname" 2>/dev/null; then break; fi
      # take your sidecar back, never another file: it moves aside first, and a file that isn't yours goes back
      if own_aside "$vdir/$vname.meta.json" "$stmp" "$(printf '%s\n' "$meta" | cksum)"; then
        rm -f -- "$do_aside"
      elif [ "$?" -eq 1 ]; then
        own_back "$vdir/$vname.meta.json"
      fi
    fi
    rm -f -- "$stmp" "$vtmp"
    vname=; vsum=
    sleep 1
  done
  if [ -n "$vname" ]; then
    ls -1 "$vdir" | grep -v '\.hk-tmp$'
    cat "$vdir/$vname.meta.json"
  elif [ -z "$unreadable" ]; then
    echo "no checkpoint written: $file"
  fi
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

Before it links, the block looks for `src/parse_20261205103000.ts` in `.history/history-2026-12.zip` and its later parts, and takes the next second when the name is there. A listing that fails writes nothing and says why.

In a VS Code window with the project open, the History view shows the version under Today with the note "Before splitting parse()", a bookmark icon in purple and the tooltip line "Written by an agent". History: Restore Version... on it brings the content back, and keeps what the file has then as a `beforeRestore` version.

In `folder` mode, only the folders change. `vdir` is `<storage folder>/alpha-<hash>/src`, and the locate block computes it. The archives are in `<storage folder>/alpha-<hash>`, and the checkpoint block of scenario 3 looks there for you. For a file outside the project, `vdir` is `<storage folder>/_external/<the file's folder>`.

## Checklist
**Before you finish**:

- [ ] You found the settings (Rule 2), the mode and the storage folder (Rules 3 to 5), or asked the user. You wrote into a storage folder only when the user gave it or their settings file names it, never into one that `locate` only found.
- [ ] The version folder of each file is the one Rule 6 gives. You checked it with `ls`.
- [ ] Each version is named `<name>_<14 digits><ext>`, in local time, with the name split as Rule 7 says. No name existed before you wrote it, in the folder or in the month's archive.
- [ ] Each checkpoint has a sidecar with `"kind": "checkpoint"`, a one-line note (far under 1,000 characters, where the extension cuts it) and `"source": "agent"`. The sidecar was linked into place before the version.
- [ ] You wrote temp files that end in `.hk-tmp`, put them into place with `link`, and ran `cleanup` or `checkpoint-keep` for each checkpoint, which deletes the temp names. No `.hk-tmp` file of yours is left in the folder. You removed a public name only through `own_aside`, never with `rm` right after a check, and you showed the user any `.hk-aside` file a block said it kept.
- [ ] Before each `link`, you looked for the name in the month's archive and its later parts (Rule 8).
- [ ] The storage folder was known: `locate` found exactly one, or the user named it. You wrote nothing while `store` was empty (Rule 5).
- [ ] You read archives only through a view or the helpers (`zip_versions`, `zip_get`), never with `zipgrep`, and you ran `view-drop` before you wrote anything.
- [ ] You changed no archive: no `zip -d`, `zip -u` or `zip -m`, no archive manager (Rule 20).
- [ ] You wrote no checkpoint of a file bigger than `maxFileSizeMB`, of a secret, of a file that `exclude` matches or the dot rule keeps out (unless the user asked), or when `enabled` is `never`.
- [ ] You did not edit, rename, move or delete a version without `"source": "agent"`, or a `project.json`.
- [ ] You did not rely on an older version being there: `historyKeeper.storage.maxSizeMB` and `historyKeeper.maxVersionsPerFile` remove the oldest first by default, and files in the built-in exclude list get no automatic history, though older versions of them can exist. When you needed a version that is gone, you told the user.
- [ ] You deleted only checkpoints of your own, with their sidecars, and only while they were plain files. For one in an archive, you asked the user to delete it in the History view.
- [ ] For edits on disk, you checked `captureExternalChanges`, kept bursts under 20 files in 3 seconds, and looked at the newest version about 4 seconds after your last write (plus `mergeWindow` seconds when you changed a file several times), then again a few seconds later when it was missing. You wrote a checkpoint of each state in between that you want to keep, and you knew that a file outside the workspace folders is watched only when it is open or was saved in VS Code.
- [ ] In `project` mode, `.history` is not staged for a commit, and `.gitignore` lists it, or the user was told it doesn't.
- [ ] You told the user which files you wrote history for, and what the notes say.
