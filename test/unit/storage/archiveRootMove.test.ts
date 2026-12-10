// Storage moves and Relocate of roots that hold monthly archives. A month the destination root lacks is published with
// `link` (never over an archive that is there), across volumes through a staged copy (HK-28); a month at both places is
// merged, and what clashes stays in the source archive and goes into `MoveReport.left`. A crash between the publish and
// the source's removal leaves the root at two places, read once, and a retry finishes it (HK-14). Relocate keeps the old
// root's project.json while anything stayed (HK-13); a project.json folder is never merged (HK-07); the archive layer's
// lock and leftover files don't move.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { STATE_KEYS } from '../../../src/constants';
import type { StorageTarget } from '../../../src/contracts';
import { folderRootName } from '../../../src/core/storage/layout';
import type { MoveJournalPort } from '../../../src/core/storage/moveJournal';
import type { ProjectInfo } from '../../../src/model';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { ARCHIVE_WRITE_OPS, portError, type ArchiveCall } from './fakeArchiveFiles';
import { FakeFileSystem } from './fakeFileSystem';
import {
  ALPHA,
  ALPHA_HASH,
  DATA,
  FALLBACK,
  harness,
  pathsOf,
  plain,
  sidecarText,
  type ArchiveHarness,
  type ArchiveOptions,
} from './helpers';

const NEXT = '/data2';
const NEXT_TARGET: StorageTarget = { mode: 'folder', folder: NEXT };
const FILE = '/w/alpha/src/main.ts';
const SRC_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
const DEST_ROOT = `${NEXT}/alpha-${ALPHA_HASH}`;
const DEC = 'history-2026-12.zip';
const NOV = 'history-2026-11.zip';
const SRC_DEC = `${SRC_ROOT}/${DEC}`;
const SRC_NOV = `${SRC_ROOT}/${NOV}`;
const DEST_DEC = `${DEST_ROOT}/${DEC}`;
const DEST_NOV = `${DEST_ROOT}/${NOV}`;
const META = '.meta.json';
const T1 = '20261201090000';
const T2 = '20261202090000';
const T_NOV = '20261115090000';
const AGENT = sidecarText({ kind: 'checkpoint', note: 'agent step', source: 'agent' });
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before refactor' });

/** The entry name of `src/<name>.ts` at a timestamp. */
function entry(name: string, timestamp: string): string {
  return `src/${name}_${timestamp}.ts`;
}

/** The text of a `project.json` for `project`, as the store writes it. */
function identity(project: ProjectInfo): string {
  return JSON.stringify({ name: project.name, root: project.root }, null, 2) + '\n';
}

/** What a window keeps across reloads: VS Code's workspace state, as plain keys and values. */
type WorkspaceState = Map<string, unknown>;

/** A journal port over `state` that keeps JSON copies, as workspace state does. */
function journalPort(state: WorkspaceState): MoveJournalPort {
  return {
    read: (): unknown => state.get(STATE_KEYS.pendingStorageMove),
    write: (value: unknown): Promise<void> => {
      if (value === undefined) {
        state.delete(STATE_KEYS.pendingStorageMove);
      } else {
        state.set(STATE_KEYS.pendingStorageMove, JSON.parse(JSON.stringify(value)) as unknown);
      }
      return Promise.resolve();
    },
  };
}

/** What `openWindow` may set. */
interface WindowOptions {
  readonly state?: WorkspaceState;
  readonly fs?: FakeFileSystem;
  readonly archive?: ArchiveOptions;
}

/** A window in folder mode under /data with archives on, and a journal over `state`. */
function openWindow(options: WindowOptions = {}): ArchiveHarness {
  return harness({
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    settings: { storageMode: 'folder', storageFolder: DATA },
    moveJournal: journalPort(options.state ?? new Map()),
    archive: options.archive ?? true,
  });
}

/** The same window after a reload: a new core over the same disk and workspace state. */
function reload(h: ArchiveHarness, state: WorkspaceState): ArchiveHarness {
  return harness({ fs: h.fs, settings: h.settings, moveJournal: journalPort(state), archive: true });
}

/** Switches the window's storage folder to /data2 with Move. */
function moveToNext(h: ArchiveHarness): ReturnType<ArchiveHarness['core']['applyStorageSettings']> {
  h.settings = { ...h.settings, storageFolder: NEXT };
  return h.core.applyStorageSettings(true, NEXT_TARGET);
}

/** Alpha's root under /data: its project.json, a plain version (T1), and November's archive with an agent checkpoint. */
function seedSource(h: ArchiveHarness): void {
  h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
  h.fs.writeOutside(`${SRC_ROOT}/src/main_${T1}.ts`, 'plain one');
  h.archive.plant(SRC_NOV, [
    { name: entry('main', T_NOV), data: 'november' },
    { name: entry('main', T_NOV) + META, data: AGENT },
  ]);
}

/** Alpha's root under /data2, which exists already with its project.json. */
function seedDestination(h: ArchiveHarness): void {
  h.fs.writeOutside(`${DEST_ROOT}/project.json`, identity(ALPHA));
}

/** The live entry names of an archive, sorted; undefined when there is no archive. */
async function namesIn(h: ArchiveHarness, archivePath: string): Promise<string[] | undefined> {
  return (await h.archive.names(archivePath))?.sort();
}

/** The texts of the versions of a source file, newest first. */
async function texts(h: ArchiveHarness, sourcePath: string): Promise<string[]> {
  const versions = await h.core.listVersions(sourcePath);
  return Promise.all(versions.map(async (v) => new TextDecoder().decode(await h.core.readVersion(v))));
}

/** Each version of a source file as `[timestamp, kind, note, source]`, newest first. */
async function metaOf(h: ArchiveHarness, sourcePath: string): Promise<unknown[]> {
  return plain((await h.core.listVersions(sourcePath)).map((v) => [v.timestamp, v.kind, v.note ?? null, v.source ?? null]));
}

/** Each listed file of alpha as `<source path>:<number of versions>`. */
async function filesOfAlpha(h: ArchiveHarness): Promise<string[]> {
  return (await h.core.listFiles(ALPHA)).map((file) => `${file.sourcePath}:${file.versions.length}`);
}

/** Files under `folder` named like the archive layer's lock, staged lock, temp or damaged files. */
function leftoverFiles(h: ArchiveHarness, folder: string): string[] {
  return h.fs.filePaths(folder).filter((p) => /\.hk-(lock|stale|tmp|damaged)$/.test(p));
}

/** Accepts a write to a staged copy of the archive `archiveName` in `root`: `<archive name>.<token>.hk-tmp`. */
function isStagedArchiveCopy(root: string, archiveName: string): (call: ArchiveCall) => boolean {
  return (call) => path.posix.dirname(call.path) === root && path.posix.basename(call.path).startsWith(`${archiveName}.`) && call.path.endsWith('.hk-tmp');
}

describe('HistoryCore archives: a storage move publishes a month the destination root lacks', () => {
  /** Alpha's root at both places; only /data has November's archive. Returns the archive's bytes before the move. */
  function seeded(options: WindowOptions = {}): { h: ArchiveHarness; before: Uint8Array | undefined } {
    const h = openWindow(options);
    seedSource(h);
    seedDestination(h);
    return { h, before: h.fs.bytes(SRC_NOV) };
  }

  it('puts the archive file at the destination with the same bytes', async () => {
    const { h, before } = seeded();
    await moveToNext(h);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(DEST_NOV), before);
  });

  it('removes the archive file from the source root', async () => {
    const { h } = seeded();
    await moveToNext(h);
    assert.equal(h.fs.isFile(SRC_NOV), false);
  });

  it('lists every version from the destination afterwards, with its bytes and labels', async () => {
    const { h } = seeded();
    await moveToNext(h);
    assert.deepEqual(pathsOf(await h.core.listVersions(FILE)), [`${DEST_ROOT}/src/main_${T1}.ts`, `${DEST_NOV}/${entry('main', T_NOV)}`]);
    assert.deepEqual(await texts(h, FILE), ['plain one', 'november']);
    assert.deepEqual(await metaOf(h, FILE), [
      [T1, 'save', null, null],
      [T_NOV, 'checkpoint', 'agent step', 'agent'],
    ]);
  });

  it('ends the move: nothing pending, the settings are where the history is', async () => {
    const { h } = seeded();
    await moveToNext(h);
    assert.equal(h.core.pendingMove(), undefined);
    assert.equal(h.core.storageSettingsChanged(), false);
  });

  it('never replaces an archive that appears at the destination name just before the publish, and merges into it', async () => {
    const { h } = seeded();
    let arrived = false;
    // Another window writes November's archive at the destination as this move takes the source archive's lock.
    h.archive.files.before = (call: ArchiveCall): void => {
      if (!arrived && call.op === 'createExclusive' && call.path.startsWith(SRC_NOV)) {
        arrived = true;
        h.archive.plant(DEST_NOV, [{ name: entry('other', T_NOV), data: 'arrived meanwhile' }]);
      }
    };
    await moveToNext(h);
    assert.ok(arrived, "setup: the move never took the source archive's lock");
    assert.equal(await h.archive.text(DEST_NOV, entry('other', T_NOV)), 'arrived meanwhile');
    assert.equal(await h.archive.text(DEST_NOV, entry('main', T_NOV)), 'november');
    assert.equal(await h.archive.text(DEST_NOV, entry('main', T_NOV) + META), AGENT);
  });
});

describe('HistoryCore archives: publishing a month on another volume (HK-28)', () => {
  /** /data and /data2 are separate volumes; alpha's root at both places, November's archive only at /data. */
  function seeded(): { h: ArchiveHarness; before: Uint8Array | undefined } {
    const h = openWindow({ fs: new FakeFileSystem({ volumes: [DATA, NEXT] }) });
    seedSource(h);
    seedDestination(h);
    return { h, before: h.fs.bytes(SRC_NOV) };
  }

  /** The move with the staged copy of November's archive failing part way. The rejection is swallowed. */
  async function failedCopy(): Promise<{ h: ArchiveHarness; before: Uint8Array | undefined }> {
    const seed = seeded();
    const staged = isStagedArchiveCopy(DEST_ROOT, NOV);
    seed.h.archive.files.failPartWay(staged);
    await moveToNext(seed.h).catch(() => undefined);
    assert.ok(seed.h.archive.files.calls.some(staged), 'setup: the move never wrote a staged copy of the archive');
    return seed;
  }

  it('publishes through a staged copy: the same bytes at the destination, none at the source', async () => {
    const { h, before } = seeded();
    await moveToNext(h);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(DEST_NOV), before);
    assert.equal(h.fs.isFile(SRC_NOV), false);
  });

  it('leaves no staged copy in either root', async () => {
    const { h } = seeded();
    await moveToNext(h);
    assert.ok(h.fs.isFile(DEST_NOV), 'setup: the archive should have moved');
    assert.deepEqual(leftoverFiles(h, DEST_ROOT), []);
    assert.deepEqual(leftoverFiles(h, SRC_ROOT), []);
  });

  it('HK-28 leaves the source archive whole when the copy fails part way', async () => {
    const { h, before } = await failedCopy();
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(SRC_NOV), before);
  });

  it('HK-28 leaves no file at the archive name when the copy fails part way', async () => {
    const { h } = await failedCopy();
    assert.equal(h.fs.isFile(DEST_NOV), false);
  });

  it('HK-28 deletes its own staged copy when the copy fails part way', async () => {
    const { h } = await failedCopy();
    assert.deepEqual(
      h.fs.filePaths(DEST_ROOT).filter((p) => p.endsWith('.hk-tmp')),
      [],
    );
  });

  it('HK-28 keeps every version readable, with its labels, after the copy failed part way', async () => {
    const { h } = await failedCopy();
    assert.deepEqual(await texts(h, FILE), ['plain one', 'november']);
    assert.deepEqual(await metaOf(h, FILE), [
      [T1, 'save', null, null],
      [T_NOV, 'checkpoint', 'agent step', 'agent'],
    ]);
  });

  it('HK-28 a retry after the copy failed part way finishes the move', async () => {
    const { h, before } = await failedCopy();
    await moveToNext(h);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(DEST_NOV), before);
    assert.equal(h.fs.isFile(SRC_NOV), false);
    assert.equal(h.core.pendingMove(), undefined);
  });
});

describe('HistoryCore archives: a storage move merges a month at both places', () => {
  /**
   * December's archive at both places. /data: an agent checkpoint of main, util, a clash and a same-bytes twin. /data2:
   * another file's version, the clash's name with other bytes, and the twin with the same bytes.
   */
  function seeded(): ArchiveHarness {
    const h = openWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [
      { name: entry('main', T2), data: 'source two' },
      { name: entry('main', T2) + META, data: AGENT },
      { name: entry('util', T2), data: 'util' },
      { name: entry('clash', T2), data: 'source clash' },
      { name: entry('same', T2), data: 'same' },
    ]);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [
      { name: entry('other', T1), data: 'dest other' },
      { name: entry('clash', T2), data: 'dest clash' },
      { name: entry('same', T2), data: 'same' },
    ]);
    return h;
  }

  it('adds the entries whose names are free to the destination archive', async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, DEST_DEC), [
      entry('clash', T2),
      entry('main', T2),
      entry('main', T2) + META,
      entry('other', T1),
      entry('same', T2),
      entry('util', T2),
    ]);
    assert.equal(await h.archive.text(DEST_DEC, entry('main', T2)), 'source two');
    assert.equal(await h.archive.text(DEST_DEC, entry('main', T2) + META), AGENT);
  });

  it("keeps the destination archive's own entries byte for byte", async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.ok((await namesIn(h, DEST_DEC))?.includes(entry('main', T2)), 'setup: the merge should have run');
    assert.equal(await h.archive.text(DEST_DEC, entry('other', T1)), 'dest other');
    assert.equal(await h.archive.text(DEST_DEC, entry('clash', T2)), 'dest clash');
    assert.equal(await h.archive.text(DEST_DEC, entry('same', T2)), 'same');
  });

  it('leaves only the conflicting entry in the source archive', async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, SRC_DEC), [entry('clash', T2)]);
    assert.equal(await h.archive.text(SRC_DEC, entry('clash', T2)), 'source clash');
  });

  it('reports the conflict as <source archive>/<entry> in MoveReport.left', async () => {
    const h = seeded();
    const report = await moveToNext(h);
    assert.deepEqual(report.left, [`${SRC_DEC}/${entry('clash', T2)}`]);
  });

  it("HK-13 keeps the old root's project.json while an archive stayed in it", async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.ok((await namesIn(h, DEST_DEC))?.includes(entry('main', T2)), 'setup: the merge should have run');
    assert.equal(h.fs.text(`${SRC_ROOT}/project.json`), identity(ALPHA));
  });

  it("lists only the destination's version of the clashing name once the move is done, and reports the source's", async () => {
    const h = seeded();
    const report = await moveToNext(h);
    // A finished move reads the new root only: what stayed at the source is reported and logged, not listed.
    assert.deepEqual(pathsOf(await h.core.listVersions('/w/alpha/src/clash.ts')), [`${DEST_DEC}/${entry('clash', T2)}`]);
    assert.deepEqual(await texts(h, '/w/alpha/src/clash.ts'), ['dest clash']);
    assert.ok(report.left.includes(`${SRC_DEC}/${entry('clash', T2)}`), JSON.stringify(report.left));
    assert.equal(await h.archive.text(SRC_DEC, entry('clash', T2)), 'source clash');
  });

  it('deletes the source archive once a merge left nothing in it', async () => {
    const h = openWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'source two' }]);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [{ name: entry('other', T1), data: 'dest other' }]);
    await moveToNext(h);
    assert.equal(h.fs.isFile(SRC_DEC), false);
    assert.deepEqual(await namesIn(h, DEST_DEC), [entry('main', T2), entry('other', T1)]);
  });

  it('goes on into the next part of the month when the destination archive is full', async () => {
    const h = openWindow({ archive: { tunables: { maxEntries: 3 } } });
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'source two' }]);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [
      { name: entry('a', T1), data: 'a' },
      { name: entry('b', T1), data: 'b' },
      { name: entry('c', T1), data: 'c' },
    ]);
    await moveToNext(h);
    assert.deepEqual(await namesIn(h, `${DEST_ROOT}/history-2026-12.2.zip`), [entry('main', T2)]);
    assert.deepEqual(await namesIn(h, DEST_DEC), [entry('a', T1), entry('b', T1), entry('c', T1)]);
    assert.equal(h.fs.isFile(SRC_DEC), false);
  });
});

describe('HistoryCore archives: a crash between the publish and the removal at the source (HK-14)', () => {
  /**
   * Alpha's root at both places, November's archive only at /data. The move publishes it at /data2, then the unlink of
   * the source archive fails, as a crash there would leave it: the same archive at both places, the move pending.
   */
  async function crashed(state: WorkspaceState): Promise<{ h: ArchiveHarness; before: Uint8Array | undefined }> {
    const h = openWindow({ state });
    seedSource(h);
    seedDestination(h);
    const before = h.fs.bytes(SRC_NOV);
    h.archive.files.failNext('unlink', SRC_NOV);
    await moveToNext(h).catch(() => undefined);
    assert.ok(h.fs.isFile(DEST_NOV), 'setup: the archive should have been published');
    assert.ok(h.fs.isFile(SRC_NOV), 'setup: the source archive should still be there');
    return { h, before };
  }

  it('HK-14 keeps the move pending, with alpha started', async () => {
    const state: WorkspaceState = new Map();
    const { h } = await crashed(state);
    assert.notEqual(h.core.pendingMove(), undefined);
    const stored = state.get(STATE_KEYS.pendingStorageMove) as Record<string, unknown> | undefined;
    assert.deepEqual(stored?.['started'], [ALPHA.root]);
  });

  const windows: readonly { when: string; open: () => Promise<ArchiveHarness> }[] = [
    { when: 'in the same window', open: async () => (await crashed(new Map())).h },
    {
      when: 'after a reload',
      open: async () => {
        const state: WorkspaceState = new Map();
        return reload((await crashed(state)).h, state);
      },
    },
  ];

  for (const { when, open } of windows) {
    it(`HK-14 lists the archived version that sits at both places once, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(
        (await h.core.listVersions(FILE)).map((v) => v.timestamp),
        [T1, T_NOV],
      );
    });

    it(`HK-14 reads the bytes and labels of each version, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(await texts(h, FILE), ['plain one', 'november']);
      assert.deepEqual(await metaOf(h, FILE), [
        [T1, 'save', null, null],
        [T_NOV, 'checkpoint', 'agent step', 'agent'],
      ]);
    });

    it(`HK-14 lists the file once with each version once, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(await filesOfAlpha(h), [`${FILE}:2`]);
    });

    it(`HK-14 a retry ${when} deletes the source archive and keeps the published one`, async () => {
      const state: WorkspaceState = new Map();
      const { h: crashedWindow, before } = await crashed(state);
      const h = when === 'after a reload' ? reload(crashedWindow, state) : crashedWindow;
      await moveToNext(h);
      assert.equal(h.fs.isFile(SRC_NOV), false);
      assert.ok(before !== undefined);
      assert.deepEqual(h.fs.bytes(DEST_NOV), before);
    });

    it(`HK-14 a retry ${when} ends the move and lists each version once`, async () => {
      const state: WorkspaceState = new Map();
      const { h: crashedWindow } = await crashed(state);
      const h = when === 'after a reload' ? reload(crashedWindow, state) : crashedWindow;
      await moveToNext(h);
      assert.equal(h.core.pendingMove(), undefined);
      assert.deepEqual(pathsOf(await h.core.listVersions(FILE)), [`${DEST_ROOT}/src/main_${T1}.ts`, `${DEST_NOV}/${entry('main', T_NOV)}`]);
    });
  }

  describe('when the two copies of the entry have notes that differ only after 1,000 code points (HK-35)', () => {
    /** 1,000 code points, the most of a note a row shows. */
    const SHOWN = 'n'.repeat(1000);
    const SOURCE_LABEL = sidecarText({ kind: 'checkpoint', note: `${SHOWN} at the source`, source: 'agent' });
    const DEST_LABEL = sidecarText({ kind: 'checkpoint', note: `${SHOWN} at the destination`, source: 'agent' });

    /** `crashed`, then the copy at each place gets its own long note: the same bytes, two versions. */
    async function twoLabels(): Promise<ArchiveHarness> {
      const { h } = await crashed(new Map());
      h.archive.plant(SRC_NOV, [
        { name: entry('main', T_NOV), data: 'november' },
        { name: entry('main', T_NOV) + META, data: SOURCE_LABEL },
      ]);
      h.archive.plant(DEST_NOV, [
        { name: entry('main', T_NOV), data: 'november' },
        { name: entry('main', T_NOV) + META, data: DEST_LABEL },
      ]);
      return h;
    }

    it('HK-35 lists the entry at each place as a version of its own', async () => {
      const h = await twoLabels();
      assert.deepEqual(
        (await h.core.listVersions(FILE)).map((v) => v.timestamp),
        [T1, T_NOV, T_NOV],
      );
    });

    it('HK-35 keeps the entry and its whole note at the source when the one at the destination is deleted', async () => {
      const h = await twoLabels();
      const row = (await h.core.listVersions(FILE)).find((v) => v.versionPath === `${DEST_NOV}/${entry('main', T_NOV)}`);
      assert.ok(row !== undefined, 'setup: the destination row should be listed');
      await h.core.deleteVersions([row]);
      assert.equal(await h.archive.text(SRC_NOV, entry('main', T_NOV)), 'november');
      assert.equal(await h.archive.text(SRC_NOV, entry('main', T_NOV) + META), SOURCE_LABEL);
    });

    it('HK-35 keeps the entry and its whole note at the destination when the one at the source is deleted', async () => {
      const h = await twoLabels();
      const row = (await h.core.listVersions(FILE)).find((v) => v.versionPath === `${SRC_NOV}/${entry('main', T_NOV)}`);
      assert.ok(row !== undefined, 'setup: the source row should be listed');
      await h.core.deleteVersions([row]);
      assert.equal(await h.archive.text(DEST_NOV, entry('main', T_NOV)), 'november');
      assert.equal(await h.archive.text(DEST_NOV, entry('main', T_NOV) + META), DEST_LABEL);
    });
  });
});

describe('HistoryCore archives: a crash before a merge removed what it moved from the source (HK-14)', () => {
  /**
   * December's archive at both places: /data holds main and a clash, /data2 the clash's name with other bytes. The merge
   * adds main to /data2, then the change to the source archive that would remove it fails.
   */
  async function crashed(state: WorkspaceState): Promise<ArchiveHarness> {
    const h = openWindow({ state });
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [
      { name: entry('main', T2), data: 'source two' },
      { name: entry('clash', T2), data: 'source clash' },
    ]);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [{ name: entry('clash', T2), data: 'dest clash' }]);
    // Whichever way the source archive is changed, a rewrite renamed over it or a write in place, that change fails.
    h.archive.files.failWhere('rename', (call) => call.to === SRC_DEC);
    h.archive.files.failWhere('write', (call) => call.path === SRC_DEC);
    await moveToNext(h).catch(() => undefined);
    assert.ok((await namesIn(h, DEST_DEC))?.includes(entry('main', T2)), 'setup: main should have reached /data2');
    assert.ok((await namesIn(h, SRC_DEC))?.includes(entry('main', T2)), 'setup: main should still be at /data');
    return h;
  }

  const windows: readonly { when: string; open: () => Promise<ArchiveHarness> }[] = [
    { when: 'in the same window', open: () => crashed(new Map()) },
    {
      when: 'after a reload',
      open: async () => {
        const state: WorkspaceState = new Map();
        return reload(await crashed(state), state);
      },
    },
  ];

  for (const { when, open } of windows) {
    it(`HK-14 lists an entry that sits in both archives once, ${when}`, async () => {
      const h = await open();
      assert.deepEqual(await texts(h, FILE), ['source two']);
    });

    it(`HK-14 still lists both versions of a name whose bytes differ at the two places, ${when}`, async () => {
      const h = await open();
      assert.deepEqual((await texts(h, '/w/alpha/src/clash.ts')).sort(), ['dest clash', 'source clash']);
    });
  }
});

describe('HistoryCore archives: storage moves into a root that does not exist yet', () => {
  it('renames a project root that holds archives into folder mode, archives included', async () => {
    const h = harness({ archive: true, moveJournal: journalPort(new Map()) });
    const projectArchive = `${ALPHA.root}/.history/${DEC}`;
    h.archive.plant(projectArchive, [{ name: entry('main', T2), data: 'archived two' }]);
    const before = h.fs.bytes(projectArchive);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(SRC_DEC), before);
    assert.equal(h.fs.isFile(projectArchive), false);
    assert.deepEqual(JSON.parse(h.fs.text(`${SRC_ROOT}/project.json`) ?? 'null'), ALPHA);
  });

  it("moves _external's archives with a storage move", async () => {
    const h = harness({ archive: true, moveJournal: journalPort(new Map()) });
    const external = `${FALLBACK}/_external/${DEC}`;
    h.archive.plant(external, [{ name: `tmp/todo_${T2}.txt`, data: 'todo' }]);
    const before = h.fs.bytes(external);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(`${DATA}/_external/${DEC}`), before);
    assert.equal(h.fs.isFile(external), false);
  });

  it('switches without a move and leaves the archive alone', async () => {
    const h = harness({ archive: true });
    const projectArchive = `${ALPHA.root}/.history/${DEC}`;
    h.archive.plant(projectArchive, [{ name: entry('main', T2), data: 'archived two' }]);
    const before = h.fs.bytes(projectArchive);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    const report = await h.core.applyStorageSettings(false);
    assert.deepEqual(plain(report), { left: [] });
    assert.deepEqual(plain(h.core.target), { mode: 'folder', folder: DATA });
    assert.deepEqual(h.fs.bytes(projectArchive), before);
  });

  it('moves a root whose folder named like an archive is plain history of a source folder', async () => {
    const h = harness({ archive: true });
    h.fs.writeOutside(`${ALPHA.root}/.history/${DEC}/notes_${T1}.md`, 'history of a folder named like an archive');
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${SRC_ROOT}/${DEC}/notes_${T1}.md`), 'history of a folder named like an archive');
  });
});

describe('HistoryCore archives: Relocate of a root that holds archives (HK-13)', () => {
  const OLD: ProjectInfo = { name: 'old', root: '/w/old' };
  const OLD_ROOT = `${DATA}/${folderRootName(OLD.root, path.posix)}`;
  const OLD_DEC = `${OLD_ROOT}/${DEC}`;
  const ALPHA_ROOT = SRC_ROOT;
  const ALPHA_DEC = `${ALPHA_ROOT}/${DEC}`;

  /** Folder mode under /data with a closed project's root: project.json, a plain version and December's archive. */
  function seeded(): ArchiveHarness {
    const h = openWindow();
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, identity(OLD));
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'old main');
    h.archive.plant(OLD_DEC, [
      { name: entry('main', T2), data: 'old archived' },
      { name: entry('main', T2) + META, data: AGENT },
    ]);
    return h;
  }

  it("moves the archives into the project's existing root", async () => {
    const h = seeded();
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, identity(ALPHA));
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.deepEqual(await namesIn(h, ALPHA_DEC), [entry('main', T2), entry('main', T2) + META]);
    assert.deepEqual(await texts(h, FILE), ['old archived', 'old main']);
    assert.equal(h.fs.isFolder(OLD_ROOT), false);
  });

  it('renames the whole root, archives included, when the project has no root yet', async () => {
    const h = seeded();
    const before = h.fs.bytes(OLD_DEC);
    await h.core.relocate(OLD_ROOT, ALPHA);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(ALPHA_DEC), before);
    assert.deepEqual(JSON.parse(h.fs.text(`${ALPHA_ROOT}/project.json`) ?? 'null'), ALPHA);
    assert.deepEqual(await metaOf(h, FILE), [
      [T2, 'checkpoint', 'agent step', 'agent'],
      [T1, 'save', null, null],
    ]);
  });

  describe('an archived version clashes with one in the project root', () => {
    function clashing(): ArchiveHarness {
      const h = seeded();
      h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, identity(ALPHA));
      h.archive.plant(ALPHA_DEC, [{ name: entry('main', T2), data: 'alpha archived' }]);
      return h;
    }

    /** The relocate, and a check that it ran: the plain version, which doesn't clash, reached alpha's root. */
    async function relocate(h: ArchiveHarness): Promise<void> {
      await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
      assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts`), 'old main', 'setup: the plain version should have moved');
    }

    it("HK-13 keeps the old root's project.json while an archived version stayed", async () => {
      const h = clashing();
      await relocate(h);
      assert.equal(await h.archive.text(OLD_DEC, entry('main', T2)), 'old archived');
      assert.equal(h.fs.text(`${OLD_ROOT}/project.json`), identity(OLD));
    });

    it('HK-13 reports the archived version it left', async () => {
      const h = clashing();
      const report = await h.core.relocate(OLD_ROOT, ALPHA);
      assert.deepEqual(report.left, [`${OLD_DEC}/${entry('main', T2)}`]);
    });

    it("HK-13 keeps alpha's archived version that was there", async () => {
      const h = clashing();
      await relocate(h);
      assert.equal(await h.archive.text(ALPHA_DEC, entry('main', T2)), 'alpha archived');
    });

    it('HK-13 still lists the old root as an orphan', async () => {
      const h = clashing();
      await relocate(h);
      assert.deepEqual(plain(await h.core.orphanRoots()), [{ root: OLD_ROOT, project: OLD }]);
    });

    it('HK-13 a retry after the clash is gone moves the rest and removes the old root', async () => {
      const h = clashing();
      await relocate(h);
      // The user deals with the clash: alpha's December archive no longer holds that version.
      h.archive.plant(ALPHA_DEC, [{ name: entry('other', T1), data: 'alpha other' }]);
      await h.core.relocate(OLD_ROOT, ALPHA);
      assert.deepEqual(await namesIn(h, ALPHA_DEC), [entry('main', T2), entry('main', T2) + META, entry('other', T1)]);
      assert.equal(h.fs.isFolder(OLD_ROOT), false);
      assert.deepEqual(await h.core.orphanRoots(), []);
    });
  });

  it("HK-13 keeps the old root's project.json while a plain version stayed, after its archives moved", async () => {
    const h = seeded();
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, identity(ALPHA));
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'alpha plain');
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.equal(h.fs.isFile(OLD_DEC), false, 'setup: the archive should have moved');
    assert.equal(h.fs.text(`${OLD_ROOT}/src/main_${T1}.ts`), 'old main');
    assert.equal(h.fs.text(`${OLD_ROOT}/project.json`), identity(OLD));
  });
});

describe('HistoryCore archives: a project.json folder in a root move (HK-07)', () => {
  it('HK-07 leaves a project.json folder of the source root whole, with its snapshots, while its archives move', async () => {
    const h = openWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json/inner_${T1}.ts`, 'history of a folder');
    h.fs.writeOutside(`${SRC_ROOT}/project.json/inner_${T1}.ts${META}`, CHECKPOINT);
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'archived two' }]);
    seedDestination(h);
    const report = await moveToNext(h).catch(() => ({ left: [] as readonly string[] }));
    assert.deepEqual(await namesIn(h, DEST_DEC), [entry('main', T2)], 'setup: the archive should have moved');
    assert.equal(h.fs.text(`${SRC_ROOT}/project.json/inner_${T1}.ts`), 'history of a folder');
    assert.equal(h.fs.text(`${SRC_ROOT}/project.json/inner_${T1}.ts${META}`), CHECKPOINT);
    assert.equal(h.fs.text(`${DEST_ROOT}/project.json`), identity(ALPHA));
    assert.ok(report.left.includes(`${SRC_ROOT}/project.json`), JSON.stringify(report.left));
  });

  it('HK-07 keeps a project.json folder of the destination .history whole when a folder mode root with archives moves in', async () => {
    const h = openWindow();
    const projectHistory = `${ALPHA.root}/.history`;
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'archived two' }]);
    h.fs.writeOutside(`${projectHistory}/project.json/inner_${T1}.ts`, 'history of a folder');
    h.fs.writeOutside(`${projectHistory}/project.json/inner_${T1}.ts${META}`, CHECKPOINT);
    h.settings = { ...h.settings, storageMode: 'project' };
    await h.core.applyStorageSettings(true, { mode: 'project', folder: DATA }).catch(() => undefined);
    assert.deepEqual(await namesIn(h, `${projectHistory}/${DEC}`), [entry('main', T2)], 'setup: the archive should have moved');
    assert.equal(h.fs.text(`${projectHistory}/project.json/inner_${T1}.ts`), 'history of a folder');
    assert.equal(h.fs.text(`${projectHistory}/project.json/inner_${T1}.ts${META}`), CHECKPOINT);
  });
});

describe("HistoryCore archives: the archive layer's own files in a root move", () => {
  const TOKEN = '0123456789abcdef';
  const OCTOBER = `${SRC_ROOT}/history-2026-10.zip`;

  /** Alpha's root at both places; at /data December's archive with a staged lock, a temp file and a damaged copy beside it, and the lock of October's archive held by another window. */
  function seeded(): ArchiveHarness {
    const h = openWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'archived two' }]);
    h.fs.writeOutside(`${SRC_DEC}.hk-lock.${TOKEN}.hk-stale`, 'a lock moved aside');
    h.fs.writeOutside(`${SRC_DEC}.${TOKEN}.hk-tmp`, 'a temp file');
    h.fs.writeOutside(`${SRC_DEC}.${TOKEN}.hk-damaged`, 'a damaged copy');
    h.archive.plantLock(OCTOBER);
    seedDestination(h);
    return h;
  }

  it('moves none of them to the destination root', async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, DEST_DEC), [entry('main', T2)], 'setup: the archive should have moved');
    assert.deepEqual(leftoverFiles(h, DEST_ROOT), []);
  });

  it("leaves another window's lock in the source root", async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, DEST_DEC), [entry('main', T2)], 'setup: the archive should have moved');
    assert.ok(h.fs.isFile(`${OCTOBER}.hk-lock`));
  });
});

// Review fixes (rv-moves).

const HOUR = 60 * 60 * 1000;
const PROJECT_HISTORY = `${ALPHA.root}/.history`;

/**
 * Plants an archive of `items` whose entry holding `brokenData` fails its CRC when read: one byte of its stored data is
 * changed, its records are not, so the directory still lists it.
 */
function plantWithBrokenEntry(h: ArchiveHarness, archivePath: string, items: readonly ZipItem[], brokenData: string): void {
  const bytes = Buffer.from(zipBytes(items));
  const at = bytes.indexOf(Buffer.from(brokenData, 'utf8'));
  assert.ok(at >= 0, 'setup: the broken entry data is in the archive');
  bytes[at] = (bytes[at] ?? 0) ^ 0x20;
  h.fs.writeOutside(archivePath, new Uint8Array(bytes));
}

/**
 * A window after a reload while a move from /data to /data2 is pending with alpha's root started: its history may sit at
 * both places, and both are read.
 */
function startedWindow(state: WorkspaceState = new Map()): ArchiveHarness {
  state.set(STATE_KEYS.pendingStorageMove, {
    previous: { mode: 'folder', folder: DATA },
    next: NEXT_TARGET,
    done: [],
    started: [ALPHA.root],
    elsewhere: {},
    leftover: {},
  });
  return harness({ settings: { storageMode: 'folder', storageFolder: NEXT }, moveJournal: journalPort(state), archive: true });
}

describe('HistoryCore archives: a storage move while another window holds a month lock in the source root (H1)', () => {
  /** The publish case, with November's lock held by a live window for longer than the wait. */
  async function lockedMove(state: WorkspaceState): Promise<{ h: ArchiveHarness; before: Uint8Array | undefined }> {
    const h = openWindow({ state });
    seedSource(h);
    seedDestination(h);
    const before = h.fs.bytes(SRC_NOV);
    h.archive.plantLock(SRC_NOV);
    await moveToNext(h).catch(() => undefined);
    return { h, before };
  }

  it('H1 stops the move: it stays pending, with alpha started', async () => {
    const state: WorkspaceState = new Map();
    const { h } = await lockedMove(state);
    assert.notEqual(h.core.pendingMove(), undefined);
    const stored = state.get(STATE_KEYS.pendingStorageMove) as Record<string, unknown> | undefined;
    assert.deepEqual(stored?.['started'], [ALPHA.root]);
  });

  it('H1 keeps the locked archive whole at the source', async () => {
    const { h, before } = await lockedMove(new Map());
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(SRC_NOV), before);
  });

  it('H1 still lists every version, from both places', async () => {
    const { h } = await lockedMove(new Map());
    assert.deepEqual(await texts(h, FILE), ['plain one', 'november']);
  });
});

describe('HistoryCore archives: a storage move of a root whose archives may not be written (H1)', () => {
  it('H1 refuses before anything changes when the source root holds an archive it may not write', async () => {
    const h = openWindow({ archive: { mayWriteArchives: (root) => root !== SRC_ROOT } });
    seedSource(h);
    seedDestination(h);
    const before = h.fs.snapshot();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(h.fs.snapshot(), before);
  });

  it('H1 says why, naming the source root it may not write', async () => {
    const h = openWindow({ archive: { mayWriteArchives: (root) => root !== SRC_ROOT } });
    seedSource(h);
    seedDestination(h);
    await moveToNext(h).catch(() => undefined);
    assert.notDeepEqual(
      h.log.warnings.filter((line) => line.includes(SRC_ROOT) && line.includes("haven't trusted")),
      [],
      JSON.stringify(h.log.warnings),
    );
  });

  it('H1 refuses before anything changes when the source holds an archive and the destination root, with none, may not be written', async () => {
    const h = openWindow({ archive: { mayWriteArchives: (root) => root !== DEST_ROOT } });
    seedSource(h);
    seedDestination(h);
    const before = h.fs.snapshot();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.notDeepEqual(
      h.log.warnings.filter((line) => line.includes(DEST_ROOT) && line.includes("haven't trusted")),
      [],
      JSON.stringify(h.log.warnings),
    );
  });

  it('H1 refuses before anything changes when the destination root holds an archive it may not write', async () => {
    const h = openWindow({ archive: { mayWriteArchives: (root) => root !== DEST_ROOT } });
    seedSource(h);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [{ name: entry('other', T1), data: 'dest other' }]);
    const before = h.fs.snapshot();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(h.fs.snapshot(), before);
    assert.notDeepEqual(
      h.log.warnings.filter((line) => line.includes(DEST_ROOT) && line.includes("haven't trusted")),
      [],
      JSON.stringify(h.log.warnings),
    );
  });
});

describe('HistoryCore archives: a link that fails for another reason than a taken name or another volume (M1)', () => {
  for (const code of ['EPERM', 'ENOTSUP']) {
    for (const [where, destinationExists] of [
      ['an existing destination root', true],
      ['a new destination root', false],
    ] as const) {
      it(`M1 moves the archive by a merge into ${where} when link fails with ${code}`, async () => {
        const h = openWindow();
        seedSource(h);
        if (destinationExists) {
          seedDestination(h);
        }
        h.archive.files.failNext('link', SRC_NOV, portError(code, 'link', DEST_NOV));
        await moveToNext(h);
        assert.ok(
          h.archive.files.calls.some((call) => call.op === 'link' && call.path === SRC_NOV),
          'setup: the move should have tried to link the archive into place',
        );
        assert.deepEqual(await namesIn(h, DEST_NOV), [entry('main', T_NOV), entry('main', T_NOV) + META]);
        assert.equal(await h.archive.text(DEST_NOV, entry('main', T_NOV)), 'november');
        assert.equal(await h.archive.text(DEST_NOV, entry('main', T_NOV) + META), AGENT);
        assert.equal(h.fs.isFile(SRC_NOV), false);
      });
    }
  }
});

describe('HistoryCore archives: a source entry that cannot be read in a merge (M2)', () => {
  /** December at both places; at /data, `broken` fails its CRC when read. */
  function seeded(): ArchiveHarness {
    const h = openWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    plantWithBrokenEntry(
      h,
      SRC_DEC,
      [
        { name: entry('main', T2), data: 'source two' },
        { name: entry('broken', T2), data: 'broken one' },
        { name: entry('util', T2), data: 'util' },
      ],
      'broken one',
    );
    seedDestination(h);
    h.archive.plant(DEST_DEC, [{ name: entry('other', T1), data: 'dest other' }]);
    return h;
  }

  it('M2 moves the entries that can be read', async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, DEST_DEC), [entry('main', T2), entry('other', T1), entry('util', T2)]);
  });

  it('M2 leaves the entry that cannot be read in the source archive', async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.deepEqual(await namesIn(h, SRC_DEC), [entry('broken', T2)]);
  });

  it('M2 names the entry that cannot be read and reports it in MoveReport.left', async () => {
    const h = seeded();
    const report = await moveToNext(h);
    assert.deepEqual(report.left, [`${SRC_DEC}/${entry('broken', T2)}`]);
    assert.notDeepEqual(
      h.log.warnings.filter((line) => line.includes(SRC_DEC) && line.includes(entry('broken', T2))),
      [],
      JSON.stringify(h.log.warnings),
    );
  });

  it('M2 finishes the move instead of stopping at the entry, so a retry is not needed', async () => {
    const h = seeded();
    await moveToNext(h).catch(() => undefined);
    assert.equal(h.core.pendingMove(), undefined);
    assert.equal(h.core.storageSettingsChanged(), false);
  });
});

describe('HistoryCore archives: deleting a version with a twin at the other place of a started move (M3)', () => {
  /** A pending move with alpha started: November's archive is at both places, byte for byte; a plain version at /data. */
  function twins(): ArchiveHarness {
    const h = startedWindow();
    seedSource(h);
    seedDestination(h);
    h.archive.plant(DEST_NOV, [
      { name: entry('main', T_NOV), data: 'november' },
      { name: entry('main', T_NOV) + META, data: AGENT },
    ]);
    return h;
  }

  it('M3 Delete Version leaves no twin that shows again', async () => {
    const h = twins();
    const version = (await h.core.listVersions(FILE)).find((v) => v.timestamp === T_NOV);
    assert.ok(version !== undefined, 'setup: the twin should be listed');
    await h.core.deleteVersions([version]);
    assert.deepEqual(
      (await h.core.listVersions(FILE)).map((v) => v.timestamp),
      [T1],
    );
  });

  it('M3 Delete Version removes the entry from the archives at both places', async () => {
    const h = twins();
    const version = (await h.core.listVersions(FILE)).find((v) => v.timestamp === T_NOV);
    assert.ok(version !== undefined, 'setup: the twin should be listed');
    await h.core.deleteVersions([version]);
    assert.ok(!((await namesIn(h, SRC_NOV)) ?? []).includes(entry('main', T_NOV)), SRC_NOV);
    assert.ok(!((await namesIn(h, DEST_NOV)) ?? []).includes(entry('main', T_NOV)), DEST_NOV);
  });

  it('M3 Delete File History leaves no hidden twin that shows again', async () => {
    const h = twins();
    await h.core.deleteFileHistory(FILE);
    assert.deepEqual(await h.core.listVersions(FILE), []);
  });
});

describe('HistoryCore archives: one version with other labels at the two places of a started move (L4)', () => {
  it('L4 lists both when the bytes are the same but the sidecars differ', async () => {
    const h = startedWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_NOV, [
      { name: entry('main', T_NOV), data: 'november' },
      { name: entry('main', T_NOV) + META, data: AGENT },
    ]);
    seedDestination(h);
    h.archive.plant(DEST_NOV, [
      { name: entry('main', T_NOV), data: 'november' },
      { name: entry('main', T_NOV) + META, data: CHECKPOINT },
    ]);
    const notes = (await h.core.listVersions(FILE)).map((v) => v.note ?? '').sort();
    assert.deepEqual(notes, ['agent step', 'before refactor']);
  });
});

describe('HistoryCore archives: a rename while a storage move is pending, with a file error at one place', () => {
  const RENAMED_FILE = '/w/alpha/src/renamed.ts';

  /** Alpha started: a plain version of `main` at each place; the folder at /data can't be listed once. */
  function seeded(): ArchiveHarness {
    const h = startedWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.fs.writeOutside(`${SRC_ROOT}/src/main_${T1}.ts`, 'plain one');
    seedDestination(h);
    h.fs.writeOutside(`${DEST_ROOT}/src/main_${T2}.ts`, 'plain two');
    h.fs.writeOutside(RENAMED_FILE, 'renamed file');
    h.fs.failNext('readDirectory', (call) => call.path === `${SRC_ROOT}/src`);
    return h;
  }

  it('moves the history at the other place', async () => {
    const h = seeded();
    await h.core.moveHistory(FILE, RENAMED_FILE).catch(() => undefined);
    assert.ok(
      h.fs.callsOf('readDirectory').some((call) => call.path === `${SRC_ROOT}/src`),
      'setup: the rename never listed the folder at /data',
    );
    assert.equal(h.fs.text(`${DEST_ROOT}/src/renamed_${T2}.ts`), 'plain two');
  });

  it('reports the change once the other places are done', async () => {
    const h = seeded();
    await h.core.moveHistory(FILE, RENAMED_FILE).catch(() => undefined);
    assert.deepEqual(plain(h.changes), [{ sourcePaths: [FILE, RENAMED_FILE] }]);
  });
});

describe('HistoryCore archives: a root that would be renamed whole holds archives or a lock (M5)', () => {
  it('M5 moves a root that holds an archive archive by archive, never by renaming the root folder', async () => {
    const h = openWindow();
    seedSource(h);
    const before = h.fs.bytes(SRC_NOV);
    await moveToNext(h);
    assert.ok(before !== undefined);
    assert.deepEqual(h.fs.bytes(DEST_NOV), before);
    assert.equal(h.fs.text(`${DEST_ROOT}/src/main_${T1}.ts`), 'plain one');
    assert.deepEqual(
      h.fs.callsOf('rename').filter((call) => call.path === SRC_ROOT),
      [],
    );
  });

  it("M5 does not move another window's lock file with a root that would be renamed whole", async () => {
    const h = openWindow();
    const october = `${SRC_ROOT}/history-2026-10.zip`;
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.fs.writeOutside(`${SRC_ROOT}/src/main_${T1}.ts`, 'plain one');
    h.archive.plantLock(october);
    await moveToNext(h).catch(() => undefined);
    assert.equal(h.fs.text(`${DEST_ROOT}/src/main_${T1}.ts`), 'plain one', 'setup: the plain version should have moved');
    assert.equal(h.fs.isFile(`${DEST_ROOT}/history-2026-10.zip.hk-lock`), false);
    assert.ok(h.fs.isFile(`${october}.hk-lock`));
  });
});

describe('HistoryCore archives: the destination folder is synced before the source goes (M6)', () => {
  it('M6 syncs the destination root after a copy across volumes and before the source archive is removed', async () => {
    const h = openWindow({ fs: new FakeFileSystem({ volumes: [DATA, NEXT] }) });
    seedSource(h);
    seedDestination(h);
    await moveToNext(h);
    const calls = h.archive.files.calls;
    const published = calls.findIndex((call) => call.op === 'link' && call.to === DEST_NOV);
    const removed = calls.findIndex((call) => call.op === 'unlink' && call.path === SRC_NOV);
    assert.ok(published >= 0 && removed > published, 'setup: the archive should have been published, then removed at the source');
    assert.ok(
      calls.slice(published, removed).some((call) => call.op === 'syncFolder' && call.path === DEST_ROOT),
      `no syncFolder of ${DEST_ROOT} between the publish and the removal`,
    );
  });

  it('M6 syncs the destination root after a merge created an archive there and before the source is changed', async () => {
    // December at /data2 holds one entry and takes two: the two from /data don't fit, so they go into a new part 2.
    const h = openWindow({ archive: { tunables: { maxEntries: 2 } } });
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [
      { name: entry('main', T2), data: 'source two' },
      { name: entry('util', T2), data: 'util' },
    ]);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [{ name: entry('other', T1), data: 'dest other' }]);
    const part2 = `${DEST_ROOT}/history-2026-12.2.zip`;
    await moveToNext(h).catch(() => undefined);
    const calls = h.archive.files.calls;
    const created = calls.findIndex((call) => ARCHIVE_WRITE_OPS.includes(call.op) && (call.path === part2 || call.to === part2));
    const sourceChanged = calls.findIndex(
      (call, at) => at > created && ((call.op === 'unlink' && call.path === SRC_DEC) || (call.op === 'rename' && call.to === SRC_DEC)),
    );
    assert.ok(created >= 0 && sourceChanged > created, 'setup: a new part should have been created at the destination, then the source changed');
    assert.ok(
      calls.slice(created, sourceChanged).some((call) => call.op === 'syncFolder' && call.path === DEST_ROOT),
      `no syncFolder of ${DEST_ROOT} between creating ${part2} and changing the source`,
    );
  });
});

describe('HistoryCore archives: a source archive that vanishes before its lock is taken (L2)', () => {
  it('L2 publishes nothing and leaves no empty archive at the destination', async () => {
    const h = openWindow();
    seedSource(h);
    seedDestination(h);
    let vanished = false;
    h.archive.files.before = (call: ArchiveCall): void => {
      if (!vanished && call.op === 'createExclusive' && call.path === `${SRC_NOV}.hk-lock`) {
        vanished = true;
        h.fs.deleteOutside(SRC_NOV);
      }
    };
    await moveToNext(h).catch(() => undefined);
    assert.ok(vanished, "setup: the move never took the source archive's lock");
    assert.equal(h.fs.isFile(DEST_NOV), false);
  });
});

describe('HistoryCore archives: what a storage move leaves in the old root (L3)', () => {
  it('L3 removes an old folder mode root that the move left empty, project.json included', async () => {
    const h = openWindow();
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_NOV, [{ name: entry('main', T_NOV), data: 'november' }]);
    seedDestination(h);
    await moveToNext(h);
    assert.ok(h.fs.isFile(DEST_NOV), 'setup: the archive should have moved');
    assert.equal(h.fs.isFolder(SRC_ROOT), false);
  });

  it('L3 removes an old project .history that the move left empty', async () => {
    const h = harness({ archive: true, moveJournal: journalPort(new Map()) });
    h.archive.plant(`${PROJECT_HISTORY}/${NOV}`, [{ name: entry('main', T_NOV), data: 'november' }]);
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.ok(h.fs.isFile(SRC_NOV), 'setup: the archive should have moved');
    assert.equal(h.fs.isFolder(PROJECT_HISTORY), false);
  });

  /** December at /data with a temp file of the archive layer beside it, made `ageMs` ago by both clocks; alpha's root at /data2. */
  function withTemp(ageMs: number): { h: ArchiveHarness; temp: string } {
    const h = openWindow();
    const temp = `${SRC_DEC}.0123456789abcdef.hk-tmp`;
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'source two' }]);
    h.fs.writeOutside(temp, 'a temp file', h.now - ageMs);
    h.archive.files.setMtime(temp, h.archive.clock.time - ageMs);
    seedDestination(h);
    return { h, temp };
  }

  it('L3 deletes a temp file of the archive layer older than an hour from the old root', async () => {
    const { h, temp } = withTemp(2 * HOUR);
    await moveToNext(h).catch(() => undefined);
    assert.ok(h.fs.isFile(DEST_DEC), 'setup: the archive should have moved');
    assert.equal(h.fs.isFile(temp), false);
  });

  it('L3 keeps a temp file of the archive layer younger than an hour, and the old root with it', async () => {
    const { h, temp } = withTemp(10 * 60 * 1000);
    await moveToNext(h).catch(() => undefined);
    assert.ok(h.fs.isFile(DEST_DEC), 'setup: the archive should have moved');
    assert.ok(h.fs.isFile(temp));
    assert.ok(h.fs.isFolder(SRC_ROOT));
  });

  it('L3 keeps a damaged copy of an archive, and the old root with its project.json', async () => {
    const h = openWindow();
    const damaged = `${SRC_DEC}.0123456789abcdef.hk-damaged`;
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(SRC_DEC, [{ name: entry('main', T2), data: 'source two' }]);
    h.fs.writeOutside(damaged, 'a damaged copy');
    seedDestination(h);
    await moveToNext(h).catch(() => undefined);
    assert.ok(h.fs.isFile(DEST_DEC), 'setup: the archive should have moved');
    assert.equal(h.fs.text(damaged), 'a damaged copy');
    assert.equal(h.fs.text(`${SRC_ROOT}/project.json`), identity(ALPHA));
  });
});

// Second review of the moves (rv-moves).

describe('HistoryCore archives: a month part the destination lacks while it has another part of the month (N3)', () => {
  it('N3 merges it instead of linking, so a name the other part holds is a clash', async () => {
    const h = openWindow();
    const srcPart2 = `${SRC_ROOT}/history-2026-12.2.zip`;
    const destPart2 = `${DEST_ROOT}/history-2026-12.2.zip`;
    h.fs.writeOutside(`${SRC_ROOT}/project.json`, identity(ALPHA));
    h.archive.plant(srcPart2, [{ name: entry('main', T2), data: 'source two' }]);
    seedDestination(h);
    h.archive.plant(DEST_DEC, [{ name: entry('main', T2), data: 'dest two' }]);
    const report = await moveToNext(h).catch(() => ({ left: [] as readonly string[] }));
    assert.equal(h.fs.isFile(destPart2), false);
    assert.equal(await h.archive.text(srcPart2, entry('main', T2)), 'source two');
    assert.deepEqual(report.left, [`${srcPart2}/${entry('main', T2)}`]);
  });
});

describe('HistoryCore archives: a file system that reports inode 0 for every folder', () => {
  it('moves the archives between two different roots, which are not one folder because their stamps agree', async () => {
    const h = openWindow();
    seedSource(h);
    seedDestination(h);
    h.archive.files.zeroFolderInodes = true;
    await moveToNext(h);
    assert.ok(h.fs.isFile(DEST_NOV), 'the archive should have moved to the other root');
    assert.equal(h.fs.isFile(SRC_NOV), false);
  });
});

describe('HistoryCore archives: Relocate that stops on a locked archive (N4)', () => {
  const OLD: ProjectInfo = { name: 'old', root: '/w/old' };
  const OLD_ROOT = `${DATA}/${folderRootName(OLD.root, path.posix)}`;
  const OLD_DEC = `${OLD_ROOT}/${DEC}`;

  /** A closed project's root with a plain version and December's archive, which another window holds locked. */
  function locked(): ArchiveHarness {
    const h = openWindow();
    h.fs.writeOutside(`${OLD_ROOT}/project.json`, identity(OLD));
    h.fs.writeOutside(`${OLD_ROOT}/src/main_${T1}.ts`, 'old main');
    h.archive.plant(OLD_DEC, [{ name: entry('main', T2), data: 'old archived' }]);
    h.archive.plantLock(OLD_DEC);
    return h;
  }

  it("N4 writes the new root's project.json once the plain versions moved", async () => {
    const h = locked();
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.equal(h.fs.text(`${SRC_ROOT}/src/main_${T1}.ts`), 'old main', 'setup: the plain version should have moved');
    assert.deepEqual(JSON.parse(h.fs.text(`${SRC_ROOT}/project.json`) ?? 'null'), ALPHA);
  });

  it('N4 reports the change', async () => {
    const h = locked();
    await h.core.relocate(OLD_ROOT, ALPHA).catch(() => undefined);
    assert.equal(h.fs.text(`${SRC_ROOT}/src/main_${T1}.ts`), 'old main', 'setup: the plain version should have moved');
    assert.notDeepEqual(plain(h.changes), []);
  });
});

describe('HistoryCore archives: deleting a version whose twin changed before the delete took its lock', () => {
  it('keeps the twin entry that holds other bytes now', async () => {
    const h = startedWindow();
    seedSource(h);
    seedDestination(h);
    h.archive.plant(DEST_NOV, [
      { name: entry('main', T_NOV), data: 'november' },
      { name: entry('main', T_NOV) + META, data: AGENT },
    ]);
    const version = (await h.core.listVersions(FILE)).find((v) => v.timestamp === T_NOV);
    assert.ok(version !== undefined, 'setup: the twin should be listed');
    const locked: string[] = [];
    h.archive.files.before = (call: ArchiveCall): void => {
      const match = call.op === 'createExclusive' ? /^(.*)\.hk-lock$/.exec(call.path) : null;
      const archivePath = match?.[1];
      if (archivePath === undefined || ![SRC_NOV, DEST_NOV].includes(archivePath)) {
        return;
      }
      locked.push(archivePath);
      if (locked.length === 2) {
        h.archive.plant(archivePath, [{ name: entry('main', T_NOV), data: 'changed twin' }]);
      }
    };
    await h.core.deleteVersions([version]);
    const [, second] = locked;
    assert.ok(second !== undefined, 'setup: the delete should have locked both archives');
    assert.equal(await h.archive.text(second, entry('main', T_NOV)), 'changed twin');
  });
});
