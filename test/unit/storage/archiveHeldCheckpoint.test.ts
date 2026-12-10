// A held save and a checkpoint of the same second from another window (HK-33): two stores on one archive port, as two
// VS Code windows on one project. The first store holds a plain save for the end of its version window; the second
// commits a checkpoint of that second after the first store listed the file's versions and before it took the archive's
// lock. The held write must then leave the checkpoint as it is: its bytes, its note and its source. A save made at once
// keeps the documented rule that a second save in the same second replaces the first, whatever its kind.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { SaveRequest } from '../../../src/contracts';
import { lockPathOf } from '../../../src/core/archive/names';
import { HistoryCore } from '../../../src/core/storage/historyCore';
import { FakeHost } from '../archive/memoryFiles';
import { RecordingLog } from './fakeFileSystem';
import { FakeTimers } from './fakeTimers';
import {
  ARCHIVE_HOST,
  FALLBACK,
  HOME,
  NOW,
  OTHER_PID,
  SECOND,
  STORE_PID,
  harness,
  plain,
  savedVersion,
  stamp,
  utf8,
  type ArchiveHarness,
} from './helpers';

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const PART_2 = `${ROOT}/history-2026-12.2.zip`;
const META = '.meta.json';
/** The version window of the first store, in seconds. */
const W = 5;

/** The entry name of `main.ts` at NOW plus `seconds` (under a minute). */
function mainEntryAt(seconds: number): string {
  return `src/main_${stamp(2026, 12, 4, 12, 0, seconds)}.ts`;
}

/** The second of the held save and of the other window's checkpoint. */
const HELD_ENTRY = mainEntryAt(2);

/** The checkpoint the second window makes: an agent's, with a note, two seconds after NOW. */
const CHECKPOINT: SaveRequest = {
  kind: 'checkpoint',
  note: 'before the refactor',
  source: 'agent',
  content: utf8('checkpoint text'),
  time: NOW + 2 * SECOND + 100,
  force: true,
};

/**
 * A second store on the disk and the archive port of `h`, as another window of the same project: its own process
 * (`OTHER_PID` on the same host and archive clock), log, timers and caches, the settings of `h` with `mergeWindow` 0 so
 * each of its saves is written at once.
 */
function otherWindowStore(h: ArchiveHarness): HistoryCore {
  const timers = new FakeTimers(h);
  return new HistoryCore({
    fs: h.fs,
    path: path.posix,
    projects: () => h.projects,
    settings: () => ({ ...h.settings, mergeWindow: 0 }),
    home: HOME,
    fallbackFolder: FALLBACK,
    now: () => h.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log: new RecordingLog(),
    notify: () => undefined,
    archive: {
      files: h.archive.files,
      host: new FakeHost(h.archive.clock, OTHER_PID, ARCHIVE_HOST, new Set([STORE_PID]), 'b'),
      tunables: h.archive.tunables,
      mayWriteArchives: () => true,
      volumeOf: async () => ({ foldsCase: false, foldsUnicode: false }),
    },
  });
}

/** Moves the first store's clock to `at` and asks it for a plain save of `main.ts` made at `at`. */
function requestAt(h: ArchiveHarness, at: number, text: string): ReturnType<ArchiveHarness['core']['saveVersion']> {
  h.now = at;
  return h.core.saveVersion(SRC, { kind: 'save', content: utf8(text), time: at });
}

/** Whether the commit armed by `commitBeforeLock` ran. */
interface CommitHook {
  ran: boolean;
}

/**
 * Runs `commit` once, at the first store's next attempt to take the lock of `archivePath` (the create of its lock file):
 * after that store listed the versions and before it holds the lock.
 */
function commitBeforeLock(h: ArchiveHarness, archivePath: string, commit: () => Promise<void>): CommitHook {
  const hook: CommitHook = { ran: false };
  const lockPath = lockPathOf(archivePath);
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    // The other store's own lock goes through the same port: `ran` is set first, so it passes.
    if (!hook.ran && call.op === 'createExclusive' && call.path === lockPath) {
      hook.ran = true;
      await commit();
    }
    await previous?.(call);
  };
  return hook;
}

/** The checkpoint of `HELD_ENTRY` as the other window left it in `archivePath`: its bytes and its sidecar entry. */
interface Committed {
  readonly hook: CommitHook;
  data: string;
  sidecar: string;
}

/** Whether `archivePath` holds an entry called `entryName` now. */
async function holds(h: ArchiveHarness, archivePath: string, entryName: string): Promise<boolean> {
  return ((await h.archive.names(archivePath)) ?? []).includes(entryName);
}

/** Ends the first store's window and waits for every write it started. */
async function endWindow(h: ArchiveHarness): Promise<void> {
  await h.timers.advanceTo(NOW + W * SECOND);
  await h.core.flushHeld();
}

/**
 * The first store with a window open on `main.ts` (a save at NOW, in the archive) and a plain save held for second 2;
 * the second store is armed to commit its checkpoint of second 2 into December's archive once the held write goes for
 * the archive's lock.
 */
async function heldWithCheckpointRace(): Promise<{ h: ArchiveHarness; committed: Committed }> {
  const h = harness({ archive: true, settings: { mergeWindow: W } });
  const other = otherWindowStore(h);
  savedVersion(await requestAt(h, NOW, 'a'));
  assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'held text')), { saved: false, reason: 'deferred' });
  const committed: Committed = {
    data: '',
    sidecar: '',
    hook: commitBeforeLock(h, ARCHIVE, async () => {
      savedVersion(await other.saveVersion(SRC, CHECKPOINT));
      committed.data = await h.archive.text(ARCHIVE, HELD_ENTRY);
      committed.sidecar = await h.archive.text(ARCHIVE, HELD_ENTRY + META);
    }),
  };
  return { h, committed };
}

describe('HistoryCore archives: a held save and another window checkpoint of the same second (HK-33)', () => {
  it('HK-33: keeps the bytes of a checkpoint another window committed after the listing when the held save is flushed', async () => {
    const { h, committed } = await heldWithCheckpointRace();
    await endWindow(h);
    assert.ok(committed.hook.ran, 'the other window committed its checkpoint during the held write');
    assert.equal(committed.data, 'checkpoint text');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint text');
  });

  it("HK-33: keeps that checkpoint's sidecar entry, with its note and its source, when the held save is flushed", async () => {
    const { h, committed } = await heldWithCheckpointRace();
    await endWindow(h);
    assert.ok(committed.hook.ran, 'the other window committed its checkpoint during the held write');
    const meta = JSON.parse(committed.sidecar) as Record<string, unknown>;
    assert.deepEqual([meta['kind'], meta['note'], meta['source']], ['checkpoint', 'before the refactor', 'agent']);
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), committed.sidecar);
  });

  it('HK-33: lists the checkpoint as the one version of that second after the flush, with its kind, note and source', async () => {
    const { h, committed } = await heldWithCheckpointRace();
    await endWindow(h);
    assert.ok(committed.hook.ran, 'the other window committed its checkpoint during the held write');
    const ofSecond = (await h.core.listVersions(SRC)).filter((version) => version.timestamp === stamp(2026, 12, 4, 12, 0, 2));
    assert.deepEqual(
      ofSecond.map((version) => [version.versionPath, version.kind, version.note, version.source]),
      [[`${ARCHIVE}/${HELD_ENTRY}`, 'checkpoint', 'before the refactor', 'agent']],
    );
  });

  it('HK-33: keeps no plain version of the held save it refused', async () => {
    const { h, committed } = await heldWithCheckpointRace();
    await endWindow(h);
    assert.ok(committed.hook.ran, 'the other window committed its checkpoint during the held write');
    assert.deepEqual(h.fs.filePaths(DIR), []);
  });

  it('HK-33: logs at debug level that the held version of the file was skipped', async () => {
    const { h, committed } = await heldWithCheckpointRace();
    const before = h.log.debugs.length;
    await endWindow(h);
    assert.ok(committed.hook.ran, 'the other window committed its checkpoint during the held write');
    const lines = h.log.debugs.slice(before).filter((line) => line.startsWith('Skipped the held version of ') && line.includes(SRC));
    assert.equal(lines.length, 1, JSON.stringify(h.log.debugs.slice(before)));
  });

  it('HK-33: leaves a checkpoint another window committed into an older part of the month while the held save goes to the latest part', async () => {
    const h = harness({ archive: true, settings: { mergeWindow: W } });
    h.archive.plant(ARCHIVE, [{ name: 'src/util_20261201090000.ts', data: 'util' }]);
    h.archive.plant(PART_2, [{ name: 'src/main_20261203090000.ts', data: 'older main' }]);
    savedVersion(await requestAt(h, NOW, 'a'));
    assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'held text')), { saved: false, reason: 'deferred' });
    const checkpointMeta = JSON.stringify({ kind: 'checkpoint', note: 'in part 1', source: 'agent' }, null, 2) + '\n';
    // The other window's own write, straight into part 1, as a window whose look at the month predates part 2 makes it.
    const hook = commitBeforeLock(h, PART_2, async () => {
      await h.archive.otherWindow().update(ARCHIVE, (w) =>
        w.append(
          [
            { name: HELD_ENTRY, data: utf8('checkpoint in part 1'), mtimeMs: NOW + 2 * SECOND },
            { name: HELD_ENTRY + META, data: utf8(checkpointMeta), mtimeMs: NOW + 2 * SECOND },
          ],
          'fail',
        ),
      );
    });
    await endWindow(h);
    assert.ok(hook.ran, 'the other window committed its checkpoint during the held write');
    assert.ok(await holds(h, ARCHIVE, HELD_ENTRY), `part 1 lost the checkpoint: ${JSON.stringify(await h.archive.names(ARCHIVE))}`);
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint in part 1');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), checkpointMeta);
  });

  it('HK-33: still replaces a plain save of that second another window committed after the listing', async () => {
    const h = harness({ archive: true, settings: { mergeWindow: W } });
    const other = otherWindowStore(h);
    savedVersion(await requestAt(h, NOW, 'a'));
    assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'held text')), { saved: false, reason: 'deferred' });
    const hook = commitBeforeLock(h, ARCHIVE, async () => {
      savedVersion(await other.saveVersion(SRC, { kind: 'save', content: utf8('other window save'), time: NOW + 2 * SECOND + 100 }));
    });
    await endWindow(h);
    assert.ok(hook.ran, 'the other window saved during the held write');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'held text');
  });

  it('HK-33: a save made at once still replaces a checkpoint of the same second another window committed after the listing', async () => {
    const h = harness({ archive: true, settings: { mergeWindow: 0 } });
    const other = otherWindowStore(h);
    const hook = commitBeforeLock(h, ARCHIVE, async () => {
      savedVersion(await other.saveVersion(SRC, CHECKPOINT));
    });
    savedVersion(await requestAt(h, NOW + 2 * SECOND + 400, 'saved at once'));
    assert.ok(hook.ran, 'the other window committed its checkpoint during the save');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'saved at once');
    assert.deepEqual(JSON.parse(await h.archive.text(ARCHIVE, HELD_ENTRY + META)), { kind: 'save' });
  });
});

describe('HistoryCore archives: a checkpoint committed into an older part after the held save looked at it (HK-33)', () => {
  const PART_1_META = JSON.stringify({ kind: 'checkpoint', note: 'in part 1', source: 'agent' }, null, 2) + '\n';

  /**
   * Arms `commit` to run once, when the first store releases the lock of `archivePath`: after its held write landed
   * there, and so after it looked at the other parts of the month, and before it removes that second from them.
   */
  function commitBeforeRelease(h: ArchiveHarness, archivePath: string, commit: () => Promise<void>): CommitHook {
    const hook: CommitHook = { ran: false };
    const lockPath = lockPathOf(archivePath);
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (!hook.ran && call.op === 'rename' && call.path === lockPath) {
        hook.ran = true;
        await commit();
      }
      await previous?.(call);
    };
    return hook;
  }

  /** The other window's own write of `HELD_ENTRY` into part 1, with `sidecar` as its label, as a window whose look at the month predates part 2 makes it. */
  async function commitIntoPart1(h: ArchiveHarness, data: string, sidecar: string): Promise<void> {
    await h.archive.otherWindow().update(ARCHIVE, (w) =>
      w.append(
        [
          { name: HELD_ENTRY, data: utf8(data), mtimeMs: NOW + 2 * SECOND },
          { name: HELD_ENTRY + META, data: utf8(sidecar), mtimeMs: NOW + 2 * SECOND },
        ],
        'fail',
      ),
    );
  }

  /** Part 1 with another file's version, part 2 with an older version of main, and a plain save held for second 2. */
  async function heldIntoPart2(): Promise<ArchiveHarness> {
    const h = harness({ archive: true, settings: { mergeWindow: W } });
    h.archive.plant(ARCHIVE, [{ name: 'src/util_20261201090000.ts', data: 'util' }]);
    h.archive.plant(PART_2, [{ name: 'src/main_20261203090000.ts', data: 'older main' }]);
    savedVersion(await requestAt(h, NOW, 'a'));
    assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'held text')), { saved: false, reason: 'deferred' });
    return h;
  }

  it('HK-33: keeps the checkpoint, its note and its source when it lands in part 1 after the held save looked there', async () => {
    const h = await heldIntoPart2();
    const hook = commitBeforeRelease(h, PART_2, () => commitIntoPart1(h, 'checkpoint in part 1', PART_1_META));
    await endWindow(h);
    assert.ok(hook.ran, 'the other window committed its checkpoint after the held write looked at part 1');
    assert.equal(await h.archive.text(PART_2, HELD_ENTRY), 'held text', 'the held save should have landed in part 2');
    assert.ok(await holds(h, ARCHIVE, HELD_ENTRY), `part 1 lost the checkpoint: ${JSON.stringify(await h.archive.names(ARCHIVE))}`);
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint in part 1');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), PART_1_META);
  });

  it('HK-33: keeps the entry in part 1 when its label can not be read under the lock', async () => {
    const h = await heldIntoPart2();
    const hook = commitBeforeRelease(h, PART_2, async () => {
      await commitIntoPart1(h, 'checkpoint in part 1', PART_1_META);
      const sidecar = (await h.archive.directory(ARCHIVE))?.entries.find((entry) => entry.name === HELD_ENTRY + META);
      assert.ok(sidecar !== undefined, 'setup: part 1 should hold the sidecar entry');
      h.archive.files.failWhere('read', (call) => call.path === ARCHIVE && call.position === sidecar.offset);
    });
    await endWindow(h);
    assert.ok(hook.ran, 'the other window committed its checkpoint after the held write looked at part 1');
    assert.ok(await holds(h, ARCHIVE, HELD_ENTRY), `part 1 lost the entry: ${JSON.stringify(await h.archive.names(ARCHIVE))}`);
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint in part 1');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), PART_1_META);
  });

  it('HK-33: still removes a plain save of that second that lands in part 1 after the held save looked there', async () => {
    const h = await heldIntoPart2();
    const hook = commitBeforeRelease(h, PART_2, () => commitIntoPart1(h, 'plain save in part 1', JSON.stringify({ kind: 'save' }, null, 2) + '\n'));
    await endWindow(h);
    assert.ok(hook.ran, 'the other window committed its save after the held write looked at part 1');
    assert.equal(await holds(h, ARCHIVE, HELD_ENTRY), false, 'part 1 should no longer hold the replaced save');
    assert.equal(await h.archive.text(PART_2, HELD_ENTRY), 'held text');
  });
});

describe('HistoryCore archives: a held save whose part holds a version of that second with a label it can not read (HK-33)', () => {
  /** What the held write met: the entry another window committed, and whether reading its label failed. */
  interface Unreadable {
    readonly hook: CommitHook;
    data: string;
    sidecar: string;
    /** The offset of the sidecar entry whose read was made to fail, once. */
    offset: number | undefined;
    /** The bytes of part 1 right after the other window's commit. */
    archiveBytes: Uint8Array | undefined;
  }

  /**
   * The first store with a plain save held for second 2, written into `heldPart`: December's only part, or part 2 when
   * part 1 is older. Once the held write goes for the lock of `heldPart`, another window commits `HELD_ENTRY` with `label`
   * into part 1, and the next read of that label entry fails, as a transient read error does. The call record starts then.
   */
  async function heldMeetingUnreadableLabel(label: string, heldPart: string = ARCHIVE): Promise<{ h: ArchiveHarness; met: Unreadable }> {
    const h = harness({ archive: true, settings: { mergeWindow: W } });
    if (heldPart === PART_2) {
      h.archive.plant(ARCHIVE, [{ name: 'src/util_20261201090000.ts', data: 'util' }]);
      h.archive.plant(PART_2, [{ name: 'src/main_20261203090000.ts', data: 'older main' }]);
    }
    savedVersion(await requestAt(h, NOW, 'a'));
    assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'held text')), { saved: false, reason: 'deferred' });
    const met: Unreadable = {
      data: '',
      sidecar: '',
      offset: undefined,
      archiveBytes: undefined,
      hook: commitBeforeLock(h, heldPart, async () => {
        await h.archive.otherWindow().update(ARCHIVE, (w) =>
          w.append(
            [
              { name: HELD_ENTRY, data: utf8('checkpoint text'), mtimeMs: NOW + 2 * SECOND },
              { name: HELD_ENTRY + META, data: utf8(label), mtimeMs: NOW + 2 * SECOND },
            ],
            'replace',
          ),
        );
        met.data = await h.archive.text(ARCHIVE, HELD_ENTRY);
        met.sidecar = await h.archive.text(ARCHIVE, HELD_ENTRY + META);
        const entry = (await h.archive.directory(ARCHIVE))?.entries.find((candidate) => candidate.name === HELD_ENTRY + META);
        assert.ok(entry !== undefined, 'setup: part 1 should hold the sidecar entry');
        met.offset = entry.offset;
        met.archiveBytes = h.fs.bytes(ARCHIVE);
        assert.ok(met.archiveBytes !== undefined, 'setup: part 1 should be a file on the disk');
        h.archive.files.clearCalls();
        h.archive.files.failWhere('read', (call) => call.path === ARCHIVE && call.position === entry.offset);
      }),
    };
    return { h, met };
  }

  const CHECKPOINT_LABEL = JSON.stringify({ kind: 'checkpoint', note: 'before the refactor', source: 'agent' }, null, 2) + '\n';
  const SAVE_LABEL = JSON.stringify({ kind: 'save' }, null, 2) + '\n';

  /** The held write tried to read the label entry in part 1, and that read is the one that failed. */
  function assertLabelReadFailed(h: ArchiveHarness, met: Unreadable): void {
    assert.ok(met.hook.ran, 'setup: the other window never committed its version during the held write');
    assert.ok(
      h.archive.files.readsOf(ARCHIVE).some((call) => call.position === met.offset),
      'setup: the held write never read the label entry, so its failure was not tested',
    );
  }

  it('HK-33: keeps the exact bytes of the version in its own part when the label can not be read under the lock', async () => {
    const { h, met } = await heldMeetingUnreadableLabel(CHECKPOINT_LABEL);
    await endWindow(h);
    assertLabelReadFailed(h, met);
    assert.equal(met.data, 'checkpoint text');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint text');
  });

  it('HK-33: keeps the exact label, with its kind, note and source, when it can not be read under the lock', async () => {
    const { h, met } = await heldMeetingUnreadableLabel(CHECKPOINT_LABEL);
    await endWindow(h);
    assertLabelReadFailed(h, met);
    assert.equal(met.sidecar, CHECKPOINT_LABEL);
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), CHECKPOINT_LABEL);
    const ofSecond = (await h.core.listVersions(SRC)).filter((version) => version.timestamp === stamp(2026, 12, 4, 12, 0, 2));
    assert.deepEqual(
      ofSecond.map((version) => [version.versionPath, version.kind, version.note, version.source]),
      [[`${ARCHIVE}/${HELD_ENTRY}`, 'checkpoint', 'before the refactor', 'agent']],
    );
  });

  it('HK-33: writes nothing into the archive and keeps no plain version when the label can not be read under the lock', async () => {
    const { h, met } = await heldMeetingUnreadableLabel(CHECKPOINT_LABEL);
    await endWindow(h);
    assertLabelReadFailed(h, met);
    // Taking the lock opens the archive for writing; nothing may be written through that handle.
    assert.deepEqual(
      h.archive.files.writesTo(ARCHIVE).filter((call) => call.op !== 'openWrite'),
      [],
      'the held write changed the archive',
    );
    assert.deepEqual(h.fs.bytes(ARCHIVE), met.archiveBytes, 'the archive file is not byte for byte what the other window left');
    assert.deepEqual(h.fs.filePaths(DIR), []);
  });

  it('HK-33: keeps a label it can not read even when that label says save, since it could not know', async () => {
    const { h, met } = await heldMeetingUnreadableLabel(SAVE_LABEL);
    await endWindow(h);
    assertLabelReadFailed(h, met);
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint text');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), SAVE_LABEL);
  });

  it('HK-33: logs at debug level that the held version was skipped because the label could not be read', async () => {
    const { h, met } = await heldMeetingUnreadableLabel(CHECKPOINT_LABEL);
    const before = h.log.debugs.length;
    await endWindow(h);
    assertLabelReadFailed(h, met);
    const lines = h.log.debugs.slice(before).filter((line) => line.includes(`${ARCHIVE}/${HELD_ENTRY}`) && line.includes("couldn't be read"));
    assert.equal(lines.length, 1, JSON.stringify(h.log.debugs.slice(before)));
  });

  it('HK-33: writes nothing into part 2 and keeps part 1 as it was when the label in part 1 can not be read at the look before the write', async () => {
    const { h, met } = await heldMeetingUnreadableLabel(CHECKPOINT_LABEL, PART_2);
    await endWindow(h);
    assertLabelReadFailed(h, met);
    assert.equal(await holds(h, PART_2, HELD_ENTRY), false, 'the held save was written although a label of its second could not be read');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'checkpoint text');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY + META), CHECKPOINT_LABEL);
  });

  it('HK-33: still replaces a version of that second whose label reads as a plain save (control)', async () => {
    const h = harness({ archive: true, settings: { mergeWindow: W } });
    savedVersion(await requestAt(h, NOW, 'a'));
    assert.deepEqual(plain(await requestAt(h, NOW + 2 * SECOND + 400, 'held text')), { saved: false, reason: 'deferred' });
    const hook = commitBeforeLock(h, ARCHIVE, async () => {
      await h.archive.otherWindow().update(ARCHIVE, (w) =>
        w.append(
          [
            { name: HELD_ENTRY, data: utf8('other window save'), mtimeMs: NOW + 2 * SECOND },
            { name: HELD_ENTRY + META, data: utf8(SAVE_LABEL), mtimeMs: NOW + 2 * SECOND },
          ],
          'replace',
        ),
      );
    });
    await endWindow(h);
    assert.ok(hook.ran, 'setup: the other window never committed its save during the held write');
    assert.equal(await h.archive.text(ARCHIVE, HELD_ENTRY), 'held text');
  });
});
