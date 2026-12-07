// HistoryCore.saveVersion with monthly archives, over the fake disk and the archive port bridge: where a save lands, the
// same-second replace, skipUnchanged against archived versions, the fallbacks that keep a plain version, a full month
// going on in its next part, and a name clash inside the archive.
import * as assert from 'node:assert/strict';
import { lockPathOf } from '../../../src/core/archive/names';
import type { SaveRequest } from '../../../src/contracts';
import { crc32, deferred, until } from '../archive/lockTestKit';
import {
  ALPHA_HASH,
  DATA,
  FALLBACK,
  NOW,
  NOW_STAMP,
  SECOND,
  harness,
  localTime,
  pathsOf,
  plain,
  savedVersion,
  sidecarText,
  stamp,
  utf8,
  type ArchiveHarness,
  type ArchiveOptions,
  type HarnessOptions,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const META = '.meta.json';

/** The entry name of `main.ts` at a timestamp. */
function mainEntry(timestamp: string): string {
  return `src/main_${timestamp}.ts`;
}

/** The entry name of `main.ts` at NOW plus `seconds` (under a minute). */
function mainEntryAt(seconds: number): string {
  return mainEntry(stamp(2026, 12, 4, 12, 0, seconds));
}

/** The plain version path of `main.ts` at a timestamp. */
function plainMain(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

const ENTRY = mainEntry(NOW_STAMP);
const UTIL_ENTRY = `src/util_${NOW_STAMP}.ts`;
const ARCHIVED = `${ARCHIVE}/${ENTRY}`;
const V_NOW = plainMain(NOW_STAMP);
/** An older version of `main.ts`, an hour before NOW. */
const OLD_STAMP = '20261204110000';
const OLD_ENTRY = mainEntry(OLD_STAMP);

/** A harness with archives on. */
function archived(options: HarnessOptions = {}, archive: ArchiveOptions = {}): ArchiveHarness {
  return harness({ ...options, archive });
}

/** Asks for a version of `file` with `text` as its content. */
function save(h: ArchiveHarness, text: string, extra: Partial<SaveRequest> = {}, file = SRC): ReturnType<ArchiveHarness['core']['saveVersion']> {
  return h.core.saveVersion(file, { kind: 'save', content: utf8(text), ...extra });
}

/** Moves the store's clock to `at` and asks for a version made at `at`. */
function requestAt(h: ArchiveHarness, at: number, text: string, extra: Partial<SaveRequest> = {}): ReturnType<ArchiveHarness['core']['saveVersion']> {
  h.now = at;
  return save(h, text, { time: at, ...extra });
}

/** The warnings that say a plain version was kept because of `kind` at `archivePath`. */
function keptWarnings(h: ArchiveHarness, archivePath: string, kind: string): string[] {
  return h.log.warnings.filter((line) => line.startsWith('Kept a plain version of ') && line.endsWith(`: couldn't write to ${archivePath} (${kind}).`));
}

// CRC-32 forging, so a test can make content of the same size and CRC as another with other bytes.
const CRC_TABLE: readonly number[] = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});
/** The table index of each top byte: the table's top bytes are all different. */
const INDEX_OF_TOP: readonly number[] = ((): number[] => {
  const index = new Array<number>(256).fill(0);
  CRC_TABLE.forEach((value, i) => {
    index[value >>> 24] = i;
  });
  return index;
})();

/** `prefix` and 4 more bytes, chosen so the whole has the CRC-32 `target`. */
function withCrc(prefix: Uint8Array, target: number): Uint8Array {
  let state = 0xffffffff;
  for (const byte of prefix) {
    state = ((CRC_TABLE[(state ^ byte) & 0xff] ?? 0) ^ (state >>> 8)) >>> 0;
  }
  // Walking back from the final register, each step's top byte names the table entry it used.
  const indices = [0, 0, 0, 0];
  let wanted = (target ^ 0xffffffff) >>> 0;
  for (let step = 3; step >= 0; step--) {
    const index = INDEX_OF_TOP[wanted >>> 24] ?? 0;
    indices[step] = index;
    wanted = (((wanted ^ (CRC_TABLE[index] ?? 0)) >>> 0) << 8) >>> 0;
  }
  const tail = new Uint8Array(4);
  indices.forEach((index, step) => {
    tail[step] = (state ^ index) & 0xff;
    state = ((CRC_TABLE[index] ?? 0) ^ (state >>> 8)) >>> 0;
  });
  const out = new Uint8Array(prefix.length + 4);
  out.set(prefix);
  out.set(tail, prefix.length);
  return out;
}

describe('HistoryCore archives: where a save lands', () => {
  it('appends a save to history-YYYY-MM.zip directly in the project root', async () => {
    const h = archived();
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'v1');
  });

  it('leaves nothing in the root but the archive after a save', async () => {
    const h = archived();
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(h.fs.filePaths(ROOT), [ARCHIVE]);
  });

  it('returns the version with its path through the archive', async () => {
    const h = archived();
    const outcome = savedVersion(await save(h, 'v1'));
    assert.equal(outcome.version.versionPath, ARCHIVED);
    assert.equal(outcome.version.timestamp, NOW_STAMP);
    assert.equal(outcome.version.time, NOW);
    assert.equal(outcome.version.kind, 'save');
  });

  it('sets the size of the archived version it returns', async () => {
    const h = archived();
    const outcome = savedVersion(await save(h, 'hello'));
    assert.equal(outcome.version.size, 5);
  });

  it('keeps binary content byte for byte in the entry', async () => {
    const h = archived();
    const bytes = new Uint8Array([0, 255, 13, 10, 0xc3, 0x28]);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: bytes }));
    assert.deepEqual(await h.archive.bytes(ARCHIVE, ENTRY), bytes);
  });

  it('keeps an empty file as an empty entry', async () => {
    const h = archived();
    savedVersion(await save(h, ''));
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), '');
  });

  it('names the entry of a file at the project root without a folder', async () => {
    const h = archived();
    savedVersion(await save(h, 'r', {}, '/w/alpha/README.md'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [`README_${NOW_STAMP}.md`]);
  });

  it('joins nested folders with / in the entry name', async () => {
    const h = archived();
    const outcome = savedVersion(await save(h, 'x', {}, '/w/alpha/src/deep/er/x.test.ts'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [`src/deep/er/x.test_${NOW_STAMP}.ts`]);
    assert.equal(outcome.version.versionPath, `${ARCHIVE}/src/deep/er/x.test_${NOW_STAMP}.ts`);
  });

  it('keeps unicode folder and file names in the entry name', async () => {
    const h = archived();
    savedVersion(await save(h, 'д', {}, '/w/alpha/документы/файл.md'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [`документы/файл_${NOW_STAMP}.md`]);
  });

  it('appends a beta file to the archive of the beta root', async () => {
    const h = archived();
    savedVersion(await save(h, 'u', {}, '/w/beta/src/util.ts'));
    assert.deepEqual(await h.archive.names('/w/beta/.history/history-2026-12.zip'), [`src/util_${NOW_STAMP}.ts`]);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it('appends to the archive in the root of folder mode', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const root = `${DATA}/alpha-${ALPHA_HASH}`;
    const outcome = savedVersion(await save(h, 'v1'));
    assert.deepEqual(await h.archive.names(`${root}/history-2026-12.zip`), [ENTRY]);
    assert.equal(outcome.version.versionPath, `${root}/history-2026-12.zip/${ENTRY}`);
  });

  it('still writes project.json next to the archive in folder mode', async () => {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.isFile(`${DATA}/alpha-${ALPHA_HASH}/project.json`), true);
  });

  it('appends a file outside every project to the archive in _external', async () => {
    const h = archived();
    const outcome = savedVersion(await save(h, 'todo', {}, '/tmp/notes/todo.txt'));
    const archive = `${FALLBACK}/_external/history-2026-12.zip`;
    assert.deepEqual(await h.archive.names(archive), [`tmp/notes/todo_${NOW_STAMP}.txt`]);
    assert.equal(outcome.version.versionPath, `${archive}/tmp/notes/todo_${NOW_STAMP}.txt`);
  });

  it("puts an original with a time in the previous month into that month's archive", async () => {
    const h = archived();
    const time = localTime(2026, 11, 30, 23, 59, 59);
    savedVersion(await save(h, 'before', { kind: 'original', time }));
    assert.deepEqual(await h.archive.names(NOVEMBER), [mainEntry('20261130235959'), mainEntry('20261130235959') + META]);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it('writes the sidecar entry of a labeled version next to it', async () => {
    const h = archived();
    savedVersion(await save(h, 'c', { kind: 'checkpoint', note: 'before refactor' }));
    assert.deepEqual(await h.archive.names(ARCHIVE), [ENTRY, ENTRY + META]);
    assert.deepEqual(JSON.parse(await h.archive.text(ARCHIVE, ENTRY + META)), { kind: 'checkpoint', note: 'before refactor' });
  });

  it("writes the source of an agent's save into its sidecar entry", async () => {
    const h = archived();
    savedVersion(await save(h, 'a', { source: 'agent' }));
    assert.deepEqual(JSON.parse(await h.archive.text(ARCHIVE, ENTRY + META)), { kind: 'save', source: 'agent' });
  });

  it('writes a version and its sidecar entry in one append', async () => {
    const h = archived();
    savedVersion(await save(h, 'c', { kind: 'checkpoint', note: 'n' }));
    assert.equal(h.archive.files.callsOf('write').filter((call) => call.path === ARCHIVE).length, 1);
  });

  it('writes no sidecar entry for a plain save', async () => {
    const h = archived();
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [ENTRY]);
  });

  it('appends a later save of the month to the same archive', async () => {
    const h = archived();
    savedVersion(await requestAt(h, NOW, 'v1'));
    savedVersion(await requestAt(h, NOW + 1 * SECOND, 'v2'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(0), mainEntryAt(1)]);
  });

  it('leaves no lock file behind after a save', async () => {
    const h = archived();
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.isFile(lockPathOf(ARCHIVE)), false);
  });
});

describe('HistoryCore archives: the same second', () => {
  it('replaces a same-second archived version at the tail with a request made at once', async () => {
    const h = archived();
    savedVersion(await save(h, 'a'));
    const outcome = savedVersion(await save(h, 'b'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'b');
    assert.equal(outcome.replaced?.versionPath, ARCHIVED);
  });

  it('replaces a same-second archived version that is not at the tail', async () => {
    const h = archived();
    savedVersion(await save(h, 'a'));
    savedVersion(await save(h, 'u', {}, UTIL));
    savedVersion(await save(h, 'b'));
    const names = (await h.archive.names(ARCHIVE)) ?? [];
    assert.deepEqual([...names].sort(), [ENTRY, UTIL_ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'b');
    assert.equal(await h.archive.text(ARCHIVE, UTIL_ENTRY), 'u');
  });

  it('reports the labeled version a plain save replaced with its kind', async () => {
    const h = archived();
    savedVersion(await save(h, 'c', { kind: 'checkpoint', note: 'n' }));
    const outcome = savedVersion(await save(h, 'b'));
    assert.equal(outcome.replaced?.kind, 'checkpoint');
    assert.equal(outcome.version.kind, 'save');
  });

  it('leaves a save sidecar entry when a plain save replaces a labeled archived version', async () => {
    const h = archived();
    savedVersion(await save(h, 'c', { kind: 'checkpoint', note: 'n' }));
    savedVersion(await save(h, 'b'));
    const names = (await h.archive.names(ARCHIVE)) ?? [];
    assert.deepEqual([...names].sort(), [ENTRY, ENTRY + META]);
    assert.deepEqual(JSON.parse(await h.archive.text(ARCHIVE, ENTRY + META)), { kind: 'save' });
  });

  it('lists the replaced labeled version as a plain save afterwards', async () => {
    const h = archived();
    savedVersion(await save(h, 'c', { kind: 'checkpoint', note: 'n' }));
    savedVersion(await save(h, 'b'));
    const versions = await h.core.listVersions(SRC);
    assert.deepEqual(pathsOf(versions), [ARCHIVED]);
    assert.equal(versions[0]?.kind, 'save');
    assert.equal(versions[0]?.note, undefined);
  });

  it("never replaces an agent's same-second archived checkpoint with a held write at the window's end", async () => {
    const h = archived({ settings: { mergeWindow: 5 } });
    const agentMeta = sidecarText({ kind: 'checkpoint', source: 'agent' });
    savedVersion(await requestAt(h, NOW, 'a'));
    assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'b')), { saved: false, reason: 'deferred' });
    await h.archive.otherWindow().update(ARCHIVE, (w) =>
      w.append(
        [
          { name: mainEntryAt(2), data: utf8('agent text'), mtimeMs: NOW + 2 * SECOND },
          { name: mainEntryAt(2) + META, data: utf8(agentMeta), mtimeMs: NOW + 2 * SECOND },
        ],
        'fail',
      ),
    );
    await h.timers.advanceTo(NOW + 5 * SECOND);
    assert.equal(await h.archive.text(ARCHIVE, mainEntryAt(2)), 'agent text');
    assert.equal(await h.archive.text(ARCHIVE, mainEntryAt(2) + META), agentMeta);
    assert.deepEqual(h.fs.filePaths(DIR), []);
  });

  it('replaces a same-second plain version and deletes it and its sidecar', async () => {
    const h = archived();
    h.fs.writeOutside(V_NOW, 'old');
    h.fs.writeOutside(V_NOW + META, sidecarText({ kind: 'checkpoint', note: 'kept plain' }));
    savedVersion(await save(h, 'new'));
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'new');
    assert.equal(h.fs.isFile(V_NOW), false);
    assert.equal(h.fs.isFile(V_NOW + META), false);
  });

  it('lists one version after it replaced a same-second plain version', async () => {
    const h = archived();
    h.fs.writeOutside(V_NOW, 'old');
    savedVersion(await save(h, 'new'));
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [ARCHIVED]);
  });

  it('keeps an entry in another spelling of the folder as its own version, as plain files do, on a volume that folds case', async () => {
    const h = archived({}, { volumeOf: async () => ({ foldsCase: true, foldsUnicode: false }) });
    const upper = `Src/main_${NOW_STAMP}.ts`;
    h.archive.plant(ARCHIVE, [{ name: upper, data: 'upper spelling' }]);
    const outcome = savedVersion(await save(h, 'v1'));
    assert.equal(outcome.replaced, undefined);
    assert.deepEqual(await h.archive.names(ARCHIVE), [upper, ENTRY]);
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)).sort(), [`${ARCHIVE}/${upper}`, ARCHIVED].sort());
  });
});

describe('HistoryCore archives: a same-second version in an older part of the month', () => {
  const LATER = mainEntry('20261204113000');

  /** Part 1 holds this second's version of main.ts and a version of util.ts; part 2, the latest, an older one of main.ts. */
  function twoParts(h: ArchiveHarness): void {
    h.archive.plant(ARCHIVE, [
      { name: ENTRY, data: 'old, same second' },
      { name: UTIL_ENTRY, data: 'util' },
    ]);
    h.archive.plant(PART_2, [{ name: LATER, data: 'later part' }]);
  }

  it('goes from the older part once the new version is in the latest part', async () => {
    const h = archived();
    twoParts(h);
    const outcome = savedVersion(await save(h, 'v1'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [UTIL_ENTRY]);
    assert.deepEqual(await h.archive.names(PART_2), [LATER, ENTRY]);
    assert.equal(outcome.version.versionPath, `${PART_2}/${ENTRY}`);
    assert.equal(outcome.replaced?.versionPath, ARCHIVED);
  });

  it('stays, with the save done and a debug line, when the older part is locked by a live process', async () => {
    const h = archived();
    twoParts(h);
    h.archive.plantLock(ARCHIVE);
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(await h.archive.names(PART_2), [LATER, ENTRY]);
    assert.deepEqual(await h.archive.names(ARCHIVE), [ENTRY, UTIL_ENTRY]);
    assert.ok(h.log.debugs.some((line) => line.includes(ARCHIVE)), 'a debug line names the older part');
    assert.deepEqual(h.log.warnings, []);
  });
});

describe('HistoryCore archives: skipUnchanged against an archived version', () => {
  it('skips content equal to the newest archived version', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'same' }]);
    const before = h.fs.bytes(ARCHIVE);
    assert.deepEqual(plain(await save(h, 'same')), { saved: false, reason: 'unchanged' });
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
  });

  it("skips content equal to the newest version in an earlier month's archive", async () => {
    const h = archived();
    h.archive.plant(NOVEMBER, [{ name: mainEntry('20261130100000'), data: 'same' }]);
    assert.deepEqual(plain(await save(h, 'same')), { saved: false, reason: 'unchanged' });
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it('saves content of another size without reading the archived entry', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'short' }]);
    const directory = await h.archive.directory(ARCHIVE);
    assert.ok(directory !== undefined);
    h.archive.files.clearCalls();
    savedVersion(await save(h, 'a longer text'));
    assert.deepEqual(h.archive.entryReads(ARCHIVE, directory), []);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'a longer text');
  });

  it('saves content of the same size and another CRC without reading the archived entry', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'abcd' }]);
    const directory = await h.archive.directory(ARCHIVE);
    assert.ok(directory !== undefined);
    h.archive.files.clearCalls();
    savedVersion(await save(h, 'abce'));
    assert.deepEqual(h.archive.entryReads(ARCHIVE, directory), []);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'abce');
  });

  it('saves content of the same size and CRC with other bytes', async () => {
    const h = archived();
    const archivedBytes = utf8('abcdefghijklmnop');
    const content = withCrc(utf8('ABCDEFGHIJKL'), crc32(archivedBytes));
    assert.equal(content.length, archivedBytes.length);
    assert.equal(crc32(content), crc32(archivedBytes));
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: archivedBytes }]);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    assert.deepEqual(await h.archive.bytes(ARCHIVE, ENTRY), content);
  });

  it('compares with the newest version, not an older archived one', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [
      { name: mainEntry('20261204100000'), data: 'older' },
      { name: OLD_ENTRY, data: 'newer' },
    ]);
    savedVersion(await save(h, 'older'));
    assert.equal(await h.archive.text(ARCHIVE, ENTRY), 'older');
  });

  it('skips a disk change equal to the newest archived version with skipUnchanged off', async () => {
    const h = archived({ settings: { skipUnchanged: false } });
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'same' }]);
    assert.deepEqual(plain(await save(h, 'same', { kind: 'disk' })), { saved: false, reason: 'unchanged' });
    assert.deepEqual(await h.archive.names(ARCHIVE), [OLD_ENTRY]);
  });

  it('saves content equal to the newest archived version with force', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'same' }]);
    savedVersion(await save(h, 'same', { kind: 'checkpoint', force: true }));
    assert.deepEqual(await h.archive.names(ARCHIVE), [OLD_ENTRY, ENTRY, ENTRY + META]);
  });

  it("writes a window's first save and its held save both into the archive", async () => {
    const h = archived({ settings: { mergeWindow: 60 } });
    savedVersion(await requestAt(h, NOW, 'v1'));
    assert.deepEqual(plain(await requestAt(h, NOW + 30 * SECOND, 'v2')), { saved: false, reason: 'deferred' });
    await h.timers.advanceTo(NOW + 60 * SECOND);
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(0), mainEntryAt(30)]);
    assert.equal(await h.archive.text(ARCHIVE, mainEntryAt(30)), 'v2');
    assert.deepEqual(h.fs.filePaths(DIR), []);
  });
});

describe('HistoryCore archives: fallbacks that keep a plain version', () => {
  it("keeps a plain version when a live process holds the archive's lock", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    h.archive.plantLock(ARCHIVE);
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.equal(h.fs.isFile(V_NOW + META), false);
    assert.deepEqual(await h.archive.names(ARCHIVE), [OLD_ENTRY]);
  });

  it('returns the plain version it kept on a lock timeout', async () => {
    const h = archived();
    h.archive.plantLock(ARCHIVE);
    const outcome = savedVersion(await save(h, 'v1'));
    assert.equal(outcome.version.versionPath, V_NOW);
  });

  it('logs one warning per archive and kind for lock timeouts', async () => {
    const h = archived();
    h.archive.plantLock(ARCHIVE);
    savedVersion(await save(h, 'v1'));
    savedVersion(await save(h, 'u', {}, UTIL));
    assert.deepEqual(keptWarnings(h, ARCHIVE, 'lockTimeout'), [`Kept a plain version of ${SRC}: couldn't write to ${ARCHIVE} (lockTimeout).`]);
  });

  it('keeps a labeled plain version with its sidecar file on a lock timeout', async () => {
    const h = archived();
    h.archive.plantLock(ARCHIVE);
    savedVersion(await save(h, 'c', { kind: 'checkpoint', note: 'n' }));
    assert.equal(h.fs.text(V_NOW), 'c');
    assert.equal(h.fs.text(V_NOW + META), sidecarText({ kind: 'checkpoint', note: 'n' }));
  });

  it("keeps a plain version while a second window holds the archive's lock", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    const gate = deferred();
    const other = h.archive.otherWindow().update(ARCHIVE, async () => {
      await gate.promise;
    });
    try {
      await until(() => h.fs.isFile(lockPathOf(ARCHIVE)), 'the second window to hold the lock');
      savedVersion(await save(h, 'v1'));
    } finally {
      gate.resolve();
      await other;
    }
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.equal(keptWarnings(h, ARCHIVE, 'lockTimeout').length, 1);
  });

  it("keeps a plain version when the archive can't be opened for writing (io)", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    h.archive.files.failNext('openWrite', ARCHIVE);
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.deepEqual(keptWarnings(h, ARCHIVE, 'io'), [`Kept a plain version of ${SRC}: couldn't write to ${ARCHIVE} (io).`]);
  });

  it('keeps a plain version when another program keeps changing the archive under the write (conflict)', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    let changes = 0;
    // Every look at the open file finds it changed in place since the directory was read, so every rerun conflicts again.
    h.archive.files.before = (call) => {
      if (call.op === 'fstat' && call.path === ARCHIVE) {
        changes += 1;
        h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }, ...Array.from({ length: changes }, (_, i) => ({ name: `src/other${i}.ts`, data: `change ${i}` }))]);
      }
    };
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.equal(keptWarnings(h, ARCHIVE, 'conflict').length, 1);
  });

  it('keeps a plain version when the archive is replaced under every run of the write (moved)', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    let swaps = 0;
    // Another program renames its own file over the archive just as the first write starts, in every run.
    h.archive.files.before = (call) => {
      if (call.op === 'write' && call.path === ARCHIVE) {
        swaps += 1;
        h.fs.deleteOutside(ARCHIVE);
        // Asking for the file's number now makes the port forget the old file, so the next one is a new file.
        h.archive.files.inoOf(ARCHIVE);
        h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }, { name: `src/swap${swaps}.ts`, data: 'x' }]);
      }
    };
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.equal(keptWarnings(h, ARCHIVE, 'moved').length, 1);
  });

  it('keeps a plain version of content over maxEntryBytes (tooLarge)', async () => {
    const h = archived({}, { tunables: { maxEntryBytes: 8 } });
    savedVersion(await save(h, 'more than eight bytes'));
    assert.equal(h.fs.text(V_NOW), 'more than eight bytes');
    assert.equal(h.fs.isFile(ARCHIVE), false);
    assert.equal(keptWarnings(h, ARCHIVE, 'tooLarge').length, 1);
  });

  it("keeps a plain version when a damaged archive can't be rebuilt (broken)", async () => {
    const h = archived();
    h.fs.writeOutside(ARCHIVE, 'this is not a zip archive at all');
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.equal(h.fs.text(ARCHIVE), 'this is not a zip archive at all');
    assert.equal(keptWarnings(h, ARCHIVE, 'broken').length, 1);
  });

  it('keeps a plain version where archives may not be written and writes nothing to a damaged archive there', async () => {
    const h = archived({}, { mayWriteArchives: () => false });
    h.fs.writeOutside(ARCHIVE, 'this is not a zip archive at all');
    h.archive.files.clearCalls();
    savedVersion(await save(h, 'v1'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.deepEqual(h.archive.files.writesAround(ARCHIVE), []);
    assert.equal(h.fs.text(ARCHIVE), 'this is not a zip archive at all');
  });

  it('keeps a plain version where archives may not be written and still lists the archived ones', async () => {
    const h = archived({}, { mayWriteArchives: () => false });
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    const before = h.fs.bytes(ARCHIVE);
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [V_NOW, `${ARCHIVE}/${OLD_ENTRY}`]);
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
  });

  it('writes a plain version with storage.archive off', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    const before = h.fs.bytes(ARCHIVE);
    const outcome = savedVersion(await save(h, 'v1'));
    assert.equal(outcome.version.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.deepEqual(h.fs.bytes(ARCHIVE), before);
  });

  it('still lists archived versions with storage.archive off', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'old' }]);
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(pathsOf(await h.core.listVersions(SRC)), [V_NOW, `${ARCHIVE}/${OLD_ENTRY}`]);
  });

  it('logs no warning with storage.archive off', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(h.log.warnings, []);
  });

  it('writes a plain version without archive deps', async () => {
    const h = harness();
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('v1') }));
    assert.equal(outcome.version.versionPath, V_NOW);
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });

  it("keeps plain versions when a folder of history is at the month's archive path", async () => {
    const h = archived();
    h.fs.writeOutside(`${ARCHIVE}/notes_20261201000000.md`, 'history of a folder named like an archive');
    savedVersion(await requestAt(h, NOW, 'v1'));
    savedVersion(await requestAt(h, NOW + 1 * SECOND, 'v2'));
    assert.equal(h.fs.text(V_NOW), 'v1');
    assert.equal(h.fs.text(plainMain(stamp(2026, 12, 4, 12, 0, 1))), 'v2');
    assert.equal(h.fs.text(`${ARCHIVE}/notes_20261201000000.md`), 'history of a folder named like an archive');
  });

  it("warns once that a folder at the month's archive path keeps the month in plain files", async () => {
    const h = archived();
    h.fs.mkdirOutside(ARCHIVE);
    savedVersion(await requestAt(h, NOW, 'v1'));
    savedVersion(await requestAt(h, NOW + 1 * SECOND, 'v2'));
    savedVersion(await requestAt(h, NOW + 2 * SECOND, 'u', {}));
    const lines = h.log.warnings.filter((line) => line.includes('is a folder of history'));
    assert.deepEqual(lines, [`${ARCHIVE} is a folder of history, so 2026-12 stays in plain files.`]);
  });
});

describe('HistoryCore archives: a full month', () => {
  it('continues in history-YYYY-MM.2.zip when the month archive is full', async () => {
    const h = archived({}, { tunables: { maxEntries: 2 } });
    for (const seconds of [0, 1, 2]) {
      savedVersion(await requestAt(h, NOW + seconds * SECOND, `v${seconds}`));
    }
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(0), mainEntryAt(1)]);
    assert.deepEqual(await h.archive.names(PART_2), [mainEntryAt(2)]);
  });

  it('returns the version with its path through part 2', async () => {
    const h = archived({}, { tunables: { maxEntries: 2 } });
    savedVersion(await requestAt(h, NOW, 'v0'));
    savedVersion(await requestAt(h, NOW + 1 * SECOND, 'v1'));
    const outcome = savedVersion(await requestAt(h, NOW + 2 * SECOND, 'v2'));
    assert.equal(outcome.version.versionPath, `${PART_2}/${mainEntryAt(2)}`);
  });

  it('saves later versions of the month into part 2', async () => {
    const h = archived({}, { tunables: { maxEntries: 2 } });
    for (const seconds of [0, 1, 2, 3]) {
      savedVersion(await requestAt(h, NOW + seconds * SECOND, `v${seconds}`));
    }
    assert.deepEqual(await h.archive.names(ARCHIVE), [mainEntryAt(0), mainEntryAt(1)]);
    assert.deepEqual(await h.archive.names(PART_2), [mainEntryAt(2), mainEntryAt(3)]);
  });

  it('starts in the highest part of the month that exists', async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: OLD_ENTRY, data: 'one' }]);
    h.archive.plant(PART_2, [{ name: mainEntry('20261204113000'), data: 'two' }]);
    savedVersion(await save(h, 'v1'));
    assert.deepEqual(await h.archive.names(ARCHIVE), [OLD_ENTRY]);
    assert.deepEqual(await h.archive.names(PART_2), [mainEntry('20261204113000'), ENTRY]);
  });
});

describe('HistoryCore archives: a name taken in the archive', () => {
  it("rejects a save whose entry name is a folder in the month's archive", async () => {
    const h = archived();
    h.archive.plant(ARCHIVE, [{ name: `${ENTRY}/x`, data: 'x' }]);
    await assert.rejects(save(h, 'v1'));
    assert.equal(h.fs.isFile(V_NOW), false);
  });
});
