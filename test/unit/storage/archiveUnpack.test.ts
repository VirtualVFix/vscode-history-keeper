// HistoryCore.unpack (History: Unpack Archives): every archived version of the roots this window may write becomes a
// plain version file with its sidecar, written create-if-absent (HK-01), and each archive is rewritten without what was
// extracted or deleted when nothing is left. Over the fake disk and the archive port bridge.
import * as assert from 'node:assert/strict';
import type { UnpackReport } from '../../../src/contracts';
import { lockPathOf } from '../../../src/core/archive/names';
import type { Version } from '../../../src/model';
import { ARCHIVE_WRITE_OPS, type ArchiveCall } from './fakeArchiveFiles';
import { FakeFileSystem, type FsCall } from './fakeFileSystem';
import { assertReadStopsAt, growBeforeRead, GROWN } from './growingFiles';
import {
  ALPHA_HASH,
  DATA,
  FALLBACK,
  NOW_STAMP,
  harness,
  savedVersion,
  sidecarText,
  utf8,
  type ArchiveHarness,
  type ArchiveOptions,
  type HarnessOptions,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const UTIL = '/w/alpha/src/util.ts';
const UNICODE_SRC = '/w/alpha/документы/файл.md';
const EXTERNAL_SRC = '/tmp/notes/todo.txt';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const META = '.meta.json';

const NOVEMBER = `${ROOT}/history-2026-11.zip`;
const DECEMBER = `${ROOT}/history-2026-12.zip`;
const DECEMBER_2 = `${ROOT}/history-2026-12.2.zip`;
const BETA_ROOT = '/w/beta/.history';
const BETA_DECEMBER = `${BETA_ROOT}/history-2026-12.zip`;
const EXTERNAL_ROOT = `${FALLBACK}/_external`;
const EXTERNAL_DECEMBER = `${EXTERNAL_ROOT}/history-2026-12.zip`;

const T_NOV = '20261120100000';
const T_DEC2 = '20261202100000';
const T_DEC3 = '20261203100000';

const ELSEWHERE = '/elsewhere';
const OUTSIDE_DIR = `${ELSEWHERE}/data`;

/** The entry name of `main.ts` at a timestamp. */
function mainEntry(timestamp: string): string {
  return `src/main_${timestamp}.ts`;
}

/** The entry name of `util.ts` at a timestamp. */
function utilEntry(timestamp: string): string {
  return `src/util_${timestamp}.ts`;
}

/** The plain version path of `main.ts` at a timestamp. */
function plainMain(timestamp: string): string {
  return `${DIR}/main_${timestamp}.ts`;
}

/** The plain version path of `util.ts` at a timestamp. */
function plainUtil(timestamp: string): string {
  return `${DIR}/util_${timestamp}.ts`;
}

/** The path through `archivePath` that stands for `entryName`. */
function through(archivePath: string, entryName: string): string {
  return `${archivePath}/${entryName}`;
}

/**
 * `length` bytes that look random, the same for the same seed, with every byte value likely: binary content that must
 * come out byte for byte.
 */
function noise(seed: number, length = 300): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** A harness with archives on. */
function archived(options: HarnessOptions = {}, archive: ArchiveOptions = {}): ArchiveHarness {
  return harness({ ...options, archive });
}

/** The warnings that name `text`. */
function warningsNaming(h: ArchiveHarness, text: string): string[] {
  return h.log.warnings.filter((line) => line.includes(text));
}

/** Every file outside `folder` with its text, for checking that nothing there changed. */
function filesOutside(fs: FakeFileSystem, folder: string): Record<string, string> {
  return Object.fromEntries(Object.entries(fs.snapshot()).filter(([filePath]) => !filePath.startsWith(folder + '/')));
}

/** Every file under `folder` with its text. */
function filesUnder(fs: FakeFileSystem, folder: string): Record<string, string> {
  return Object.fromEntries(Object.entries(fs.snapshot()).filter(([filePath]) => filePath.startsWith(folder + '/')));
}

/** What a user sees of a version in the list, without where it is stored. */
interface ListedFacts {
  readonly timestamp: string;
  readonly kind: string;
  readonly note: string | undefined;
  readonly source: string | undefined;
}

/** The listed facts of these versions, in order. */
function factsOf(versions: readonly Version[]): ListedFacts[] {
  return versions.map((v) => ({ timestamp: v.timestamp, kind: v.kind, note: v.note, source: v.source }));
}

/** Whether a version path runs through an archive file. */
function isArchivedPath(versionPath: string): boolean {
  return /\/history-\d{4}-\d{2}(?:\.\d+)?\.zip\//.test(versionPath);
}

/** Whether a call puts something at `target`: a rename or a hard link onto it, or an exclusive create of it. */
function publishes(call: FsCall, target: string): boolean {
  return ((call.op === 'rename' || call.op === 'linkNew') && call.to === target) || (call.op === 'createNew' && call.path === target);
}

/** Whether the arrival armed by `arriveAtPublish` ran. */
interface Arrival {
  readonly ran: () => boolean;
}

/**
 * Runs `arrive` (an outside change) once, where the publish of `target` leaves room for it: inside a no-overwrite rename
 * onto `target`, after the rename's check that the name is free, as the host's provider does, so the rename then replaces
 * what arrived; or right before a hard link or an exclusive create of `target`, which have no such gap and fail on it.
 */
function arriveAtPublish(h: ArchiveHarness, target: string, arrive: () => void): Arrival {
  let ran = false;
  const once = (): void => {
    if (!ran) {
      ran = true;
      arrive();
    }
  };
  h.fs.onRenameGap((call) => call.to === target, once);
  h.fs.onNext(['linkNew', 'createNew'], (call) => publishes(call, target), once);
  return { ran: () => ran };
}

const CHECKPOINT_META = sidecarText({ kind: 'checkpoint', note: 'before refactor', source: 'agent' });
const ORIGINAL_META = sidecarText({ kind: 'original' });
const DISK_META = sidecarText({ kind: 'disk', source: 'agent' });
const UTIL_BYTES = noise(1);
const UNICODE_ENTRY = `документы/файл_${T_DEC3}.md`;
const EXTERNAL_ENTRY = `tmp/notes/todo_${T_DEC2}.txt`;

/** The source files the every-root fixture has history for. */
const FIXTURE_SOURCES = [SRC, UTIL, UNICODE_SRC, EXTERNAL_SRC];

/**
 * Archives in alpha's project root (November and December) and in `_external`: plain saves, a labeled checkpoint by an
 * agent, an original, binary content, an empty file, a unicode folder and file name.
 */
function plantEveryRoot(h: ArchiveHarness): void {
  h.archive.plant(NOVEMBER, [
    { name: mainEntry(T_NOV), data: 'november' },
    { name: mainEntry(T_NOV) + META, data: ORIGINAL_META },
  ]);
  h.archive.plant(DECEMBER, [
    { name: mainEntry(T_DEC2), data: 'checkpoint text' },
    { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
    { name: utilEntry(T_DEC3), data: UTIL_BYTES },
    { name: mainEntry(T_DEC3), data: '' },
    { name: UNICODE_ENTRY, data: 'д' },
  ]);
  h.archive.plant(EXTERNAL_DECEMBER, [
    { name: EXTERNAL_ENTRY, data: 'todo' },
    { name: EXTERNAL_ENTRY + META, data: DISK_META },
  ]);
}

/** Every plain file the every-root fixture should turn into, with its bytes. */
const FIXTURE_PLAIN: readonly (readonly [string, Uint8Array])[] = [
  [plainMain(T_NOV), utf8('november')],
  [plainMain(T_DEC2), utf8('checkpoint text')],
  [plainUtil(T_DEC3), UTIL_BYTES],
  [plainMain(T_DEC3), new Uint8Array(0)],
  [`${ROOT}/${UNICODE_ENTRY}`, utf8('д')],
  [`${EXTERNAL_ROOT}/${EXTERNAL_ENTRY}`, utf8('todo')],
];

/** Every plain sidecar the every-root fixture should turn into, with its text. */
const FIXTURE_SIDECARS: readonly (readonly [string, string])[] = [
  [plainMain(T_NOV) + META, ORIGINAL_META],
  [plainMain(T_DEC2) + META, CHECKPOINT_META],
  [`${EXTERNAL_ROOT}/${EXTERNAL_ENTRY}${META}`, DISK_META],
];

describe('HistoryCore unpack: every root', () => {
  it('writes every archived version to its plain path with the same bytes', async () => {
    const h = archived();
    plantEveryRoot(h);
    await h.core.unpack();
    for (const [plainPath, bytes] of FIXTURE_PLAIN) {
      assert.deepEqual(h.fs.bytes(plainPath), bytes, plainPath);
    }
  });

  it('writes each sidecar entry next to its plain version with the same bytes', async () => {
    const h = archived();
    plantEveryRoot(h);
    await h.core.unpack();
    for (const [sidecarPath, text] of FIXTURE_SIDECARS) {
      assert.equal(h.fs.text(sidecarPath), text, sidecarPath);
    }
  });

  it('writes no sidecar for a version that had none in the archive', async () => {
    const h = archived();
    plantEveryRoot(h);
    await h.core.unpack();
    assert.equal(h.fs.isFile(plainUtil(T_DEC3)), true, 'the version itself was extracted');
    assert.equal(h.fs.isFile(plainUtil(T_DEC3) + META), false);
    assert.equal(h.fs.isFile(plainMain(T_DEC3) + META), false);
  });

  it('deletes every archive it emptied and leaves no lock file behind', async () => {
    const h = archived();
    plantEveryRoot(h);
    await h.core.unpack();
    for (const archivePath of [NOVEMBER, DECEMBER, EXTERNAL_DECEMBER]) {
      assert.equal(h.fs.isFile(archivePath), false, archivePath);
      assert.equal(h.fs.isFile(lockPathOf(archivePath)), false, lockPathOf(archivePath));
    }
  });

  it('lists the same versions afterwards, each once, with the same kind, note and source, now as plain files', async () => {
    const h = archived();
    plantEveryRoot(h);
    const before = await Promise.all(FIXTURE_SOURCES.map(async (source) => factsOf(await h.core.listVersions(source))));
    assert.equal(before.flat().length, 6, 'setup: the fixture lists six versions');
    await h.core.unpack();
    const listed = await Promise.all(FIXTURE_SOURCES.map((source) => h.core.listVersions(source)));
    assert.deepEqual(
      listed.flat().filter((version) => isArchivedPath(version.versionPath)).map((version) => version.versionPath),
      [],
    );
    assert.deepEqual(listed.map(factsOf), before);
  });

  it('returns the count of versions extracted, not counting sidecars, and an empty left', async () => {
    const h = archived();
    plantEveryRoot(h);
    const report: UnpackReport = await h.core.unpack();
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 6, left: [] });
  });

  it('tells the view about the change once', async () => {
    const h = archived();
    plantEveryRoot(h);
    await h.core.unpack();
    assert.equal(h.changes.length, 1, JSON.stringify(h.changes));
  });

  it('unpacks while storage.archive is off', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    plantEveryRoot(h);
    const report = await h.core.unpack();
    assert.equal(report.extracted, 6);
    assert.equal(h.fs.isFile(DECEMBER), false);
    assert.deepEqual(h.fs.bytes(plainUtil(T_DEC3)), UTIL_BYTES);
  });

  it("unpacks beta's root too", async () => {
    const h = archived();
    h.archive.plant(BETA_DECEMBER, [{ name: `src/util_${T_DEC2}.ts`, data: 'beta util' }]);
    const report = await h.core.unpack();
    assert.equal(report.extracted, 1);
    assert.equal(h.fs.text(`${BETA_ROOT}/src/util_${T_DEC2}.ts`), 'beta util');
    assert.equal(h.fs.isFile(BETA_DECEMBER), false);
  });
});

describe('HistoryCore unpack: folder mode', () => {
  const FOLDER_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
  const FOLDER_NOVEMBER = `${FOLDER_ROOT}/history-2026-11.zip`;
  const FOLDER_DECEMBER = `${FOLDER_ROOT}/history-2026-12.zip`;
  const FOLDER_EXTERNAL = `${DATA}/_external`;
  const FOLDER_EXTERNAL_DECEMBER = `${FOLDER_EXTERNAL}/history-2026-12.zip`;

  /** A folder mode harness whose alpha root holds a save made now (with its project.json), November, and an `_external` archive. */
  async function folderMode(): Promise<ArchiveHarness> {
    const h = archived({ settings: { storageMode: 'folder', storageFolder: DATA } });
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8('saved now') }));
    assert.deepEqual(await h.archive.names(FOLDER_DECEMBER), [mainEntry(NOW_STAMP)], 'setup: the save went into the archive');
    h.archive.plant(FOLDER_NOVEMBER, [
      { name: mainEntry(T_NOV), data: 'november' },
      { name: mainEntry(T_NOV) + META, data: CHECKPOINT_META },
    ]);
    h.archive.plant(FOLDER_EXTERNAL_DECEMBER, [{ name: EXTERNAL_ENTRY, data: 'todo' }]);
    return h;
  }

  it('writes the versions of a folder mode root and its _external root to their plain paths', async () => {
    const h = await folderMode();
    await h.core.unpack();
    assert.equal(h.fs.text(`${FOLDER_ROOT}/src/main_${NOW_STAMP}.ts`), 'saved now');
    assert.equal(h.fs.text(`${FOLDER_ROOT}/src/main_${T_NOV}.ts`), 'november');
    assert.equal(h.fs.text(`${FOLDER_ROOT}/src/main_${T_NOV}.ts${META}`), CHECKPOINT_META);
    assert.equal(h.fs.text(`${FOLDER_EXTERNAL}/${EXTERNAL_ENTRY}`), 'todo');
  });

  it('deletes the archives of a folder mode root and keeps its project.json', async () => {
    const h = await folderMode();
    const identity = h.fs.text(`${FOLDER_ROOT}/project.json`);
    assert.ok(identity !== undefined, 'setup: the save wrote project.json');
    await h.core.unpack();
    assert.equal(h.fs.isFile(FOLDER_NOVEMBER), false);
    assert.equal(h.fs.isFile(FOLDER_DECEMBER), false);
    assert.equal(h.fs.isFile(FOLDER_EXTERNAL_DECEMBER), false);
    assert.equal(h.fs.text(`${FOLDER_ROOT}/project.json`), identity);
  });

  it('returns the count of versions extracted in folder mode', async () => {
    const h = await folderMode();
    const report = await h.core.unpack();
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 3, left: [] });
  });
});

describe('HistoryCore unpack: a plain file already at the path (HK-01)', () => {
  /** December with a version of main.ts whose plain path holds `plainText`, and a version of util.ts that is free. */
  function taken(plainText: string, labeled = false): ArchiveHarness {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      ...(labeled ? [{ name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META }] : []),
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    h.fs.writeOutside(plainMain(T_DEC2), plainText);
    return h;
  }

  it('HK-01: never replaces a plain file with other bytes at the path, and extracts the rest', async () => {
    const h = taken('the user bytes');
    await h.core.unpack();
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'the user bytes');
    assert.equal(h.fs.text(plainUtil(T_DEC3)), 'util', 'the free version was extracted');
  });

  it('HK-01: keeps the version whose path is taken in the archive, rewritten without what it extracted', async () => {
    const h = taken('the user bytes');
    await h.core.unpack();
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
    assert.equal(await h.archive.text(DECEMBER, mainEntry(T_DEC2)), 'archived');
  });

  it('HK-01: reports the version whose path is taken in left, by its path through the archive', async () => {
    const h = taken('the user bytes');
    const report = await h.core.unpack();
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(DECEMBER, mainEntry(T_DEC2))] });
  });

  it('HK-01: names the version whose path is taken in a warning', async () => {
    const h = taken('the user bytes');
    await h.core.unpack();
    assert.ok(warningsNaming(h, through(DECEMBER, mainEntry(T_DEC2))).length >= 1, JSON.stringify(h.log.warnings));
  });

  it("HK-01: keeps a labeled version's sidecar entry with it in the archive and gives the user's file no label", async () => {
    const h = taken('the user bytes', true);
    const report = await h.core.unpack();
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2), mainEntry(T_DEC2) + META]);
    assert.equal(h.fs.isFile(plainMain(T_DEC2) + META), false);
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
  });

  it('counts a plain file with the same bytes at the path as extracted and drops the entry', async () => {
    const h = taken('archived');
    const report = await h.core.unpack();
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 2, left: [] });
    assert.equal(h.fs.isFile(DECEMBER), false);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'archived');
  });

  it('HK-37: reads a plain file at the path only up to the archived size and one byte more, and keeps it and the entry when it grew after the stat', async () => {
    const h = taken('archived');
    const growth = growBeforeRead(h.fs, (filePath) => filePath === plainMain(T_DEC2));
    const report = await h.core.unpack();
    assert.equal(growth.grownPath(), plainMain(T_DEC2), 'setup: the plain file at the path was never read');
    assertReadStopsAt(h.fs, plainMain(T_DEC2), 'archived'.length + 1);
    assert.equal(h.fs.text(plainMain(T_DEC2)), GROWN);
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
  });

  /**
   * December with a version of main.ts (labeled when `labeled`) and a version of util.ts; `arrive` runs at the publish of
   * main.ts, after the check that its name is free (see `arriveAtPublish`).
   */
  function arrivingAtPublish(labeled: boolean, arrive: (h: ArchiveHarness, target: string) => void): { h: ArchiveHarness; arrival: Arrival } {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      ...(labeled ? [{ name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META }] : []),
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    const target = plainMain(T_DEC2);
    return { h, arrival: arriveAtPublish(h, target, () => arrive(h, target)) };
  }

  /** Another program writes a file at the version's name. */
  const fileArrives = (h: ArchiveHarness, target: string): void => h.fs.writeOutside(target, 'arrived late');
  /** Another program makes a folder at the version's name. */
  const folderArrives = (h: ArchiveHarness, target: string): void => h.fs.mkdirOutside(target);

  it("HK-01: keeps the exact bytes of a file that arrives at the version's name between the check and the publish", async () => {
    const { h, arrival } = arrivingAtPublish(false, fileArrives);
    await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'arrived late');
  });

  it('HK-01: keeps a version in the archive when a file arrives at its name between the check and the publish, and reports it in left', async () => {
    const { h, arrival } = arrivingAtPublish(false, fileArrives);
    const report = await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
  });

  it('HK-01: never labels a file that takes the name of a labeled version between the check and the publish, and keeps the pair in the archive', async () => {
    const { h, arrival } = arrivingAtPublish(true, fileArrives);
    await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'arrived late');
    assert.equal(h.fs.isFile(plainMain(T_DEC2) + META), false, 'the late file got the archived label');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2), mainEntry(T_DEC2) + META]);
  });

  it("HK-01: refuses to publish onto a folder that takes the version's name between the check and the publish, and leaves the folder empty", async () => {
    const { h, arrival } = arrivingAtPublish(true, folderArrives);
    await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.equal(h.fs.isFolder(plainMain(T_DEC2)), true, 'the folder that arrived was replaced');
    assert.deepEqual(h.fs.namesIn(plainMain(T_DEC2)), []);
  });

  it('HK-01: leaves no label and no partial file of the version when a folder takes its name between the check and the publish', async () => {
    const { h, arrival } = arrivingAtPublish(true, folderArrives);
    await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.deepEqual(h.fs.filePaths(DIR), [plainUtil(T_DEC3)]);
  });

  it('HK-01: keeps a version and its label entry in the archive when a folder takes its name between the check and the publish, and reports it in left', async () => {
    const { h, arrival } = arrivingAtPublish(true, folderArrives);
    const report = await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2), mainEntry(T_DEC2) + META]);
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(DECEMBER, mainEntry(T_DEC2))] });
  });

  it('HK-01: never publishes a version or its label by a rename onto its name', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
    ]);
    const target = plainMain(T_DEC2);
    await h.core.unpack();
    assert.equal(h.fs.text(target), 'archived', 'setup: the version was not extracted');
    assert.deepEqual(
      h.fs
        .callsOf('rename')
        .filter((call) => call.to === target || call.to === target + META)
        .map((call) => `${call.path} -> ${call.to ?? ''}`),
      [],
    );
  });

  for (const code of ['EPERM', 'ENOTSUP', 'ENOSYS']) {
    it(`HK-01: publishes the version and its label by an exclusive create where the volume refuses hard links (${code})`, async () => {
      const h = archived();
      h.archive.plant(DECEMBER, [
        { name: mainEntry(T_DEC2), data: 'archived' },
        { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
      ]);
      const target = plainMain(T_DEC2);
      for (const name of [target, target + META]) {
        h.fs.failNext('linkNew', (call: FsCall) => call.to === name, code);
      }
      await h.core.unpack();
      assert.deepEqual(
        h.fs
          .callsOf('createNew')
          .map((call) => call.path)
          .filter((filePath) => filePath === target || filePath === target + META)
          .sort(),
        [target, target + META].sort(),
      );
      assert.deepEqual({ version: h.fs.text(target), label: h.fs.text(target + META) }, { version: 'archived', label: CHECKPOINT_META });
      assert.equal(h.fs.isFile(DECEMBER), false);
    });
  }

  it('HK-01: changes nothing of a labeled version, in the archive or at its names, when its exclusive publish fails', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    const target = plainMain(T_DEC2);
    h.fs.failNext('linkNew', (call: FsCall) => call.to === target);
    await h.core.unpack();
    assert.equal(h.fs.text(plainUtil(T_DEC3)), 'util', 'setup: the free version was not extracted');
    assert.deepEqual(
      { archived: await h.archive.names(DECEMBER), version: h.fs.isFile(target), label: h.fs.isFile(target + META) },
      { archived: [mainEntry(T_DEC2), mainEntry(T_DEC2) + META], version: false, label: false },
    );
  });

  it('keeps a version whose plain path is a folder in the archive and reports it in left', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    h.fs.mkdirOutside(plainMain(T_DEC2));
    const report = await h.core.unpack();
    assert.equal(h.fs.isFolder(plainMain(T_DEC2)), true);
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(DECEMBER, mainEntry(T_DEC2))] });
  });
});

describe('HistoryCore unpack: an exclusive create that fails where the volume has no hard links (HK-01)', () => {
  const target = plainMain(T_DEC2);

  /** December with one version of main.ts, on a volume that refuses the hard link that publishes it. */
  function withoutHardLinks(): ArchiveHarness {
    const h = archived();
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'archived' }]);
    h.fs.failNext('linkNew', (call: FsCall) => call.to === target, 'EPERM');
    return h;
  }

  /** Whether the exclusive create of the version's name was reached, so a test knows its failure was armed on the right path. */
  function created(h: ArchiveHarness): boolean {
    return h.fs.callsOf('createNew').some((call) => call.path === target);
  }

  /** The state a later Unpack needs: nothing at the name, the version still in the archive. */
  async function assertNothingLeft(h: ArchiveHarness): Promise<void> {
    assert.equal(h.fs.isFile(target), false, 'a partial or unflushed file stays at the version name');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
  }

  /** A second Unpack on the same disk: the version must come out with its bytes and no conflict. */
  async function assertRetryUnpacks(h: ArchiveHarness): Promise<void> {
    const report = await h.core.unpack();
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [] });
    assert.equal(h.fs.text(target), 'archived');
    assert.equal(h.fs.isFile(DECEMBER), false);
  }

  it('HK-01: leaves no file at the version name when the exclusive create stops part way (ENOSPC), and keeps the version in the archive', async () => {
    const h = withoutHardLinks();
    h.fs.failWritePartWay((filePath) => filePath === target, undefined, 'ENOSPC');
    await h.core.unpack();
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    await assertNothingLeft(h);
  });

  it('HK-01: still reports the failed exclusive create in left, with its error', async () => {
    const h = withoutHardLinks();
    h.fs.failWritePartWay((filePath) => filePath === target, undefined, 'ENOSPC');
    const report = await h.core.unpack();
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
    const [line = ''] = warningsNaming(h, through(DECEMBER, mainEntry(T_DEC2)));
    assert.ok(line.includes('ENOSPC'), JSON.stringify(h.log.warnings));
  });

  it('HK-01: unpacks the version on the next run after an exclusive create stopped part way', async () => {
    const h = withoutHardLinks();
    h.fs.failWritePartWay((filePath) => filePath === target, undefined, 'ENOSPC');
    await h.core.unpack();
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    await assertRetryUnpacks(h);
  });

  it('HK-01: leaves no file at the version name when flushing the exclusively created file fails, and keeps the version in the archive', async () => {
    const h = withoutHardLinks();
    h.fs.failNext('syncFile', (call: FsCall) => call.path === target);
    const report = await h.core.unpack();
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    await assertNothingLeft(h);
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
  });

  it('HK-01: unpacks the version on the next run after flushing the exclusively created file failed', async () => {
    const h = withoutHardLinks();
    h.fs.failNext('syncFile', (call: FsCall) => call.path === target);
    await h.core.unpack();
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    await assertRetryUnpacks(h);
  });

  it('HK-01: leaves a file that another writer put at the name after the failure, before the look at it', async () => {
    const h = withoutHardLinks();
    // Armed at the write, so the next look at the name is the cleanup's, after the write failed.
    h.fs.failWritePartWay(
      (filePath) => filePath === target,
      () => h.fs.onNext('stat', (call: FsCall) => call.path === target, () => h.fs.writeOutside(target, 'arrived late')),
      'ENOSPC',
    );
    await h.core.unpack();
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    assert.equal(h.fs.text(target), 'arrived late', 'a file that is not ours was deleted');
  });

  it('HK-01: stays silent and leaves the version in the archive when the exclusive create fails before it made anything', async () => {
    const h = withoutHardLinks();
    h.fs.failNext('createNew', (call: FsCall) => call.path === target);
    await h.core.unpack();
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    await assertNothingLeft(h);
    assert.deepEqual(
      h.log.debugs.filter((line) => line.includes('could not be checked or deleted')),
      [],
    );
  });

  for (const [what, foreign] of [
    ['an empty file', ''],
    ['a file holding the start of the version', 'arch'],
    ['a file holding the whole version', 'archived'],
  ] as const) {
    it(`HK-01: keeps ${what} that another writer created at the name while the exclusive create failed at open`, async () => {
      const h = withoutHardLinks();
      // The open fails without creating anything, and another writer's file is at the name by the time the call is over.
      let arrived = false;
      h.fs.onNext('createNew', (call: FsCall) => call.path === target, () => {
        arrived = true;
        h.fs.writeOutside(target, foreign);
      });
      h.fs.failNext('createNew', (call: FsCall) => call.path === target);
      await h.core.unpack();
      assert.ok(arrived, 'setup: the exclusive create was not reached');
      assert.equal(h.fs.text(target), foreign, "the other writer's file was deleted");
      assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
    });
  }

  it('HK-01: deletes nothing at the name when the exclusive create finds it taken', async () => {
    const h = withoutHardLinks();
    const arrival = arriveAtPublish(h, target, () => h.fs.writeOutside(target, 'arrived late'));
    await h.core.unpack();
    assert.ok(arrival.ran(), 'setup: nothing arrived at the publish of the version');
    assert.ok(created(h), 'setup: the exclusive create was not reached');
    assert.equal(h.fs.text(target), 'arrived late');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
  });
});

describe("HistoryCore unpack: a sidecar path taken by another label", () => {
  const FOREIGN_META = sidecarText({ kind: 'checkpoint', note: 'someone else' });

  /** December with a version of main.ts (labeled or not) whose sidecar path holds a foreign label, and a free util.ts. */
  function foreignLabel(labeled: boolean): ArchiveHarness {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      ...(labeled ? [{ name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META }] : []),
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    h.fs.writeOutside(plainMain(T_DEC2) + META, FOREIGN_META);
    return h;
  }

  it('keeps a labeled version in the archive when another label sits at its sidecar path, and reports it in left', async () => {
    const h = foreignLabel(true);
    const report = await h.core.unpack();
    assert.equal(h.fs.isFile(plainMain(T_DEC2)), false, 'the version got the foreign label');
    assert.equal(h.fs.text(plainMain(T_DEC2) + META), FOREIGN_META);
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2), mainEntry(T_DEC2) + META]);
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(DECEMBER, mainEntry(T_DEC2))] });
  });

  it('keeps an unlabeled version in the archive when a leftover label sits at its sidecar path, and reports it in left', async () => {
    const h = foreignLabel(false);
    const report = await h.core.unpack();
    assert.equal(h.fs.isFile(plainMain(T_DEC2)), false, 'the version got the leftover label');
    assert.equal(h.fs.text(plainMain(T_DEC2) + META), FOREIGN_META);
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
  });

  it('names the version whose sidecar path is taken in a warning', async () => {
    const h = foreignLabel(true);
    await h.core.unpack();
    assert.ok(warningsNaming(h, through(DECEMBER, mainEntry(T_DEC2))).length >= 1, JSON.stringify(h.log.warnings));
  });
});

describe('HistoryCore unpack: the same name in two parts of a month', () => {
  it('extracts a version that two parts hold with the same bytes once and deletes both parts', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'same' }]);
    h.archive.plant(DECEMBER_2, [{ name: mainEntry(T_DEC2), data: 'same' }]);
    const report = await h.core.unpack();
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'same');
    assert.equal(h.fs.isFile(DECEMBER), false);
    assert.equal(h.fs.isFile(DECEMBER_2), false);
    assert.deepEqual([...report.left], []);
  });

  it('HK-50: counts a version that two parts of one month in one root hold with the same bytes once', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'same' }]);
    h.archive.plant(DECEMBER_2, [{ name: mainEntry(T_DEC2), data: 'same' }]);
    const report = await h.core.unpack();
    assert.equal(h.fs.isFile(DECEMBER_2), false, 'setup: the second part was not unpacked');
    assert.equal(report.extracted, 1);
  });

  it('extracts one of two versions of one name with other bytes and keeps the other in its part, in left', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'part one' }]);
    h.archive.plant(DECEMBER_2, [{ name: mainEntry(T_DEC2), data: 'part two' }]);
    const report = await h.core.unpack();
    const plainText = h.fs.text(plainMain(T_DEC2));
    assert.ok(plainText === 'part one' || plainText === 'part two', `plain: ${String(plainText)}`);
    const keptIn = plainText === 'part one' ? DECEMBER_2 : DECEMBER;
    const extractedFrom = plainText === 'part one' ? DECEMBER : DECEMBER_2;
    assert.deepEqual(await h.archive.names(keptIn), [mainEntry(T_DEC2)]);
    assert.equal(h.fs.isFile(extractedFrom), false);
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(keptIn, mainEntry(T_DEC2))] });
  });
});

describe('HistoryCore unpack: the count across storage roots (HK-50)', () => {
  /** The plain path of `main.ts` at T_DEC2 under a storage root. */
  const mainUnder = (root: string): string => `${root}/src/main_${T_DEC2}.ts`;

  for (const [what, otherArchive, otherRoot] of [
    ['two projects', BETA_DECEMBER, BETA_ROOT],
    ['a project and the _external root', EXTERNAL_DECEMBER, EXTERNAL_ROOT],
  ] as const) {
    it(`HK-50: counts the same entry (name, size and CRC-32) unpacked into ${what} twice`, async () => {
      const h = archived();
      h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'shared boilerplate' }]);
      h.archive.plant(otherArchive, [{ name: mainEntry(T_DEC2), data: 'shared boilerplate' }]);
      const report = await h.core.unpack();
      assert.deepEqual(
        [h.fs.text(mainUnder(ROOT)), h.fs.text(mainUnder(otherRoot))],
        ['shared boilerplate', 'shared boilerplate'],
        'setup: both entries were unpacked',
      );
      assert.equal(report.extracted, 2);
    });
  }
});

/**
 * A fake disk that crashes: once `crashed` is set, every write through the store's port throws, as if the process died
 * there. A test arms it to crash at the plain write of given bytes, or sets `crashed` itself (from the archive side).
 */
class CrashingFileSystem extends FakeFileSystem {
  crashed = false;
  private crashAt: Uint8Array | undefined;

  /** Crashes at the first `writeFile` of exactly these bytes, before they land. */
  crashAtWriteOf(bytes: Uint8Array): void {
    this.crashAt = bytes;
  }

  /** The process starts again: writes work. */
  recover(): void {
    this.crashed = false;
    this.crashAt = undefined;
  }

  private check(): void {
    if (this.crashed) {
      throw new Error('EIO: the process crashed');
    }
  }

  override async writeFile(filePath: string, data: Uint8Array): Promise<void> {
    if (this.crashAt !== undefined && Buffer.from(data).equals(Buffer.from(this.crashAt))) {
      this.crashed = true;
    }
    this.check();
    return super.writeFile(filePath, data);
  }

  override async rename(fromPath: string, toPath: string, overwrite?: boolean): Promise<void> {
    this.check();
    return super.rename(fromPath, toPath, overwrite);
  }

  override async deleteFile(targetPath: string): Promise<void> {
    this.check();
    return super.deleteFile(targetPath);
  }

  override async deleteEmptyFolder(folderPath: string): Promise<void> {
    this.check();
    return super.deleteEmptyFolder(folderPath);
  }

  override async createDirectory(folderPath: string): Promise<void> {
    this.check();
    return super.createDirectory(folderPath);
  }

  /** Crashes like `writeFile` at the armed bytes: an exclusive create writes them too. */
  override async createNew(filePath: string, data: Uint8Array): Promise<void> {
    if (this.crashAt !== undefined && Buffer.from(data).equals(Buffer.from(this.crashAt))) {
      this.crashed = true;
    }
    this.check();
    return super.createNew(filePath, data);
  }

  override async linkNew(existingPath: string, newPath: string): Promise<void> {
    this.check();
    return super.linkNew(existingPath, newPath);
  }

  override async syncFile(filePath: string): Promise<void> {
    this.check();
    return super.syncFile(filePath);
  }

  override async syncFolder(folderPath: string): Promise<void> {
    this.check();
    return super.syncFolder(folderPath);
  }
}

describe('HistoryCore unpack: a crash part way', () => {
  const CRASH_BYTES = utf8('main on the third');
  const LABELED_BYTES = utf8('labeled main');

  /**
   * December with a labeled version of main.ts, an unlabeled one, and a version of util.ts, on a disk that can crash. Lock
   * files keep working after a crash, so the next start finds no lock of a process that is gone.
   */
  function crashable(): { fs: CrashingFileSystem; h: ArchiveHarness } {
    const fs = new CrashingFileSystem();
    const h = archived({ fs });
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: LABELED_BYTES },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
      { name: utilEntry(T_DEC2), data: 'util' },
      { name: mainEntry(T_DEC3), data: CRASH_BYTES },
    ]);
    h.archive.files.before = (call: ArchiveCall) => {
      if (fs.crashed && ARCHIVE_WRITE_OPS.includes(call.op) && !call.path.includes('.hk-lock')) {
        throw new Error('EIO: the process crashed');
      }
    };
    return { fs, h };
  }

  /** Crashes at the archive's rewrite or deletion, once the plain writes are done. */
  function crashAtRewrite(fs: CrashingFileSystem, h: ArchiveHarness): void {
    const previous = h.archive.files.before;
    h.archive.files.before = async (call: ArchiveCall) => {
      const rewrite =
        (call.op === 'rename' && call.to === DECEMBER) ||
        (call.op === 'unlink' && call.path === DECEMBER) ||
        ((call.op === 'write' || call.op === 'truncate') && call.path === DECEMBER) ||
        (call.op === 'createExclusive' && call.path.startsWith(DECEMBER) && call.path.endsWith('.hk-tmp'));
      if (rewrite) {
        fs.crashed = true;
      }
      await previous?.(call);
    };
  }

  const CRASH_POINTS: readonly { readonly what: string; readonly arm: (fs: CrashingFileSystem, h: ArchiveHarness) => void }[] = [
    { what: 'at the plain write of one version', arm: (fs) => fs.crashAtWriteOf(CRASH_BYTES) },
    { what: 'after the plain writes, at the archive rewrite', arm: crashAtRewrite },
    { what: "between a labeled version's sidecar and its own write", arm: (fs) => fs.crashAtWriteOf(LABELED_BYTES) },
  ];

  /** Runs an unpack that crashes as `arm` says, then starts the store again on the same disk. */
  async function crashThenRestart(arm: (fs: CrashingFileSystem, h: ArchiveHarness) => void): Promise<ArchiveHarness> {
    const { fs, h } = crashable();
    arm(fs, h);
    await h.core.unpack().catch(() => undefined);
    assert.equal(fs.crashed, true, 'setup: the unpack reached the crash point');
    fs.recover();
    return archived({ fs });
  }

  for (const { what, arm } of CRASH_POINTS) {
    it(`lists every version once with its bytes after a crash ${what}`, async () => {
      const h = await crashThenRestart(arm);
      const main = await h.core.listVersions(SRC);
      const util = await h.core.listVersions(UTIL);
      assert.deepEqual(
        main.map((version) => version.timestamp),
        [T_DEC3, T_DEC2],
      );
      assert.deepEqual(
        util.map((version) => version.timestamp),
        [T_DEC2],
      );
      const [newest, labeled] = main;
      const [utilVersion] = util;
      assert.ok(newest !== undefined && labeled !== undefined && utilVersion !== undefined);
      assert.deepEqual(await h.core.readVersion(newest), CRASH_BYTES);
      assert.deepEqual(await h.core.readVersion(labeled), LABELED_BYTES);
      assert.equal(new TextDecoder().decode(await h.core.readVersion(utilVersion)), 'util');
      assert.equal(labeled.note, 'before refactor');
    });

    it(`finishes on the next unpack after a crash ${what}`, async () => {
      const h = await crashThenRestart(arm);
      const report = await h.core.unpack();
      assert.deepEqual(h.fs.bytes(plainMain(T_DEC2)), LABELED_BYTES);
      assert.equal(h.fs.text(plainMain(T_DEC2) + META), CHECKPOINT_META);
      assert.equal(h.fs.text(plainUtil(T_DEC2)), 'util');
      assert.deepEqual(h.fs.bytes(plainMain(T_DEC3)), CRASH_BYTES);
      assert.equal(h.fs.isFile(DECEMBER), false);
      assert.deepEqual([...report.left], []);
    });
  }
});

describe('HistoryCore unpack: a root where archives may not be written', () => {
  /** Alpha's project root is untrusted; beta's is trusted. Both have December's archive. */
  function alphaUntrusted(): ArchiveHarness {
    const h = archived({}, { mayWriteArchives: (storageRoot) => storageRoot !== ROOT });
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'alpha' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
    ]);
    h.archive.plant(BETA_DECEMBER, [{ name: `src/util_${T_DEC2}.ts`, data: 'beta util' }]);
    return h;
  }

  it('leaves the archive of an untrusted root byte for byte and writes no plain file there, while unpacking the others', async () => {
    const h = alphaUntrusted();
    const before = h.fs.bytes(DECEMBER);
    await h.core.unpack();
    assert.deepEqual(h.fs.bytes(DECEMBER), before);
    assert.deepEqual(h.fs.filePaths(ROOT), [DECEMBER]);
    assert.equal(h.fs.text(`${BETA_ROOT}/src/util_${T_DEC2}.ts`), 'beta util');
  });

  it('counts only what it extracted and reports nothing of the untrusted root in left', async () => {
    const h = alphaUntrusted();
    const report = await h.core.unpack();
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [] });
  });
});

describe('HistoryCore unpack: entry names', () => {
  it('writes nothing outside the storage root for entry names that climb out of it or are absolute, and extracts the good one', async () => {
    const h = archived();
    h.fs.writeOutside(SRC, 'a source file');
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'good' },
      { name: `../escape_${T_DEC2}.ts`, data: 'climbs out' },
      { name: `src/../../../escape_${T_DEC2}.ts`, data: 'climbs out further' },
      { name: `/etc/passwd_${T_DEC2}.txt`, data: 'absolute' },
      { name: `src\\..\\..\\win_${T_DEC2}.ts`, data: 'backslashes' },
      { name: `C:/drive_${T_DEC2}.ts`, data: 'drive' },
      { name: `src//empty_${T_DEC2}.ts`, data: 'empty segment' },
      { name: `src/./dot_${T_DEC2}.ts`, data: 'dot segment' },
      { name: `src/ctrl\u0001_${T_DEC2}.ts`, data: 'control character' },
    ]);
    const before = filesOutside(h.fs, ROOT);
    await h.core.unpack();
    assert.deepEqual(filesOutside(h.fs, ROOT), before);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'good');
  });

  it('makes no plain file of an entry whose name is not a version file name, and extracts the good one', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'good' },
      { name: 'src/notes.txt', data: 'no timestamp' },
      { name: 'src/main_2026120210000.ts', data: 'thirteen digits' },
      { name: 'src/main_20261340990000.ts', data: 'no such date' },
      { name: 'history-2026-12.zip.hk-lock', data: 'a lock name' },
    ]);
    await h.core.unpack();
    assert.equal(h.fs.isFile(`${DIR}/notes.txt`), false);
    assert.equal(h.fs.isFile(`${DIR}/main_2026120210000.ts`), false);
    assert.equal(h.fs.isFile(`${DIR}/main_20261340990000.ts`), false);
    assert.equal(h.fs.isFile(lockPathOf(DECEMBER)), false);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'good');
  });

  it('HK-08: writes nothing through a version folder that links out of the root and keeps that version in the archive', async () => {
    const h = archived();
    h.fs.writeOutside(`${OUTSIDE_DIR}/unrelated.txt`, 'not history');
    h.fs.mkdirOutside(ROOT);
    h.fs.symlink(DIR, OUTSIDE_DIR);
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'would land outside' },
      { name: `docs/readme_${T_DEC2}.md`, data: 'readme' },
    ]);
    const before = filesUnder(h.fs, ELSEWHERE);
    await h.core.unpack();
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), before);
    assert.equal(h.fs.text(`${ROOT}/docs/readme_${T_DEC2}.md`), 'readme');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
  });
});

describe('HistoryCore unpack: an archive another process holds locked', () => {
  /** November locked by a live process in another window; December free. */
  function novemberLocked(): ArchiveHarness {
    const h = archived();
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV), data: 'november' }]);
    h.archive.plantLock(NOVEMBER);
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'december' }]);
    return h;
  }

  it('leaves a locked archive byte for byte and unpacks the rest', async () => {
    const h = novemberLocked();
    const before = h.fs.bytes(NOVEMBER);
    const report = await h.core.unpack();
    assert.deepEqual(h.fs.bytes(NOVEMBER), before);
    assert.equal(h.fs.isFile(plainMain(T_NOV)), false);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'december');
    assert.equal(h.fs.isFile(DECEMBER), false);
    assert.equal(report.extracted, 1);
  });

  it('names the locked archive in a warning', async () => {
    const h = novemberLocked();
    await h.core.unpack();
    assert.ok(warningsNaming(h, NOVEMBER).length >= 1, JSON.stringify(h.log.warnings));
  });
});

describe('HistoryCore unpack: a first folder named like an archive or a file next to one (rv-unpack L1)', () => {
  /** First folders of entries that are the names of an archive's lock, staged lock, temp and damaged files. */
  const RELATED_FOLDERS = [
    'history-2026-12.zip.hk-lock',
    'history-2026-12.zip.hk-lock.00000000000000aa.hk-stale',
    'history-2026-12.zip.00000000000000aa.hk-tmp',
    'history-2026-12.zip.00000000000000aa.hk-damaged',
    'history-2026-11.2.zip.hk-lock',
  ];

  for (const folder of RELATED_FOLDERS) {
    it(`keeps an entry under ${folder}/ in the archive, reports it in left and makes no folder of that name`, async () => {
      const h = archived();
      const odd = `${folder}/a_20261201120000.ts`;
      h.archive.plant(DECEMBER, [
        { name: odd, data: 'odd' },
        { name: mainEntry(T_DEC2), data: 'good' },
      ]);
      const report = await h.core.unpack();
      assert.equal(h.fs.isFolder(`${ROOT}/${folder}`), false, `a folder ${folder} was made in the root`);
      assert.equal(h.fs.isFile(`${ROOT}/${odd}`), false);
      assert.deepEqual(await h.archive.names(DECEMBER), [odd]);
      assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(DECEMBER, odd)] });
    });
  }

  it('keeps an entry under a folder named like an archive in the archive and reports it in left', async () => {
    const h = archived();
    const odd = `history-2026-11.zip/notes_${T_DEC2}.md`;
    h.archive.plant(DECEMBER, [
      { name: odd, data: 'a version of /w/alpha/history-2026-11.zip/notes.md' },
      { name: mainEntry(T_DEC2), data: 'good' },
    ]);
    const report = await h.core.unpack();
    assert.equal(h.fs.isFolder(`${ROOT}/history-2026-11.zip`), false);
    assert.deepEqual(await h.archive.names(DECEMBER), [odd]);
    assert.deepEqual({ extracted: report.extracted, left: [...report.left] }, { extracted: 1, left: [through(DECEMBER, odd)] });
  });
});

describe('HistoryCore unpack: archives with no version in them (rv-unpack L2)', () => {
  it('deletes an archive whose records are all sidecars of versions that are gone', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
      { name: utilEntry(T_DEC3) + META, data: ORIGINAL_META },
    ]);
    await h.core.unpack();
    assert.equal(h.fs.isFile(DECEMBER), false);
    assert.equal(h.fs.isFile(lockPathOf(DECEMBER)), false);
  });

  it('writes no plain sidecar for a sidecar entry whose version is gone', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META }]);
    await h.core.unpack();
    assert.equal(h.fs.isFile(DECEMBER), false, 'the archive of orphan sidecars was deleted');
    assert.equal(h.fs.isFile(plainMain(T_DEC2) + META), false);
  });

  it('deletes an archive with no records', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, []);
    await h.core.unpack();
    assert.equal(h.fs.isFile(DECEMBER), false);
  });

  it('holds no archive afterwards when the only archives were orphan sidecars and an empty one', async () => {
    const h = archived();
    h.archive.plant(NOVEMBER, [{ name: mainEntry(T_NOV) + META, data: ORIGINAL_META }]);
    h.archive.plant(DECEMBER, []);
    assert.equal(await h.core.holdsArchives(), true, 'setup: the archives count before the unpack');
    await h.core.unpack();
    assert.equal(await h.core.holdsArchives(), false);
  });

  it('deletes the sidecar entries of versions that are gone with an archive it emptied', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'good' },
      { name: utilEntry(T_DEC3) + META, data: ORIGINAL_META },
    ]);
    await h.core.unpack();
    assert.equal(h.fs.isFile(DECEMBER), false);
    assert.equal(h.fs.isFile(plainUtil(T_DEC3) + META), false);
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'good');
  });
});

describe('HistoryCore unpack: what stays in a rewritten archive', () => {
  it('keeps an entry that is not a version file in the archive after extracting the versions', async () => {
    const h = archived();
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'good' },
      { name: 'src/notes.txt', data: 'no timestamp' },
    ]);
    await h.core.unpack();
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'good');
    assert.deepEqual(await h.archive.names(DECEMBER), ['src/notes.txt']);
    assert.equal(await h.archive.text(DECEMBER, 'src/notes.txt'), 'no timestamp');
  });

  it('keeps a record the archive layer skips in the archive file after extracting the versions', async () => {
    const h = archived();
    const skipped = `../escape_${T_DEC2}.ts`;
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'good' },
      { name: skipped, data: 'a record with a name the reader skips' },
    ]);
    await h.core.unpack();
    assert.equal(h.fs.text(plainMain(T_DEC2)), 'good');
    const left = h.fs.bytes(DECEMBER);
    assert.ok(left !== undefined, 'the archive was deleted with a record in it');
    assert.ok(Buffer.from(left).includes(Buffer.from(skipped)), 'the skipped record is gone from the archive file');
  });
});

describe('HistoryCore unpack: dispose part way (rv-unpack L3)', () => {
  const T_A = '20261110100000';
  const T_B = '20261111100000';
  const T_C = '20261112100000';
  const NOVEMBER_VERSIONS = [T_A, T_B, T_C];

  /**
   * November with three versions of main.ts, and December, beta's root and `_external` with one each. The core is
   * disposed right before the first plain version of November lands. Returns the call counts at that moment.
   */
  async function disposedPartWay(): Promise<{ h: ArchiveHarness; archiveCallsAt: number; fsCallsAt: number }> {
    const h = archived();
    h.archive.plant(NOVEMBER, NOVEMBER_VERSIONS.map((timestamp) => ({ name: mainEntry(timestamp), data: `november ${timestamp}` })));
    h.archive.plant(DECEMBER, [{ name: mainEntry(T_DEC2), data: 'december' }]);
    h.archive.plant(BETA_DECEMBER, [{ name: `src/util_${T_DEC2}.ts`, data: 'beta util' }]);
    h.archive.plant(EXTERNAL_DECEMBER, [{ name: EXTERNAL_ENTRY, data: 'todo' }]);
    const targets = new Set(NOVEMBER_VERSIONS.map(plainMain));
    let archiveCallsAt = -1;
    let fsCallsAt = -1;
    h.fs.onNext(['rename', 'linkNew', 'createNew'], (call: FsCall) => [...targets].some((target) => publishes(call, target)), () => {
      h.core.dispose();
      archiveCallsAt = h.archive.files.calls.length;
      fsCallsAt = h.fs.calls.length;
    });
    await h.core.unpack().catch(() => undefined);
    assert.ok(archiveCallsAt >= 0, 'setup: the unpack reached the first plain write of November');
    return { h, archiveCallsAt, fsCallsAt };
  }

  it('stops between entries: only the version being written when dispose came is plain', async () => {
    const { h } = await disposedPartWay();
    const plain = NOVEMBER_VERSIONS.filter((timestamp) => h.fs.isFile(plainMain(timestamp)));
    assert.equal(plain.length, 1, `plain: ${JSON.stringify(plain)}`);
  });

  it('rewrites the archive without the version already extracted, so each version is either plain or archived', async () => {
    const { h } = await disposedPartWay();
    const names = (await h.archive.names(NOVEMBER)) ?? [];
    for (const timestamp of NOVEMBER_VERSIONS) {
      const isPlain = h.fs.isFile(plainMain(timestamp));
      const isArchived = names.includes(mainEntry(timestamp));
      assert.ok(isPlain !== isArchived, `${timestamp}: plain ${String(isPlain)}, archived ${String(isArchived)}`);
    }
    assert.equal(names.length, 2, `November holds ${JSON.stringify(names)}`);
  });

  it('keeps the bytes of every November version, plain or archived', async () => {
    const { h } = await disposedPartWay();
    const names = (await h.archive.names(NOVEMBER)) ?? [];
    for (const timestamp of NOVEMBER_VERSIONS) {
      const text = names.includes(mainEntry(timestamp)) ? await h.archive.text(NOVEMBER, mainEntry(timestamp)) : h.fs.text(plainMain(timestamp));
      assert.equal(text, `november ${timestamp}`, timestamp);
    }
    assert.ok(names.length < 3, 'nothing was taken out of November');
  });

  it('reads and changes no further archive or root after dispose', async () => {
    const { h, archiveCallsAt, fsCallsAt } = await disposedPartWay();
    const later = (p: string | undefined): boolean => p !== undefined && (p.startsWith(DECEMBER) || p.startsWith(BETA_ROOT) || p.startsWith(EXTERNAL_ROOT));
    const archiveCalls = h.archive.files.calls.slice(archiveCallsAt).filter((call) => later(call.path) || later(call.to));
    const fsCalls = h.fs.calls.slice(fsCallsAt).filter((call) => later(call.path) || later(call.to));
    assert.deepEqual(archiveCalls, []);
    assert.deepEqual(fsCalls, []);
    assert.equal(await h.archive.text(DECEMBER, mainEntry(T_DEC2)), 'december');
    assert.equal(h.fs.isFile(plainMain(T_DEC2)), false);
  });
});

describe('HistoryCore unpack: a task that runs again (rv-unpack L6)', () => {
  it('logs a version that stays once when the archive changed under the rewrite and the task ran again', async () => {
    const h = archived();
    const blocked = mainEntry(T_DEC2);
    const extra = `src/extra_${T_DEC3}.ts`;
    const items = [
      { name: blocked, data: 'archived' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ];
    h.archive.plant(DECEMBER, items);
    h.fs.writeOutside(plainMain(T_DEC2), 'the user bytes');
    const leftLine = through(DECEMBER, blocked);
    let changed = false;
    h.archive.files.before = (call: ArchiveCall) => {
      const nearArchive = call.path.startsWith(DECEMBER) && !call.path.includes('.hk-lock');
      // Right after the first run named the version that stays: another program changes the archive under the rewrite.
      if (!changed && nearArchive && warningsNaming(h, leftLine).length > 0) {
        changed = true;
        h.archive.plant(DECEMBER, [...items, { name: extra, data: 'extra' }]);
      }
    };
    await h.core.unpack();
    assert.ok(changed, 'setup: the archive was changed during the unpack');
    assert.equal(h.fs.text(`${DIR}/extra_${T_DEC3}.ts`), 'extra', 'setup: the task ran again and saw the new entry');
    assert.equal(warningsNaming(h, leftLine).length, 1, JSON.stringify(h.log.warnings));
  });

  it('reports a version that stays once in left when the task ran again', async () => {
    const h = archived();
    const blocked = mainEntry(T_DEC2);
    const items = [
      { name: blocked, data: 'archived' },
      { name: utilEntry(T_DEC3), data: 'util' },
    ];
    h.archive.plant(DECEMBER, items);
    h.fs.writeOutside(plainMain(T_DEC2), 'the user bytes');
    const leftLine = through(DECEMBER, blocked);
    let changed = false;
    h.archive.files.before = (call: ArchiveCall) => {
      const nearArchive = call.path.startsWith(DECEMBER) && !call.path.includes('.hk-lock');
      if (!changed && nearArchive && warningsNaming(h, leftLine).length > 0) {
        changed = true;
        h.archive.plant(DECEMBER, [...items, { name: `src/extra_${T_DEC3}.ts`, data: 'extra' }]);
      }
    };
    const report = await h.core.unpack();
    assert.ok(changed, 'setup: the archive was changed during the unpack');
    assert.deepEqual([...report.left], [leftLine]);
  });
});

describe('HistoryCore unpack: takes back its own label only', () => {
  it("parks a foreign label that replaced the unpack's label copy before the take-back, and deletes nothing of it", async () => {
    const h = archived();
    const foreign = sidecarText({ kind: 'checkpoint', note: 'someone else' });
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'archived' },
      { name: mainEntry(T_DEC2) + META, data: CHECKPOINT_META },
      { name: utilEntry(T_DEC3), data: 'util' },
    ]);
    const target = plainMain(T_DEC2);
    const label = target + META;
    // The version's own publish finds its path taken, so the unpack takes back the label it wrote ...
    h.fs.onNext(['rename', 'linkNew', 'createNew'], (call: FsCall) => publishes(call, target), () => h.fs.writeOutside(target, 'arrived late'));
    // ... and right before it claims that label, another label takes its place.
    h.fs.onNext('rename', (call: FsCall) => call.path === label && call.to !== undefined && call.to !== label, () => h.fs.writeOutside(label, foreign));
    const report = await h.core.unpack();
    const holdingForeign = h.fs.filePaths(DIR).filter((filePath) => h.fs.text(filePath) === foreign);
    assert.equal(holdingForeign.length, 1, `files holding the foreign label: ${JSON.stringify(holdingForeign)}`);
    assert.equal(h.fs.text(target), 'arrived late');
    assert.deepEqual([...report.left], [through(DECEMBER, mainEntry(T_DEC2))]);
  });
});

describe('HistoryCore unpack: a version folder that is a dangling link (HK-08)', () => {
  it('HK-08: writes nothing through a version folder that is a link to nothing, and keeps that version in the archive', async () => {
    const h = archived();
    h.fs.mkdirOutside(ROOT);
    h.fs.symlink(DIR, `${ELSEWHERE}/missing`);
    h.archive.plant(DECEMBER, [
      { name: mainEntry(T_DEC2), data: 'would land through the link' },
      { name: `docs/readme_${T_DEC2}.md`, data: 'readme' },
    ]);
    await h.core.unpack();
    assert.deepEqual(filesUnder(h.fs, ELSEWHERE), {});
    assert.equal(h.fs.isFolder(`${ELSEWHERE}/missing`), false);
    assert.equal(h.fs.text(`${ROOT}/docs/readme_${T_DEC2}.md`), 'readme');
    assert.deepEqual(await h.archive.names(DECEMBER), [mainEntry(T_DEC2)]);
  });
});
