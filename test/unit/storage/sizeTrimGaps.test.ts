// The size trim leaves gaps between its batches (review of 882c7d7, row SL): work queued while a pass runs gets its turn
// in the next gap, not after the whole pass. A save queued during a batch returns before the pass's last batch, and the
// pass still ends at its target with the survivors a control expects. That save's own size check joins or follows the
// pass in the same window: no second take of the size lock, no held-back or busy line. A storage switch queued during a
// batch ends the pass in the next gap: the size lock is released and the new root is untouched.
//
// Third review (R3-S1, R3-N1): a storage switch or Relocate in a gap lets go of the pass's size lock before anything moves,
// so the mover finds no lock file in the old root and removes it; the pass's next slice then ends without trying the
// lock again and touches neither root. Disposing the core in a gap ends the pass at its next slice, and the lock goes.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { lockPathOf } from '../../../src/core/archive/names';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import { folderRootName } from '../../../src/core/storage/layout';
import { TRIM_TARGET_RATIO } from '../../../src/core/storage/sizeTrim';
import type { SaveOutcome } from '../../../src/contracts';
import { zipBytes, type ZipItem } from '../archive/lockTestKit';
import { ALPHA, ALPHA_HASH, FALLBACK, harness, stamp, type ArchiveHarness } from './helpers';
import { sizeLockPath } from './roundTwoApi';
import { LIB, NOVEMBER, ROOT, SRC, limited, mainAt, noise } from './sizeKit';

const P1 = mainAt(stamp(2026, 12, 1, 10));
const P2 = mainAt(stamp(2026, 12, 2, 10));
const KEEPER = mainAt(stamp(2026, 12, 3, 10));
/** Where alpha's history goes in folder mode. */
const FOLDER_ROOT = `${FALLBACK}/alpha-${ALPHA_HASH}`;

/** `count` entries of main.ts in `month` of 2026, from the 10th at 10:00, a day apart, 1000 bytes each. */
function monthEntries(month: number, count: number, seedBase: number): ZipItem[] {
  return Array.from({ length: count }, (_, index) => ({ name: `src/main_${stamp(2026, month, 10 + index, 10)}.ts`, data: noise(seedBase + index, 1000) }));
}

/** What happened during the pass, in order. */
type Happening = 'october batch' | 'november batch' | 'plain batch' | 'save written';

/** Where the three batches run: alpha's storage root, the settings that put it there, and what else to write first. */
interface Scene {
  readonly root: string;
  readonly settings: Partial<StoreSettings>;
  readonly seed?: (h: ArchiveHarness) => void;
}

/** Project mode: alpha's history in /w/alpha/.history. */
const PROJECT_SCENE: Scene = { root: ROOT, settings: {} };

/** Folder mode: alpha's history in its root in the fallback folder, with the `project.json` the store writes there. */
const FOLDER_SCENE: Scene = {
  root: FOLDER_ROOT,
  settings: { storageMode: 'folder' },
  seed: (h) => h.fs.writeOutside(`${FOLDER_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n'),
};

/** A scene of three batches and the record of what happened in it. */
interface ThreeBatches {
  readonly h: ArchiveHarness;
  readonly limit: number;
  readonly happenings: Happening[];
  /** Size lock creates in alpha's root. */
  readonly creates: () => number;
}

/**
 * October's and November's zips with two versions each (end-record comments, so every removal rewrites them), plain
 * main.ts at Dec 1, Dec 2 and Dec 3, 1000 bytes each, archives off, under a limit that asks for about 5400 bytes: Purge
 * picks October, November and main.ts at Dec 1, three batches. `duringFirstBatch` runs once, when the trim locks October
 * under the size lock; it may queue work, not wait for it. Records the batches, the writes of util.ts versions and the
 * size lock creates.
 */
async function threeBatches(duringFirstBatch: (h: ArchiveHarness) => void, scene: Scene = PROJECT_SCENE): Promise<ThreeBatches> {
  const { root } = scene;
  const october = `${root}/history-2026-10.zip`;
  const november = `${root}/history-2026-11.zip`;
  const p1 = `${root}/src/main_${stamp(2026, 12, 1, 10)}.ts`;
  const settingsAt = (limitBytes: number): Partial<StoreSettings> => limited(limitBytes, 'oldestVersions', { storageArchive: 'off', ...scene.settings });
  const h = harness({ settings: settingsAt(0), archive: true });
  scene.seed?.(h);
  h.fs.writeOutside(october, zipBytes(monthEntries(10, 2, 80), { comment: 'x' }));
  h.fs.writeOutside(november, zipBytes(monthEntries(11, 2, 90), { comment: 'x' }));
  [p1, `${root}/src/main_${stamp(2026, 12, 2, 10)}.ts`, `${root}/src/main_${stamp(2026, 12, 3, 10)}.ts`].forEach((versionPath, index) =>
    h.fs.writeOutside(versionPath, noise(index + 3, 1000)),
  );
  const total = (await h.core.measureProject(ALPHA)).liveBytes;
  const limit = Math.ceil((total - 5400) / TRIM_TARGET_RATIO);
  h.settings = { ...h.settings, ...settingsAt(limit) };
  const happenings: Happening[] = [];
  let creates = 0;
  let started = false;
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (call.op === 'createExclusive' && call.path === sizeLockPath(root)) {
      creates += 1;
    }
    if (call.op === 'createExclusive' && call.path === lockPathOf(october) && h.fs.isFile(sizeLockPath(root))) {
      happenings.push('october batch');
      if (!started) {
        started = true;
        duringFirstBatch(h);
      }
    }
    if (call.op === 'createExclusive' && call.path === lockPathOf(november) && h.fs.isFile(sizeLockPath(root))) {
      happenings.push('november batch');
    }
    await previous?.(call);
  };
  const isSaved = (filePath: string): boolean => filePath.startsWith(`${root}/lib/util_`);
  const deleteFile = h.fs.deleteFile.bind(h.fs);
  h.fs.deleteFile = async (filePath: string) => {
    if (filePath === p1) {
      happenings.push('plain batch');
    }
    return deleteFile(filePath);
  };
  const rename = h.fs.rename.bind(h.fs);
  h.fs.rename = async (fromPath: string, toPath: string, overwrite?: boolean) => {
    // A rename of main.ts at Dec 1 to a name in its own folder: the plain batch's claim (a storage move takes it elsewhere).
    if (fromPath === p1 && toPath.startsWith(`${root}/src/`)) {
      happenings.push('plain batch');
    }
    if (isSaved(toPath)) {
      happenings.push('save written');
    }
    return rename(fromPath, toPath, overwrite);
  };
  const writeFile = h.fs.writeFile.bind(h.fs);
  h.fs.writeFile = async (filePath: string, data: Uint8Array) => {
    if (isSaved(filePath)) {
      happenings.push('save written');
    }
    return writeFile(filePath, data);
  };
  const createNew = h.fs.createNew.bind(h.fs);
  h.fs.createNew = async (filePath: string, data: Uint8Array) => {
    if (isSaved(filePath)) {
      happenings.push('save written');
    }
    return createNew(filePath, data);
  };
  return { h, limit, happenings, creates: () => creates };
}

describe('HistoryCore: a save queued while a size trim runs (SL)', () => {
  /** `threeBatches` with a 10-byte save of util.ts queued during the first batch, after the Purge and that save. */
  async function saveDuringTrim(): Promise<ThreeBatches & { readonly outcome: SaveOutcome }> {
    let pending: Promise<SaveOutcome> | undefined;
    const scene = await threeBatches((h) => {
      pending = h.core.saveVersion(LIB, { kind: 'save', content: noise(77, 10) });
    });
    await scene.h.core.purge();
    assert.ok(pending !== undefined, 'setup: the trim never locked October under the size lock');
    const outcome = await pending;
    await scene.h.core.whenIdle();
    return { ...scene, outcome };
  }

  it("writes the save's version before the trim's last batch", async () => {
    const { happenings } = await saveDuringTrim();
    const written = happenings.indexOf('save written');
    const lastBatch = Math.max(happenings.lastIndexOf('october batch'), happenings.lastIndexOf('november batch'), happenings.lastIndexOf('plain batch'));
    assert.ok(written >= 0 && written < lastBatch, JSON.stringify(happenings));
  });

  it('still ends at its target, keeping exactly main.ts at Dec 2, the keeper and the saved version', async () => {
    const { h, limit, outcome } = await saveDuringTrim();
    assert.ok(outcome.saved, 'setup: the save wrote no version');
    const survivors = [...(await h.core.listVersions(SRC)), ...(await h.core.listVersions(LIB))].map((version) => version.versionPath).sort();
    const live = (await h.core.measureProject(ALPHA)).liveBytes;
    assert.deepEqual(
      { survivors, atTarget: live <= Math.floor(limit * TRIM_TARGET_RATIO) },
      { survivors: [P2, KEEPER, outcome.version.versionPath].sort(), atTarget: true },
    );
  });

  it("joins or follows the pass with the save's own size check: one size lock create, no busy or held-back line", async () => {
    const { h, creates } = await saveDuringTrim();
    const lockLines = [...h.log.infos, ...h.log.warnings].filter((line) => /busy|size lock|removed nothing/.test(line));
    assert.deepEqual({ creates: creates(), lockLines }, { creates: 1, lockLines: [] });
  });
});

/** A call of the fake disk or the archive port that changes something, as `op path`. */
function changeOf(op: string, filePath: string, to?: string): string {
  return to === undefined ? `${op} ${filePath}` : `${op} ${filePath} -> ${to}`;
}

/** The fake disk's operations that change something. */
const FS_CHANGES: ReadonlySet<string> = new Set(['writeFile', 'rename', 'delete', 'deleteFile', 'deleteEmptyFolder', 'createDirectory', 'linkNew', 'createNew']);
/** The archive port's operations that change something. */
const ARCHIVE_CHANGES: ReadonlySet<string> = new Set(['openWrite', 'createExclusive', 'rename', 'link', 'unlink', 'touch', 'write', 'truncate']);

/** A pass that had `move` queued during its first batch, and what changed in either root from the end of `move` to the end of the Purge. */
interface MovedDuringTrim extends ThreeBatches {
  readonly afterMove: readonly string[];
}

/**
 * `threeBatches` in `scene` with `move` (a switch or a Relocate) queued during the first batch, after the Purge, the move
 * and whenIdle. Records the changes the disk and the archive port saw under `roots` between the end of the move and the
 * end of the Purge: what the pass did after the move.
 */
async function moveDuringTrim(scene: Scene, roots: readonly string[], move: (h: ArchiveHarness) => Promise<unknown>): Promise<MovedDuringTrim> {
  let pending: Promise<unknown> | undefined;
  let marks: { readonly fs: number; readonly archive: number } | undefined;
  const batches = await threeBatches((h) => {
    const queued = move(h);
    pending = queued;
    // Runs right after the move ends: the calls from here on are the pass's.
    const mark = (): void => {
      marks = { fs: h.fs.calls.length, archive: h.archive.files.calls.length };
    };
    void queued.then(mark, mark);
  }, scene);
  const { h } = batches;
  await h.core.purge();
  const ends = { fs: h.fs.calls.length, archive: h.archive.files.calls.length };
  assert.ok(pending !== undefined, 'setup: the trim never locked October under the size lock');
  await pending;
  await h.core.whenIdle();
  const from = marks ?? ends;
  const inRoots = (filePath: string | undefined): boolean => filePath !== undefined && roots.some((root) => filePath === root || filePath.startsWith(`${root}/`));
  const afterMove = [
    ...h.fs.calls.slice(from.fs, ends.fs).filter((call) => FS_CHANGES.has(call.op) && (inRoots(call.path) || inRoots(call.to))),
    ...h.archive.files.calls.slice(from.archive, ends.archive).filter((call) => ARCHIVE_CHANGES.has(call.op) && (inRoots(call.path) || inRoots(call.to))),
  ].map((call) => changeOf(call.op, call.path, call.to));
  return { ...batches, afterMove };
}

describe('HistoryCore: a storage switch queued while a size trim runs (SL)', () => {
  /** `threeBatches` with a switch to folder mode queued during the first batch, after the Purge and the switch. */
  async function switchDuringTrim(): Promise<MovedDuringTrim> {
    return moveDuringTrim(PROJECT_SCENE, [ROOT, FOLDER_ROOT], (h) => {
      h.settings = { ...h.settings, storageMode: 'folder' };
      return h.core.applyStorageSettings(true);
    });
  }

  it('ends the pass in the next gap: November and main.ts at Dec 1 are not taken', async () => {
    const { h } = await switchDuringTrim();
    const november = (await h.archive.names(`${FOLDER_ROOT}/history-2026-11.zip`)) ?? (await h.archive.names(NOVEMBER)) ?? [];
    const p1 = h.fs.isFile(`${FOLDER_ROOT}/src/main_${stamp(2026, 12, 1, 10)}.ts`) || h.fs.isFile(P1);
    assert.deepEqual({ novemberEntries: november.length, p1 }, { novemberEntries: 2, p1: true });
  });

  it('releases the size lock and never takes one in the new root', async () => {
    const { h } = await switchDuringTrim();
    const newRootLocks = h.archive.files.callsOf('createExclusive').filter((call) => call.path === sizeLockPath(FOLDER_ROOT));
    assert.deepEqual(
      { oldLock: h.fs.isFile(sizeLockPath(ROOT)), newLock: h.fs.isFile(sizeLockPath(FOLDER_ROOT)), newRootLocks: newRootLocks.length },
      { oldLock: false, newLock: false, newRootLocks: 0 },
    );
  });

  it('leaves no old root behind: /w/alpha/.history is gone once the pass settles (R3-S1)', async () => {
    const { h } = await switchDuringTrim();
    assert.deepEqual({ oldRoot: h.fs.isFolder(ROOT), left: h.fs.filePaths(ROOT) }, { oldRoot: false, left: [] });
  });

  it('ends the pass after the switch without trying the size lock again or changing either root (R3-S1)', async () => {
    const { afterMove } = await switchDuringTrim();
    assert.deepEqual(afterMove, []);
  });
});

describe('HistoryCore: a switch from folder to project mode queued while a size trim runs (R3-S1)', () => {
  /** The three batches in folder mode, with a switch to project mode queued during the first batch. */
  async function switchToProjectDuringTrim(): Promise<MovedDuringTrim> {
    return moveDuringTrim(FOLDER_SCENE, [FOLDER_ROOT, ROOT], (h) => {
      h.settings = { ...h.settings, storageMode: 'project' };
      return h.core.applyStorageSettings(true);
    });
  }

  it('leaves no old root behind: the storage-folder root and its project.json are gone once the pass settles', async () => {
    const { h } = await switchToProjectDuringTrim();
    assert.deepEqual({ oldRoot: h.fs.isFolder(FOLDER_ROOT), left: h.fs.filePaths(FOLDER_ROOT) }, { oldRoot: false, left: [] });
  });

  it('releases the size lock and never takes one in the new root', async () => {
    const { h } = await switchToProjectDuringTrim();
    const newRootLocks = h.archive.files.callsOf('createExclusive').filter((call) => call.path === sizeLockPath(ROOT));
    assert.deepEqual(
      { oldLock: h.fs.isFile(sizeLockPath(FOLDER_ROOT)), newLock: h.fs.isFile(sizeLockPath(ROOT)), newRootLocks: newRootLocks.length },
      { oldLock: false, newLock: false, newRootLocks: 0 },
    );
  });

  it('ends the pass after the switch without trying the size lock again or changing either root', async () => {
    const { afterMove } = await switchToProjectDuringTrim();
    assert.deepEqual(afterMove, []);
  });
});

describe('HistoryCore: a Relocate queued while a size trim runs (R3-S1)', () => {
  /** A closed project's root in the storage folder, named after its project root. */
  const OLD_ROOT = `${FALLBACK}/${folderRootName('/w/old', path.posix)}`;

  /**
   * The three batches in folder mode, and the root of the closed project /w/old (its project.json and one version of
   * main.ts) in the storage folder, relocated into alpha's root during the first batch.
   */
  async function relocateDuringTrim(): Promise<MovedDuringTrim> {
    const scene: Scene = {
      ...FOLDER_SCENE,
      seed: (h) => {
        FOLDER_SCENE.seed?.(h);
        h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }));
        h.fs.writeOutside(`${OLD_ROOT}/src/main_${stamp(2026, 12, 3, 9)}.ts`, noise(60, 100));
      },
    };
    return moveDuringTrim(scene, [OLD_ROOT, FOLDER_ROOT], (h) => h.core.relocate(OLD_ROOT, ALPHA));
  }

  it('leaves no old root behind once the pass settles', async () => {
    const { h } = await relocateDuringTrim();
    assert.deepEqual({ oldRoot: h.fs.isFolder(OLD_ROOT), left: h.fs.filePaths(OLD_ROOT) }, { oldRoot: false, left: [] });
  });

  it("releases the size lock of alpha's root", async () => {
    const { h } = await relocateDuringTrim();
    assert.equal(h.fs.isFile(sizeLockPath(FOLDER_ROOT)), false);
  });

  it('ends the pass after the Relocate without trying the size lock again or changing either root', async () => {
    const { afterMove } = await relocateDuringTrim();
    assert.deepEqual(afterMove, []);
  });
});

describe('HistoryCore: a project that leaves the window while a size trim runs (R3b-S1)', () => {
  for (const [mode, scene] of [
    ['project', PROJECT_SCENE],
    ['folder', FOLDER_SCENE],
  ] as const) {
    describe(`in ${mode} mode`, () => {
      /** `threeBatches` in `scene` with every project closed during the first batch, after the Purge. */
      async function closedDuringTrim(): Promise<ThreeBatches> {
        let closed = false;
        const batches = await threeBatches((h) => {
          closed = true;
          h.projects = [];
        }, scene);
        await batches.h.core.purge();
        assert.ok(closed, 'setup: the trim never locked October under the size lock');
        return batches;
      }

      it('leaves no size lock file in the root once the Purge settles', async () => {
        const { h } = await closedDuringTrim();
        assert.equal(h.fs.isFile(sizeLockPath(scene.root)), false);
      });

      it('logs no refused move of the lock file', async () => {
        const { h } = await closedDuringTrim();
        assert.deepEqual(
          h.log.warnings.filter((line) => line.startsWith('Refused to move') && line.includes('.hk-lock')),
          [],
        );
      });

      it('runs no batch after the project left: November and main.ts at Dec 1 stay', async () => {
        const { happenings } = await closedDuringTrim();
        assert.deepEqual(
          happenings.filter((happening) => happening === 'november batch' || happening === 'plain batch'),
          [],
          JSON.stringify(happenings),
        );
      });
    });
  }
});

describe('HistoryCore: the core disposed while a size trim runs (R3-N1)', () => {
  /** `threeBatches` with the core disposed during the first batch, after the Purge. */
  async function disposedDuringTrim(): Promise<ThreeBatches> {
    let disposed = false;
    const scene = await threeBatches((h) => {
      disposed = true;
      h.core.dispose();
    });
    await scene.h.core.purge();
    assert.ok(disposed, 'setup: the trim never locked October under the size lock');
    return scene;
  }

  it('removes no plain version after the dispose: main.ts at Dec 1 stays', async () => {
    const { h, happenings } = await disposedDuringTrim();
    assert.deepEqual({ plainBatch: happenings.includes('plain batch'), p1: h.fs.isFile(P1) }, { plainBatch: false, p1: true }, JSON.stringify(happenings));
  });

  it('lets go of the size lock once the pass settles', async () => {
    const { h } = await disposedDuringTrim();
    assert.equal(h.fs.isFile(sizeLockPath(ROOT)), false);
  });
});
