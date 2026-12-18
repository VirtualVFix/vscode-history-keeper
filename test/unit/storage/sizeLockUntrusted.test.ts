// HK-80 in a root this window may not write archives in (an untrusted workspace's project-local `.history`): the size
// trim still takes the root's size lock, through the same lock of the pseudo archive `history-0000-01.zip` as anywhere
// else. Two windows on one such root trim one at a time. A lock file someone left there malformed (garbage bytes, an
// oversized file, an owner whose fields look like paths) never makes the trim throw or follow it anywhere: while its mtime
// is fresh it is a busy lock (held back, a retry after HELD_BACK_RETRY_MS, one info line), and once older than staleMs it
// is stale by the normal rules. Taking the lock writes nothing but the lock file and the pseudo archive's own leftovers.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { HELD_BACK_RETRY_MS } from '../../../src/core/storage/rootSizes';
import { until } from '../archive/lockTestKit';
import { ARCHIVE_WRITE_OPS } from './fakeArchiveFiles';
import { NOW, NOW_STAMP, SECOND, harness, savedVersion, stamp, utf8, type ArchiveHarness } from './helpers';
import { gateFolderLooks } from './intakeFakes';
import { sizeLockArchiveName, sizeLockPath } from './roundTwoApi';
import { LIB, ROOT, SRC, TURNS, holdFirstRemoval, limited, mainAt, noise, peerOf, save, seed, utilAt, versionsHolding } from './sizeKit';

const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);
const U1 = stamp(2026, 12, 1, 9);
const U2 = stamp(2026, 12, 3, 11);
/** Past the recent-save grace of a save at NOW. */
const LATER = NOW + 61 * SECOND;
/** A folder of the root that holds no version: only a size measure lists it. */
const MARKER_DIR = `${ROOT}/zz`;

/** The archive rule of these tests: alpha's project-local root may not have archives written, every other root may. */
function untrusted(storageRoot: string): boolean {
  return storageRoot !== ROOT;
}

/** Writes a file in the marker folder, which no measure counts and only a measure lists. */
function addMarker(h: ArchiveHarness): void {
  h.fs.writeOutside(`${MARKER_DIR}/readme.md`, 'not a version\n');
}

/** How many times a size measure listed the marker folder. */
function passes(h: ArchiveHarness): number {
  return h.fs.callsOf('readDirectory').filter((call) => call.path === MARKER_DIR).length;
}

/** The info lines that say a size trim of alpha removed nothing. */
function removedNothingLines(h: ArchiveHarness): string[] {
  return h.log.infos.filter((line) => line.startsWith('The size trim of the history of alpha removed nothing:'));
}

/** The seeded versions of `untrustedRoot` that are gone. */
function seededGone(h: ArchiveHarness): string[] {
  return [mainAt(M1), mainAt(M2), mainAt(M3), utilAt(U1), utilAt(U2)].filter((versionPath) => !h.fs.isFile(versionPath));
}

/**
 * main.ts at M1 to M3 and util.ts at U1 and U2, 1000 bytes each, plain, under a 4000-byte limit, in a root this window
 * may not write archives in, with the marker folder.
 */
function untrustedRoot(): ArchiveHarness {
  const h = harness({ settings: limited(4000, 'oldestVersions', { storageArchive: 'off' }), archive: { mayWriteArchives: untrusted } });
  for (const versionPath of [...[M1, M2, M3].map(mainAt), ...[U1, U2].map(utilAt)]) {
    seed(h, versionPath);
  }
  addMarker(h);
  return h;
}

/** Saves 1000 bytes of main.ts at `time` and waits until the store is idle. */
async function saveAt(h: ArchiveHarness, time: number, fill: string): Promise<void> {
  h.now = time;
  savedVersion(await save(h, SRC, 1000, fill));
  await h.core.whenIdle();
}

describe('HistoryCore: two windows trimming one untrusted root (HK-80)', () => {
  /**
   * Windows A and B on alpha's root, which neither may write archives in. A saves main.ts and B saves util.ts, 1000 bytes
   * each, over a 1500-byte limit: removing either version is enough. Both size measures wait at the marker folder until
   * both saves are in, the trims run over a minute later, and the first removal waits for a second one, so both windows
   * remove at the same time if the lock lets them.
   */
  it('removes exactly one of the two plain versions, and the other stays', async () => {
    const a = harness({ settings: limited(1500, 'oldestVersions', { storageArchive: 'off' }), archive: { mayWriteArchives: untrusted } });
    addMarker(a);
    const b = peerOf(a);
    b.archive.mayWrite = untrusted;
    const measures = gateFolderLooks(a.fs, MARKER_DIR);
    const fromA = noise(11, 1000);
    const fromB = noise(12, 1000);
    try {
      savedVersion(await a.core.saveVersion(SRC, { kind: 'save', content: fromA }));
      savedVersion(await b.core.saveVersion(LIB, { kind: 'save', content: fromB }));
      a.now = LATER;
      b.now = LATER;
      await until(() => measures.held() >= 2, 'both size measures at the marker folder', TURNS);
      holdFirstRemoval(a.fs, [a.archive, b.archive], (op, filePath) => (op === 'deleteFile' || op === 'rename') && (filePath === mainAt(NOW_STAMP) || filePath === utilAt(NOW_STAMP)));
    } finally {
      measures.open();
    }
    await Promise.all([a.core.whenIdle(), b.core.whenIdle()]);
    const survivors = (await versionsHolding(a, SRC, fromA)).length + (await versionsHolding(a, LIB, fromB)).length;
    assert.equal(survivors, 1);
  });
});

/** A malformed size lock file, as someone left it. */
interface MalformedLock {
  readonly name: string;
  readonly bytes: () => Uint8Array;
}

const MALFORMED: readonly MalformedLock[] = [
  { name: 'garbage bytes', bytes: () => Uint8Array.from([0xff, 0xfe, 0x00, 0x7b, 0x22, 0x9c, 0x0a, 0xc3, 0x28, 0x00]) },
  { name: 'an oversized file', bytes: () => utf8(`{"pid":${'9'.repeat(4 * 1024 * 1024)}}`) },
  {
    name: 'an owner whose fields look like paths',
    bytes: () => utf8(JSON.stringify({ pid: 777, host: '../../etc', token: '/etc/passwd', time: 0, path: '../../../etc/passwd' })),
  },
];

/** Whether a recorded path points where the path-like owner names: out of the history, at another program's file. */
function followsTheOwner(filePath: string | undefined): boolean {
  return filePath !== undefined && (filePath.includes('passwd') || filePath.includes('/etc') || filePath.includes('/../'));
}

for (const malformed of MALFORMED) {
  describe(`HistoryCore: a size lock file of ${malformed.name} in an untrusted root (HK-80)`, () => {
    /** Writes the malformed lock at alpha's size lock, with an mtime `age` ms before the archive clock. */
    function plantMalformed(h: ArchiveHarness, age: number): string {
      const lockPath = sizeLockPath(ROOT);
      h.fs.writeOutside(lockPath, malformed.bytes());
      h.archive.files.setMtime(lockPath, h.archive.clock.time - age);
      return lockPath;
    }

    /** The age past which a lock without a heartbeat is stale, and one second more. */
    function staleAge(h: ArchiveHarness): number {
      return (h.archive.tunables.staleMs ?? 0) + SECOND;
    }

    it('removes nothing while it is fresh, and says so in one info line over two saves', async () => {
      const h = untrustedRoot();
      plantMalformed(h, 0);
      await saveAt(h, NOW, 'a');
      await saveAt(h, NOW + 2 * SECOND, 'b');
      assert.deepEqual({ removed: seededGone(h), lines: removedNothingLines(h).length }, { removed: [], lines: 1 }, JSON.stringify(h.log.infos));
    });

    it('holds the pass back while it is fresh: none 2 s later, one after HELD_BACK_RETRY_MS, which removes nothing either', async () => {
      const h = untrustedRoot();
      const lockPath = plantMalformed(h, 0);
      await saveAt(h, NOW, 'a');
      h.fs.clearCalls();
      await saveAt(h, NOW + 2 * SECOND, 'b');
      const early = passes(h);
      h.archive.files.setMtime(lockPath, h.archive.clock.time);
      await saveAt(h, NOW + HELD_BACK_RETRY_MS + SECOND, 'c');
      assert.deepEqual({ passAt2s: early > 0, passAtRetry: passes(h) > early, removed: seededGone(h) }, { passAt2s: false, passAtRetry: true, removed: [] });
    });

    it('makes Purge resolve and remove nothing while it is fresh', async () => {
      const h = untrustedRoot();
      plantMalformed(h, 0);
      const removed = await h.core.purge();
      assert.deepEqual({ removed, gone: seededGone(h) }, { removed: 0, gone: [] });
    });

    it('logs no error and no warning over a save while it is fresh (control)', async () => {
      const h = untrustedRoot();
      plantMalformed(h, 0);
      await saveAt(h, NOW, 'a');
      assert.deepEqual({ errors: h.log.errors, warnings: h.log.warnings }, { errors: [], warnings: [] });
    });

    it('reads, writes and resolves no path named in it (control)', async () => {
      const h = untrustedRoot();
      plantMalformed(h, 0);
      await saveAt(h, NOW, 'a');
      await h.core.purge();
      const followed = [
        ...h.fs.calls.filter((call) => followsTheOwner(call.path) || followsTheOwner(call.to)),
        ...h.archive.files.calls.filter((call) => followsTheOwner(call.path) || followsTheOwner(call.to)),
      ];
      assert.deepEqual(followed, []);
    });

    it('is stale once its mtime is older than staleMs: a save sets off a trim that goes on (control)', async () => {
      const h = untrustedRoot();
      plantMalformed(h, staleAge(h));
      await saveAt(h, NOW, 'a');
      assert.deepEqual({ trims: h.trims.length, removedSome: seededGone(h).length > 0 }, { trims: 1, removedSome: true }, JSON.stringify(h.log.infos));
    });
  });
}

describe('HistoryCore: the size lock of an untrusted root writes only itself (HK-80)', () => {
  /** The pseudo archive's name: the lock file and every leftover of it start with it. */
  const PSEUDO = 'history-0000-01.zip';

  /** `untrustedRoot` after a save that sets off a size trim, with the archive port's calls from the save on. */
  async function trimmedUntrusted(): Promise<ArchiveHarness> {
    const h = untrustedRoot();
    h.archive.files.calls.length = 0;
    await saveAt(h, NOW, 'a');
    assert.ok(h.trims.length > 0, `setup: no size trim ran: ${JSON.stringify(h.log.infos)}`);
    return h;
  }

  it('is named after the pseudo archive (setup)', () => {
    assert.equal(sizeLockArchiveName(), PSEUDO);
  });

  it('takes the size lock there: an exclusive create of history-0000-01.zip.hk-lock', async () => {
    const h = await trimmedUntrusted();
    assert.ok(
      h.archive.files.callsOf('createExclusive').some((call) => call.path === sizeLockPath(ROOT)),
      `no exclusive create of the size lock: ${JSON.stringify(h.archive.files.calls.map((call) => `${call.op} ${call.path}`))}`,
    );
  });

  it('opens no archive, and writes, recovers or renames only names of the pseudo archive (control)', async () => {
    const h = await trimmedUntrusted();
    const outside = (filePath: string | undefined): boolean => filePath !== undefined && !path.posix.basename(filePath).startsWith(PSEUDO);
    const strays = h.archive.files.calls.filter(
      (call) => call.op === 'openRead' || call.op === 'openWrite' || (ARCHIVE_WRITE_OPS.includes(call.op) && (outside(call.path) || outside(call.to))),
    );
    assert.deepEqual(strays, []);
  });
});
