// HistoryCore over the fake disk: clashes when histories merge (HK-06), also by case only on a case-insensitive disk,
// a project.json folder in project mode history (HK-07), and a file history move that fails between its sidecar and
// its version (HK-28).
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { folderRootName } from '../../../src/core/storage/layout';
import { MAX_SIDECAR_BYTES } from '../../../src/core/storage/sidecar';
import { FakeFileSystem } from './fakeFileSystem';
import { assertReadStopsAt, growAllBeforeRead, growBeforeRead, GROWN } from './growingFiles';
import { ALPHA, ALPHA_HASH, DATA, harness, isStagedCopyOf, sidecarText, utf8, type Harness } from './helpers';

const HIST = '/w/alpha/.history';
const DIR = `${HIST}/src`;
const T1 = '20261201090000';
const T2 = '20261202090000';
const ALPHA_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
const CHECKPOINT = sidecarText({ kind: 'checkpoint', note: 'before the deleted file went away' });
const OTHER_NOTE = sidecarText({ kind: 'checkpoint', note: 'the renamed file, same second' });

const MAIN = '/w/alpha/src/main.ts';
const APP = '/w/alpha/src/app.ts';
const MAIN_T1 = `${DIR}/main_${T1}.ts`;
const APP_T1 = `${DIR}/app_${T1}.ts`;

/** Whether some warning names every one of these paths. */
function warnedAbout(h: Harness, ...paths: string[]): boolean {
  return h.log.warnings.some((warning) => paths.every((p) => warning.includes(p)));
}

/** Kind, note, source and text of each version of a source file, newest first. */
async function history(h: Harness, sourcePath: string): Promise<{ kind: string; note?: string; source?: string; text: string }[]> {
  const versions = await h.core.listVersions(sourcePath);
  return Promise.all(
    versions.map(async (v) => ({
      kind: v.kind,
      ...(v.note === undefined ? {} : { note: v.note }),
      ...(v.source === undefined ? {} : { source: v.source }),
      text: new TextDecoder().decode(await h.core.readVersion(v)),
    })),
  );
}

describe('HistoryCore.moveHistory: a clash with history of the new name in the same second (HK-06)', () => {
  /** main.ts is renamed to app.ts, a name whose deleted file left a checkpoint in the same second. */
  function seedClash(h: Harness, main: { text: string; sidecar?: string }, app: { text: string; sidecar?: string }): void {
    h.fs.writeOutside(MAIN_T1, main.text);
    if (main.sidecar !== undefined) {
      h.fs.writeOutside(`${MAIN_T1}.meta.json`, main.sidecar);
    }
    h.fs.writeOutside(APP_T1, app.text);
    if (app.sidecar !== undefined) {
      h.fs.writeOutside(`${APP_T1}.meta.json`, app.sidecar);
    }
    h.fs.writeOutside(APP, 'renamed');
  }

  it('HK-06 keeps the destination checkpoint and its label when a renamed file clashes with it', async () => {
    const h = harness();
    seedClash(h, { text: 'renamed file' }, { text: 'deleted file', sidecar: CHECKPOINT });
    await h.core.moveHistory(MAIN, APP);
    assert.equal(h.fs.text(APP_T1), 'deleted file');
    assert.equal(h.fs.text(`${APP_T1}.meta.json`), CHECKPOINT);
  });

  it('HK-06 leaves the clashing source version and its sidecar at the old name', async () => {
    const h = harness();
    seedClash(h, { text: 'renamed file', sidecar: OTHER_NOTE }, { text: 'deleted file', sidecar: CHECKPOINT });
    await h.core.moveHistory(MAIN, APP);
    assert.equal(h.fs.text(MAIN_T1), 'renamed file');
    assert.equal(h.fs.text(`${MAIN_T1}.meta.json`), OTHER_NOTE);
    assert.equal(h.fs.text(APP_T1), 'deleted file');
    assert.equal(h.fs.text(`${APP_T1}.meta.json`), CHECKPOINT);
  });

  it('HK-06 warns with both paths of a clash it leaves in place', async () => {
    const h = harness();
    seedClash(h, { text: 'renamed file' }, { text: 'deleted file', sidecar: CHECKPOINT });
    await h.core.moveHistory(MAIN, APP);
    assert.ok(warnedAbout(h, MAIN_T1, APP_T1), `no warning names ${MAIN_T1} and ${APP_T1}: ${JSON.stringify(h.log.warnings)}`);
  });

  it('HK-06 keeps both notes when byte-identical snapshots clash with different notes', async () => {
    const h = harness();
    seedClash(h, { text: 'same bytes', sidecar: OTHER_NOTE }, { text: 'same bytes', sidecar: CHECKPOINT });
    await h.core.moveHistory(MAIN, APP);
    assert.deepEqual(await history(h, APP), [{ kind: 'checkpoint', note: 'before the deleted file went away', text: 'same bytes' }]);
    assert.deepEqual(await history(h, MAIN), [{ kind: 'checkpoint', note: 'the renamed file, same second', text: 'same bytes' }]);
  });

  it('HK-06 keeps the destination label when identical bytes clash with a version that has no sidecar', async () => {
    const h = harness();
    seedClash(h, { text: 'same bytes' }, { text: 'same bytes', sidecar: CHECKPOINT });
    await h.core.moveHistory(MAIN, APP);
    assert.equal(h.fs.text(APP_T1), 'same bytes');
    assert.equal(h.fs.text(`${APP_T1}.meta.json`), CHECKPOINT);
  });

  it('HK-06 keeps both versions when two versions without sidecars clash with different bytes', async () => {
    const h = harness();
    seedClash(h, { text: 'renamed file' }, { text: 'deleted file' });
    await h.core.moveHistory(MAIN, APP);
    assert.equal(h.fs.text(APP_T1), 'deleted file');
    assert.equal(h.fs.text(MAIN_T1), 'renamed file');
  });

  it('HK-06 drops the source copy of a clash with identical bytes and identical sidecars', async () => {
    const h = harness();
    seedClash(h, { text: 'same bytes', sidecar: CHECKPOINT }, { text: 'same bytes', sidecar: CHECKPOINT });
    await h.core.moveHistory(MAIN, APP);
    assert.equal(h.fs.text(APP_T1), 'same bytes');
    assert.equal(h.fs.text(`${APP_T1}.meta.json`), CHECKPOINT);
    assert.deepEqual(await h.core.listVersions(MAIN), []);
  });

  for (const [what, grows] of [
    ['version', APP_T1],
    ['label', `${APP_T1}.meta.json`],
  ] as const) {
    it(`HK-37: reads the ${what} at the new name only up to the size of the source's and one byte more, and keeps both pairs when it grew after the stat`, async () => {
      const h = harness();
      seedClash(h, { text: 'same bytes', sidecar: CHECKPOINT }, { text: 'same bytes', sidecar: CHECKPOINT });
      const measured = what === 'version' ? utf8('same bytes').byteLength : utf8(CHECKPOINT).byteLength;
      const growth = growBeforeRead(h.fs, (filePath) => filePath === grows);
      await h.core.moveHistory(MAIN, APP);
      assert.equal(growth.grownPath(), grows, `setup: the ${what} at the new name was never read`);
      assertReadStopsAt(h.fs, grows, measured + 1);
      assert.equal(h.fs.text(grows), GROWN);
      assert.equal(h.fs.text(MAIN_T1), 'same bytes', 'the source version went although the copy at the new name differs');
      assert.equal(h.fs.text(`${MAIN_T1}.meta.json`), CHECKPOINT);
      assert.ok(warnedAbout(h, MAIN_T1, APP_T1), JSON.stringify(h.log.warnings));
    });
  }

  describe('a version whose label is over 64 KiB (HK-38)', () => {
    const LARGE = sidecarText({ kind: 'checkpoint', note: 'x'.repeat(MAX_SIDECAR_BYTES) });
    const LABEL = `${MAIN_T1}.meta.json`;

    /** The pair and its label stay at the old name, byte for byte, with the clash warning, and nothing is at the new name. */
    async function assertLeft(h: Harness, label: string): Promise<void> {
      assert.equal(h.fs.text(MAIN_T1), 'renamed file');
      assert.equal(h.fs.text(LABEL), label);
      assert.equal(h.fs.isFile(APP_T1), false);
      assert.equal(h.fs.isFile(`${APP_T1}.meta.json`), false);
      assert.ok(h.log.warnings.some((warning) => warning.startsWith(`Left ${MAIN_T1} where it is:`)), JSON.stringify(h.log.warnings));
      assert.equal((await h.core.listVersions(MAIN)).length, 1);
    }

    it('HK-38: leaves the pair where it is, reading the label only up to 64 KiB and one byte more', async () => {
      const h = harness();
      h.fs.writeOutside(MAIN_T1, 'renamed file');
      h.fs.writeOutside(LABEL, LARGE);
      h.fs.writeOutside(APP, 'renamed');
      await h.core.moveHistory(MAIN, APP);
      assert.deepEqual(h.fs.callsOf('readFile').filter((call) => call.path === LABEL), [], `${LABEL} was read whole`);
      for (const read of h.fs.boundedReadsOf(LABEL)) {
        assert.ok(read.limit <= MAX_SIDECAR_BYTES + 1, `a read of the label asked for ${read.limit} bytes`);
      }
      await assertLeft(h, LARGE);
    });

    it('HK-38: leaves the pair where it is when its label grew past 64 KiB before the move read it', async () => {
      const h = harness();
      h.fs.writeOutside(MAIN_T1, 'renamed file');
      h.fs.writeOutside(LABEL, CHECKPOINT);
      h.fs.writeOutside(APP, 'renamed');
      const growth = growBeforeRead(h.fs, (filePath) => filePath === LABEL, LARGE);
      await h.core.moveHistory(MAIN, APP);
      assert.equal(growth.grownPath(), LABEL, 'setup: the move never read the label');
      assertReadStopsAt(h.fs, LABEL, MAX_SIDECAR_BYTES + 1);
      await assertLeft(h, LARGE);
    });

    it('HK-38: still moves a pair whose label is exactly 64 KiB', async () => {
      const h = harness();
      const atLimit = CHECKPOINT.slice(0, -2) + ' '.repeat(MAX_SIDECAR_BYTES - utf8(CHECKPOINT).byteLength) + '}\n';
      assert.equal(utf8(atLimit).byteLength, MAX_SIDECAR_BYTES, 'setup: the label must be exactly 64 KiB');
      h.fs.writeOutside(MAIN_T1, 'renamed file');
      h.fs.writeOutside(LABEL, atLimit);
      h.fs.writeOutside(APP, 'renamed');
      await h.core.moveHistory(MAIN, APP);
      assert.equal(h.fs.text(APP_T1), 'renamed file');
      assert.equal(h.fs.text(`${APP_T1}.meta.json`), atLimit);
      assert.equal(h.fs.isFile(MAIN_T1), false);
    });
  });

  it('HK-06 still moves the versions of the renamed file that do not clash', async () => {
    const h = harness();
    seedClash(h, { text: 'renamed file' }, { text: 'deleted file', sidecar: CHECKPOINT });
    h.fs.writeOutside(`${DIR}/main_${T2}.ts`, 'renamed file, later');
    await h.core.moveHistory(MAIN, APP);
    assert.equal(h.fs.text(`${DIR}/app_${T2}.ts`), 'renamed file, later');
    assert.equal(h.fs.isFile(`${DIR}/main_${T2}.ts`), false);
  });
});

describe('HistoryCore: a clash when two history folders merge (HK-06)', () => {
  it('HK-06 keeps both versions and both labels when a folder move clashes inside the merged folder', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/a_${T1}.ts`, 'from src');
    h.fs.writeOutside(`${HIST}/src/a_${T1}.ts.meta.json`, OTHER_NOTE);
    h.fs.writeOutside(`${HIST}/lib/a_${T1}.ts`, 'already in lib');
    h.fs.writeOutside(`${HIST}/lib/a_${T1}.ts.meta.json`, CHECKPOINT);
    h.fs.mkdirOutside('/w/alpha/lib');
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib');
    assert.equal(h.fs.text(`${HIST}/lib/a_${T1}.ts`), 'already in lib');
    assert.equal(h.fs.text(`${HIST}/lib/a_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${HIST}/src/a_${T1}.ts`), 'from src');
    assert.equal(h.fs.text(`${HIST}/src/a_${T1}.ts.meta.json`), OTHER_NOTE);
    assert.ok(warnedAbout(h, `${HIST}/src/a_${T1}.ts`, `${HIST}/lib/a_${T1}.ts`), JSON.stringify(h.log.warnings));
  });

  it('HK-06 keeps both versions when a storage switch merges into a root that holds the same version name', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'from .history');
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts.meta.json`, OTHER_NOTE);
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'already in the folder');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts`), 'already in the folder');
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${HIST}/src/main_${T1}.ts`), 'from .history');
    assert.equal(h.fs.text(`${HIST}/src/main_${T1}.ts.meta.json`), OTHER_NOTE);
    assert.ok(warnedAbout(h, `${HIST}/src/main_${T1}.ts`, `${ALPHA_ROOT}/src/main_${T1}.ts`), JSON.stringify(h.log.warnings));
  });

  it('HK-06 keeps both notes when a storage switch merges byte-identical versions with different notes', async () => {
    const h = harness();
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts`, 'same bytes');
    h.fs.writeOutside(`${HIST}/src/main_${T1}.ts.meta.json`, OTHER_NOTE);
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'same bytes');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${HIST}/src/main_${T1}.ts.meta.json`), OTHER_NOTE);
    assert.equal(h.fs.text(`${HIST}/src/main_${T1}.ts`), 'same bytes');
  });

  it('HK-06 keeps both versions when relocate merges into a root that holds the same version name', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    const oldRoot = `${DATA}/${folderRootName('/w/old', path.posix)}`;
    h.fs.writeOutside(`${oldRoot}/project.json`, JSON.stringify({ name: 'old', root: '/w/old' }, null, 2) + '\n');
    h.fs.writeOutside(`${oldRoot}/src/main_${T1}.ts`, 'from the old root');
    h.fs.writeOutside(`${oldRoot}/src/main_${T1}.ts.meta.json`, OTHER_NOTE);
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'already in alpha');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`, CHECKPOINT);
    await h.core.relocate(oldRoot, ALPHA);
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts`), 'already in alpha');
    assert.equal(h.fs.text(`${ALPHA_ROOT}/src/main_${T1}.ts.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${oldRoot}/src/main_${T1}.ts`), 'from the old root');
    assert.equal(h.fs.text(`${oldRoot}/src/main_${T1}.ts.meta.json`), OTHER_NOTE);
    assert.ok(warnedAbout(h, `${oldRoot}/src/main_${T1}.ts`, `${ALPHA_ROOT}/src/main_${T1}.ts`), JSON.stringify(h.log.warnings));
  });
});

describe('HistoryCore: two files compared with each other that both grow after the stat, with the same first bytes (HK-37)', () => {
  const NOTES_FROM = `${HIST}/src/notes.txt`;
  const NOTES_TO = `${HIST}/lib/notes.txt`;

  /** Each site that compares a file at the old name with the one at the new name, and how to reach it. */
  const SITES = [
    {
      site: 'the version of a pair at the new name (folderMove sameVersionPair, from moveVersionPair)',
      from: MAIN_T1,
      to: APP_T1,
      text: 'same bytes',
      seed: (h: Harness): void => seedSameSecondPairs(h),
      move: (h: Harness): Promise<unknown> => h.core.moveHistory(MAIN, APP),
      gone: (h: Harness): boolean => h.fs.text(MAIN_T1) === undefined && h.fs.text(`${MAIN_T1}.meta.json`) === undefined,
      warned: [MAIN_T1, APP_T1],
    },
    {
      site: 'the label of a pair at the new name (folderMove sameVersionPair, from moveVersionPair)',
      from: `${MAIN_T1}.meta.json`,
      to: `${APP_T1}.meta.json`,
      text: CHECKPOINT,
      seed: (h: Harness): void => seedSameSecondPairs(h),
      move: (h: Harness): Promise<unknown> => h.core.moveHistory(MAIN, APP),
      gone: (h: Harness): boolean => h.fs.text(MAIN_T1) === undefined && h.fs.text(`${MAIN_T1}.meta.json`) === undefined,
      warned: [MAIN_T1, APP_T1],
    },
    {
      site: 'a file that is no version, met by a folder merge (folderMove moveOntoFile)',
      from: NOTES_FROM,
      to: NOTES_TO,
      text: 'same notes',
      seed: (h: Harness): void => {
        h.fs.writeOutside(NOTES_FROM, 'same notes');
        h.fs.writeOutside(NOTES_TO, 'same notes');
        h.fs.mkdirOutside('/w/alpha/lib');
      },
      move: (h: Harness): Promise<unknown> => h.core.moveHistory('/w/alpha/src', '/w/alpha/lib'),
      gone: (h: Harness): boolean => h.fs.text(NOTES_FROM) === undefined,
      warned: [NOTES_FROM, NOTES_TO],
    },
  ] as const;

  /** main.ts is renamed to app.ts, whose deleted file left a pair with the same bytes and label in the same second. */
  function seedSameSecondPairs(h: Harness): void {
    h.fs.writeOutside(MAIN_T1, 'same bytes');
    h.fs.writeOutside(`${MAIN_T1}.meta.json`, CHECKPOINT);
    h.fs.writeOutside(APP_T1, 'same bytes');
    h.fs.writeOutside(`${APP_T1}.meta.json`, CHECKPOINT);
    h.fs.writeOutside(APP, 'renamed');
  }

  for (const { site, from, to, text, seed, move, gone, warned } of SITES) {
    it(`keeps both exact files when both grow past the measured size and one byte with the same first bytes: ${site}`, async () => {
      const h = harness();
      seed(h);
      // Far past the measured size and one byte, the same up to the last byte: a read capped there sees no difference.
      const shared = `${text}${'x'.repeat(4096)}`;
      const grownFrom = `${shared}A`;
      const grownTo = `${shared}B`;
      const grew = growAllBeforeRead(
        h.fs,
        new Map([
          [from, grownFrom],
          [to, grownTo],
        ]),
        // The compare's own read, after its stats: the measured size and one byte.
        utf8(text).byteLength + 1,
      );
      await move(h);
      assert.ok(grew(), `setup: the compare never read ${from} or ${to} up to the measured size and one byte`);
      assert.equal(h.fs.text(from), grownFrom, `${from} went, or changed, although the file at the new name differs`);
      assert.equal(h.fs.text(to), grownTo);
      assert.ok(warnedAbout(h, ...warned), JSON.stringify(h.log.warnings));
    });

    it(`still drops the source of an equal pair that doesn't change: ${site}`, async () => {
      const h = harness();
      seed(h);
      await move(h);
      assert.ok(gone(h), `the equal source at ${from} stayed`);
      assert.equal(h.fs.text(to), text);
    });
  }
});

describe('HistoryCore: a clash with a version whose name differs only in case, on a case-insensitive disk (HK-06)', () => {
  // On such a disk `y/README_<T1>.md` and `y/Readme_<T1>.md` are one file. The destination folder lists the second.
  const EXISTING = `${HIST}/y/Readme_${T1}.md`;
  const MOVED = `${HIST}/x/README_${T1}.md`;
  /** The name the moved version would get: the existing version under another case. */
  const TARGET = `${HIST}/y/README_${T1}.md`;

  /** A core over a disk that ignores case, as on macOS and Windows. */
  function caseInsensitiveHarness(): Harness {
    return harness({ fs: new FakeFileSystem({ caseInsensitive: true }) });
  }

  /** Whether some warning names `from` exactly and `to` in any case. */
  function warnedAboutClash(h: Harness, from: string, to: string): boolean {
    return h.log.warnings.some((warning) => warning.includes(from) && warning.toLowerCase().includes(to.toLowerCase()));
  }

  /** x/README.md moves to y/README.md, where the deleted y/Readme.md left a checkpoint in the same second. */
  function seedRename(h: Harness, movedSidecar: string | undefined): void {
    h.fs.writeOutside(EXISTING, 'readme as it was');
    h.fs.writeOutside(`${EXISTING}.meta.json`, CHECKPOINT);
    h.fs.writeOutside(MOVED, 'README, other bytes');
    if (movedSidecar !== undefined) {
      h.fs.writeOutside(`${MOVED}.meta.json`, movedSidecar);
    }
    h.fs.writeOutside('/w/alpha/y/README.md', 'renamed');
  }

  for (const [label, movedSidecar] of [
    ['with its own label', OTHER_NOTE],
    ['without a label', undefined],
  ] as const) {
    it(`HK-06 moveHistory keeps the destination bytes, label and names when a version ${label} clashes by case only`, async () => {
      const h = caseInsensitiveHarness();
      seedRename(h, movedSidecar);
      await h.core.moveHistory('/w/alpha/x/README.md', '/w/alpha/y/README.md').catch(() => undefined);
      assert.equal(h.fs.text(EXISTING), 'readme as it was');
      assert.equal(h.fs.text(`${EXISTING}.meta.json`), CHECKPOINT);
      assert.deepEqual(h.fs.relativeFiles(`${HIST}/y`), [`Readme_${T1}.md`, `Readme_${T1}.md.meta.json`]);
    });

    it(`HK-06 moveHistory leaves a version ${label} at its old name when it clashes by case only`, async () => {
      const h = caseInsensitiveHarness();
      seedRename(h, movedSidecar);
      await h.core.moveHistory('/w/alpha/x/README.md', '/w/alpha/y/README.md').catch(() => undefined);
      assert.equal(h.fs.text(MOVED), 'README, other bytes');
      assert.equal(h.fs.text(`${MOVED}.meta.json`), movedSidecar);
    });
  }

  it('HK-06 moveHistory warns with both paths of a clash by case only', async () => {
    const h = caseInsensitiveHarness();
    seedRename(h, OTHER_NOTE);
    await h.core.moveHistory('/w/alpha/x/README.md', '/w/alpha/y/README.md').catch(() => undefined);
    assert.ok(warnedAboutClash(h, MOVED, TARGET), `no warning names ${MOVED} and ${TARGET}: ${JSON.stringify(h.log.warnings)}`);
  });

  describe('a storage switch that merges into a root holding the other case', () => {
    const SOURCE = `${HIST}/y/README_${T1}.md`;
    const DESTINATION = `${ALPHA_ROOT}/y/Readme_${T1}.md`;

    /** Project mode history of y/README.md, and alpha's folder mode root with a checkpoint of y/Readme.md. */
    function seedSwitch(h: Harness): void {
      h.fs.writeOutside(SOURCE, 'README, other bytes');
      h.fs.writeOutside(`${SOURCE}.meta.json`, OTHER_NOTE);
      h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
      h.fs.writeOutside(DESTINATION, 'readme as it was');
      h.fs.writeOutside(`${DESTINATION}.meta.json`, CHECKPOINT);
      h.settings = { ...h.settings, storageMode: 'folder', storageFolder: DATA };
    }

    it('HK-06 keeps the destination bytes, label and names when merged versions clash by case only', async () => {
      const h = caseInsensitiveHarness();
      seedSwitch(h);
      await h.core.applyStorageSettings(true).catch(() => undefined);
      assert.equal(h.fs.text(DESTINATION), 'readme as it was');
      assert.equal(h.fs.text(`${DESTINATION}.meta.json`), CHECKPOINT);
      assert.deepEqual(h.fs.relativeFiles(`${ALPHA_ROOT}/y`), [`Readme_${T1}.md`, `Readme_${T1}.md.meta.json`]);
    });

    it('HK-06 leaves the merged version and its label at the old place when they clash by case only', async () => {
      const h = caseInsensitiveHarness();
      seedSwitch(h);
      await h.core.applyStorageSettings(true).catch(() => undefined);
      assert.equal(h.fs.text(SOURCE), 'README, other bytes');
      assert.equal(h.fs.text(`${SOURCE}.meta.json`), OTHER_NOTE);
    });

    it('HK-06 reports the version that stayed as left and names both paths of a clash by case only', async () => {
      const h = caseInsensitiveHarness();
      seedSwitch(h);
      const report = await h.core.applyStorageSettings(true).catch(() => undefined);
      assert.deepEqual(report?.left, [SOURCE]);
      assert.ok(warnedAboutClash(h, SOURCE, DESTINATION), `no warning names ${SOURCE} and ${DESTINATION}: ${JSON.stringify(h.log.warnings)}`);
    });
  });
});

describe('HistoryCore.applyStorageSettings: a project.json folder in project mode history (HK-07)', () => {
  // Project mode history of a source folder /w/alpha/project.json/, next to alpha's folder mode root.
  const NESTED = `${HIST}/project.json`;

  function seed(h: Harness): void {
    h.fs.writeOutside(`${NESTED}/data_${T1}.txt`, 'nested one');
    h.fs.writeOutside(`${NESTED}/data_${T1}.txt.meta.json`, CHECKPOINT);
    h.fs.writeOutside(`${NESTED}/deep/more_${T2}.txt`, 'nested two');
    h.fs.writeOutside(`${NESTED}/deep/more_${T2}.txt.meta.json`, OTHER_NOTE);
    h.fs.writeOutside(`${ALPHA_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
    h.fs.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'alpha main');
    h.settings = { ...h.settings, storageMode: 'project' };
  }

  it('HK-07 keeps every snapshot and sidecar under a .history/project.json folder when switching to project mode with Move', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.text(`${NESTED}/data_${T1}.txt`), 'nested one');
    assert.equal(h.fs.text(`${NESTED}/data_${T1}.txt.meta.json`), CHECKPOINT);
    assert.equal(h.fs.text(`${NESTED}/deep/more_${T2}.txt`), 'nested two');
    assert.equal(h.fs.text(`${NESTED}/deep/more_${T2}.txt.meta.json`), OTHER_NOTE);
    assert.equal(h.fs.text(`${HIST}/src/main_${T1}.ts`), 'alpha main');
  });

  it('HK-07 names the project.json entry it did not merge in a warning', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.applyStorageSettings(true);
    assert.ok(
      h.log.warnings.some((warning) => warning.includes(NESTED) || warning.includes(`${ALPHA_ROOT}/project.json`)),
      JSON.stringify(h.log.warnings),
    );
  });

  it('HK-07 removes the folder mode root project.json it owns once everything else moved', async () => {
    const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
    seed(h);
    await h.core.applyStorageSettings(true);
    assert.equal(h.fs.isFile(`${ALPHA_ROOT}/project.json`), false);
    assert.deepEqual(h.fs.filePaths(ALPHA_ROOT), []);
  });
});

describe('HistoryCore.moveHistory: a version move that fails after its sidecar moved (HK-28)', () => {
  const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'agent step 3', source: 'agent' });
  const EXPECTED = [{ kind: 'checkpoint', note: 'agent step 3', source: 'agent', text: 'exact payload' }];

  /** One version of main.ts with an agent checkpoint label, nothing at the new name, and a version move that fails. */
  function seedAndFail(h: Harness): void {
    h.fs.writeOutside(MAIN_T1, utf8('exact payload'));
    h.fs.writeOutside(`${MAIN_T1}.meta.json`, AGENT_LABEL);
    h.fs.writeOutside(APP, 'renamed');
    // The rename fails, and so does the copy the move falls back to: its staged write next to the new name.
    h.fs.failNext('rename', (call) => call.path === MAIN_T1);
    h.fs.failNext('writeFile', isStagedCopyOf(APP_T1));
  }

  it('HK-28 keeps the version readable at the old name with its kind, note and source when its move fails', async () => {
    const h = harness();
    seedAndFail(h);
    await h.core.moveHistory(MAIN, APP).catch(() => undefined);
    assert.deepEqual(await history(h, MAIN), EXPECTED);
  });

  it('HK-28 leaves no label at the new name when the version did not move', async () => {
    const h = harness();
    seedAndFail(h);
    await h.core.moveHistory(MAIN, APP).catch(() => undefined);
    assert.equal(h.fs.isFile(APP_T1), false);
    assert.equal(h.fs.isFile(`${APP_T1}.meta.json`), false);
  });

  it('HK-28 a retry moves the exact payload, note, kind and source to the new name', async () => {
    const h = harness();
    seedAndFail(h);
    await h.core.moveHistory(MAIN, APP).catch(() => undefined);
    await h.core.moveHistory(MAIN, APP);
    assert.deepEqual(await history(h, APP), EXPECTED);
    assert.deepEqual(await history(h, MAIN), []);
  });
});
