// The pure parts of watching files outside the workspace folders: the recent list kept in `workspaceState`, which paths
// count as outside, the parent folders that get one watcher each, when watching is on, and which watcher events count.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  addRecent,
  checksGoneFiles,
  dropGone,
  folderKey,
  groupByFolder,
  isOutside,
  isWatchedEvent,
  OUTSIDE_FILES_KEY,
  outsideWatchOn,
  parseRecent,
  RECENT_LIMIT,
} from '../../../src/core/rules/outsideFiles';

const P = path.posix;
const W = path.win32;

/** `count` distinct paths `/o/f<i>.txt`, the first one newest. */
function paths(count: number, prefix = 'f'): string[] {
  return Array.from({ length: count }, (_, index) => `/o/${prefix}${index}.txt`);
}

/** The groups of `groupByFolder` as plain sorted pairs, for order-free comparisons. */
function groups(map: ReadonlyMap<string, readonly string[]>): [string, string[]][] {
  return [...map.entries()].map(([folder, members]): [string, string[]] => [folder, [...members].sort()]).sort((a, b) => a[0].localeCompare(b[0]));
}

describe('outside files: constants', () => {
  it('keeps the recent list under historyKeeper.outsideFiles in workspaceState', () => {
    assert.equal(OUTSIDE_FILES_KEY, 'historyKeeper.outsideFiles');
  });

  it('keeps at most 100 recent paths', () => {
    assert.equal(RECENT_LIMIT, 100);
  });
});

describe('outside files: addRecent', () => {
  it('puts a path into an empty list', () => {
    assert.deepEqual(addRecent([], '/o/a.txt'), ['/o/a.txt']);
  });

  it('puts a new path in front of the older ones', () => {
    assert.deepEqual(addRecent(['/o/b.txt', '/o/c.txt'], '/o/a.txt'), ['/o/a.txt', '/o/b.txt', '/o/c.txt']);
  });

  it('moves a path already in the list to the front instead of adding it twice', () => {
    assert.deepEqual(addRecent(['/o/b.txt', '/o/a.txt', '/o/c.txt'], '/o/a.txt'), ['/o/a.txt', '/o/b.txt', '/o/c.txt']);
  });

  it('leaves the list as it is when the path is already first', () => {
    assert.deepEqual(addRecent(['/o/a.txt', '/o/b.txt'], '/o/a.txt'), ['/o/a.txt', '/o/b.txt']);
  });

  it('drops the oldest path when a new one joins a full list of 100', () => {
    const full = paths(RECENT_LIMIT);
    const added = addRecent(full, '/o/new.txt');
    assert.equal(added.length, RECENT_LIMIT);
    assert.equal(added[0], '/o/new.txt');
    assert.ok(!added.includes(`/o/f${RECENT_LIMIT - 1}.txt`), 'the oldest path is still in the list');
    assert.deepEqual(added.slice(1), full.slice(0, RECENT_LIMIT - 1));
  });

  it('drops nothing when a path of a full list moves to the front', () => {
    const full = paths(RECENT_LIMIT);
    const moved = addRecent(full, '/o/f50.txt');
    assert.equal(moved.length, RECENT_LIMIT);
    assert.equal(moved[0], '/o/f50.txt');
    assert.deepEqual([...moved].sort(), [...full].sort());
  });

  it('cuts a list longer than the limit to the newest 100', () => {
    const long = paths(150);
    const added = addRecent(long, '/o/new.txt');
    assert.equal(added.length, RECENT_LIMIT);
    assert.deepEqual(added, ['/o/new.txt', ...long.slice(0, RECENT_LIMIT - 1)]);
  });

  it('takes a smaller limit when one is given', () => {
    assert.deepEqual(addRecent(['/o/b.txt', '/o/c.txt'], '/o/a.txt', 2), ['/o/a.txt', '/o/b.txt']);
  });

  it('removes duplicates the list already had', () => {
    assert.deepEqual(addRecent(['/o/b.txt', '/o/b.txt', '/o/c.txt'], '/o/a.txt'), ['/o/a.txt', '/o/b.txt', '/o/c.txt']);
  });

  it('ignores an empty path', () => {
    assert.deepEqual(addRecent(['/o/b.txt'], ''), ['/o/b.txt']);
  });

  it('keeps paths that differ only in case apart on a case-sensitive system', () => {
    assert.deepEqual(addRecent(['/o/A.txt'], '/o/a.txt'), ['/o/a.txt', '/o/A.txt']);
  });

  it('keeps a path with non-ASCII characters as written', () => {
    assert.deepEqual(addRecent(['/o/b.txt'], '/o/заметки 日本.txt'), ['/o/заметки 日本.txt', '/o/b.txt']);
  });

  it('does not change the list it was given', () => {
    const list = ['/o/b.txt', '/o/a.txt'];
    addRecent(list, '/o/a.txt');
    addRecent(list, '/o/c.txt');
    assert.deepEqual(list, ['/o/b.txt', '/o/a.txt']);
  });
});

describe('outside files: dropGone', () => {
  it('drops the paths whose file is gone and keeps the order of the rest', () => {
    const gone = new Set(['/o/b.txt', '/o/d.txt']);
    assert.deepEqual(dropGone(['/o/a.txt', '/o/b.txt', '/o/c.txt', '/o/d.txt'], (candidate) => !gone.has(candidate)), ['/o/a.txt', '/o/c.txt']);
  });

  it('keeps every path when all files exist', () => {
    assert.deepEqual(dropGone(['/o/a.txt', '/o/b.txt'], () => true), ['/o/a.txt', '/o/b.txt']);
  });

  it('gives an empty list when no file exists', () => {
    assert.deepEqual(dropGone(['/o/a.txt', '/o/b.txt'], () => false), []);
  });

  it('gives an empty list for an empty list without asking about any path', () => {
    let asked = 0;
    assert.deepEqual(
      dropGone([], () => {
        asked += 1;
        return true;
      }),
      [],
    );
    assert.equal(asked, 0);
  });

  it('does not change the list it was given', () => {
    const list = ['/o/a.txt', '/o/b.txt'];
    dropGone(list, () => false);
    assert.deepEqual(list, ['/o/a.txt', '/o/b.txt']);
  });
});

describe('outside files: parseRecent', () => {
  it('reads a stored list of paths as it is', () => {
    assert.deepEqual(parseRecent(['/o/a.txt', '/o/b.txt']), ['/o/a.txt', '/o/b.txt']);
  });

  it('gives an empty list when nothing is stored', () => {
    assert.deepEqual(parseRecent(undefined), []);
  });

  it('gives an empty list for a stored value that is not an array', () => {
    for (const value of [null, '/o/a.txt', 42, true, { 0: '/o/a.txt' }]) {
      assert.deepEqual(parseRecent(value), [], JSON.stringify(value));
    }
  });

  it('drops entries that are not strings or are empty', () => {
    assert.deepEqual(parseRecent(['/o/a.txt', 7, null, '', { path: '/o/x.txt' }, '/o/b.txt']), ['/o/a.txt', '/o/b.txt']);
  });

  it('keeps the first of duplicate entries', () => {
    assert.deepEqual(parseRecent(['/o/a.txt', '/o/b.txt', '/o/a.txt']), ['/o/a.txt', '/o/b.txt']);
  });

  it('keeps only the newest 100 entries of a longer stored list', () => {
    const long = paths(130);
    assert.deepEqual(parseRecent(long), long.slice(0, RECENT_LIMIT));
  });
});

describe('outside files: isOutside', () => {
  it('counts a path inside a workspace folder as not outside', () => {
    assert.equal(isOutside('/w/app/src/main.ts', ['/w/app', '/w/docs'], P), false);
  });

  it('counts a path in no workspace folder as outside', () => {
    assert.equal(isOutside('/tmp/notes.txt', ['/w/app', '/w/docs'], P), true);
  });

  it('counts the root of a workspace folder as not outside', () => {
    assert.equal(isOutside('/w/app', ['/w/app'], P), false);
  });

  it('counts a path in a sibling folder whose name starts with the folder name as outside', () => {
    assert.equal(isOutside('/w/app2/main.ts', ['/w/app'], P), true);
  });

  it('counts the parent of a workspace folder as outside', () => {
    assert.equal(isOutside('/w/notes.txt', ['/w/app'], P), true);
  });

  it('counts every path as outside when there are no workspace folders', () => {
    assert.equal(isOutside('/w/app/src/main.ts', [], P), true);
  });

  it('reads a folder root written with a trailing separator the same way', () => {
    assert.equal(isOutside('/w/app/src/main.ts', ['/w/app/'], P), false);
  });

  it('counts a path inside a nested workspace folder as not outside', () => {
    assert.equal(isOutside('/w/app/packages/lib/index.ts', ['/w/docs', '/w/app/packages/lib'], P), false);
  });

  it('compares Windows paths without case', () => {
    assert.equal(isOutside('C:\\Work\\App\\main.ts', ['c:\\work\\app'], W), false);
    assert.equal(isOutside('C:\\Work\\Other\\main.ts', ['c:\\work\\app'], W), true);
  });

  it('compares paths with case on a case-sensitive system', () => {
    assert.equal(isOutside('/w/App/main.ts', ['/w/app'], P), true);
  });

  it('handles folder and file names with non-ASCII characters', () => {
    assert.equal(isOutside('/w/проект/日本.txt', ['/w/проект'], P), false);
    assert.equal(isOutside('/w/проект2/日本.txt', ['/w/проект'], P), true);
  });
});

describe('outside files: groupByFolder', () => {
  it('gives no folders for no paths', () => {
    assert.equal(groupByFolder([], P).size, 0);
  });

  it('puts each path under its parent folder', () => {
    assert.deepEqual(groups(groupByFolder(['/o/a.txt', '/tmp/x/b.md'], P)), [
      ['/o', ['/o/a.txt']],
      ['/tmp/x', ['/tmp/x/b.md']],
    ]);
  });

  it('gives two files of the same folder one folder', () => {
    assert.deepEqual(groups(groupByFolder(['/o/a.txt', '/o/b.txt'], P)), [['/o', ['/o/a.txt', '/o/b.txt']]]);
  });

  it('keeps a subfolder apart from its parent, since the watchers do not look into subfolders', () => {
    assert.deepEqual(groups(groupByFolder(['/o/a.txt', '/o/sub/b.txt'], P)), [
      ['/o', ['/o/a.txt']],
      ['/o/sub', ['/o/sub/b.txt']],
    ]);
  });

  it('lists a path given twice once', () => {
    assert.deepEqual(groups(groupByFolder(['/o/a.txt', '/o/a.txt'], P)), [['/o', ['/o/a.txt']]]);
  });

  it('puts a file at the root of the file system under the root', () => {
    assert.deepEqual(groups(groupByFolder(['/notes.txt'], P)), [['/', ['/notes.txt']]]);
  });

  it('gives Windows folders written in different case one folder', () => {
    const grouped = groupByFolder(['C:\\Notes\\a.txt', 'c:\\notes\\b.txt'], W);
    assert.equal(grouped.size, 1);
    const [members] = [...grouped.values()];
    assert.deepEqual([...(members ?? [])].sort(), ['C:\\Notes\\a.txt', 'c:\\notes\\b.txt']);
  });

  it('keeps folders that differ only in case apart on a case-sensitive system', () => {
    assert.equal(groupByFolder(['/o/Notes/a.txt', '/o/notes/b.txt'], P).size, 2);
  });

  it('handles folder and file names with non-ASCII characters', () => {
    assert.deepEqual(groups(groupByFolder(['/o/заметки/日本.txt', '/o/заметки/ü.md'], P)), [['/o/заметки', ['/o/заметки/ü.md', '/o/заметки/日本.txt']]]);
  });
});

describe('outside files: folderKey', () => {
  it('gives two spellings of one Windows folder that differ only in case one key', () => {
    assert.equal(folderKey('C:\\Notes', W), folderKey('c:\\notes', W));
  });

  it('gives a Windows folder with a lower-case drive letter the key of the same folder with an upper-case one', () => {
    assert.equal(folderKey('c:\\Notes\\Sub', W), folderKey('C:\\Notes\\Sub', W));
  });

  it('gives different Windows folders different keys', () => {
    assert.notEqual(folderKey('C:\\Notes', W), folderKey('C:\\Notes2', W));
  });

  it('folds non-ASCII letters of a Windows folder too', () => {
    assert.equal(folderKey('C:\\Ünï\\Заметки', W), folderKey('c:\\ünï\\заметки', W));
  });

  it('keeps a posix folder as it is', () => {
    assert.equal(folderKey('/o/Notes', P), '/o/Notes');
  });

  it('gives posix folders that differ only in case different keys', () => {
    assert.notEqual(folderKey('/o/Notes', P), folderKey('/o/notes', P));
  });

  it('keeps the posix root as it is', () => {
    assert.equal(folderKey('/', P), '/');
  });

  it('keeps a posix folder with non-ASCII characters as it is', () => {
    assert.equal(folderKey('/o/заметки 日本', P), '/o/заметки 日本');
  });

  it('gives the key of the folder that groupByFolder files a path under, for either spelling', () => {
    const [folder] = [...groupByFolder(['C:\\Notes\\a.txt'], W).keys()];
    assert.equal(folderKey(folder ?? '', W), folderKey(W.dirname('c:\\notes\\b.txt'), W));
  });
});

describe('outside files: checksGoneFiles', () => {
  it('looks for gone files of the recent list at startup', () => {
    assert.equal(checksGoneFiles('startup'), true);
  });

  it('looks for gone files when the recent list changed', () => {
    assert.equal(checksGoneFiles('listChanged'), true);
  });

  it('does not look at the recent list on a tab change', () => {
    assert.equal(checksGoneFiles('tabs'), false);
  });

  it('does not look at the recent list on a workspace folder change', () => {
    assert.equal(checksGoneFiles('folders'), false);
  });

  it('does not look at the recent list on a settings change', () => {
    assert.equal(checksGoneFiles('settings'), false);
  });
});

describe('outside files: outsideWatchOn', () => {
  const on = { watchOutsideFiles: true, captureExternalChanges: 'tracked', enabled: 'always' } as const;

  it('is on with the defaults: watchOutsideFiles on, tracked capture, enabled always', () => {
    assert.equal(outsideWatchOn(on), true);
  });

  it('is on when every change on disk is captured', () => {
    assert.equal(outsideWatchOn({ ...on, captureExternalChanges: 'all' }), true);
  });

  it('is off when watchOutsideFiles is false', () => {
    assert.equal(outsideWatchOn({ ...on, watchOutsideFiles: false }), false);
  });

  it('is off when captureExternalChanges is off', () => {
    assert.equal(outsideWatchOn({ ...on, captureExternalChanges: 'off' }), false);
  });

  it('is off when enabled is workspace, since outside files get no history then', () => {
    assert.equal(outsideWatchOn({ ...on, enabled: 'workspace' }), false);
  });

  it('is off when enabled is never', () => {
    assert.equal(outsideWatchOn({ ...on, enabled: 'never' }), false);
  });
});

describe('outside files: isWatchedEvent', () => {
  const watched = ['/o/a.txt', '/tmp/x/b.md'];

  it('keeps an event for a file in the watched set', () => {
    assert.equal(isWatchedEvent('/o/a.txt', watched, P), true);
  });

  it('drops an event for another file in the same folder as a watched file', () => {
    assert.equal(isWatchedEvent('/o/other.txt', watched, P), false);
  });

  it('drops an event for the temp file of an atomic replace next to a watched file', () => {
    assert.equal(isWatchedEvent('/o/.a.txt.tmp-1234', watched, P), false);
  });

  it('drops an event for the watched folder itself', () => {
    assert.equal(isWatchedEvent('/o', watched, P), false);
  });

  it('drops an event for a file with the same name in another folder', () => {
    assert.equal(isWatchedEvent('/p/a.txt', watched, P), false);
  });

  it('drops every event when nothing is watched', () => {
    assert.equal(isWatchedEvent('/o/a.txt', [], P), false);
  });

  it('drops an event whose name differs only in case on a case-sensitive system', () => {
    assert.equal(isWatchedEvent('/o/A.txt', watched, P), false);
  });

  it('keeps a Windows event whose path differs only in case', () => {
    assert.equal(isWatchedEvent('c:\\notes\\a.txt', ['C:\\Notes\\a.txt'], W), true);
  });

  it('matches a name with non-ASCII characters', () => {
    assert.equal(isWatchedEvent('/o/日本 ü.txt', ['/o/日本 ü.txt'], P), true);
  });
});
