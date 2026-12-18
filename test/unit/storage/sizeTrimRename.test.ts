// HK-76: a size check protects the version its save wrote, whatever moves that version before the queued trim runs. A
// rename of the file or of a folder above it, an intake into a month's archive, or an Unpack changes where the version
// sits, not which save it is. Each trim here runs more than a minute after the save, out of the recent-save grace, so
// only the check's own protection can keep the version.
import * as assert from 'node:assert/strict';
import { until } from '../archive/lockTestKit';
import { ALPHA, NOW, NOW_STAMP, SECOND, harness, savedVersion, stamp, utf8, type Harness } from './helpers';
import { NOVEMBER, ROOT, SRC, TURNS, holdFirstLook, limited, mainAt, noise, save, seed, untilHeld, utilAt, versionsHolding } from './sizeKit';

/** main.ts at Dec 1 10:00: main.ts is the oldest file of the project, so `oldestFiles` takes it first. */
const M1 = stamp(2026, 12, 1, 10);
/** util.ts at Dec 3 11:00. */
const U2 = stamp(2026, 12, 3, 11);
/** Past the recent-save grace of a save at NOW. */
const LATER = NOW + 61 * SECOND;

const RENAMED = '/w/alpha/src/renamed.ts';
const CODE_DIR = '/w/alpha/code';
const IN_CODE = `${CODE_DIR}/main.ts`;

/** The version files of the history of alpha, for failure messages. */
function alphaFiles(h: Harness): string {
  return JSON.stringify(h.fs.filePaths(ROOT));
}

/** Writes the source file at its new name, as the rename on disk left it, so the store reads which kind of thing moved. */
function renamedOnDisk(h: Harness, newSource: string): void {
  h.fs.writeOutside(newSource, 'the source after the rename\n');
}

describe('HistoryCore: a size trim keeps the saved version after a rename (HK-76)', () => {
  /**
   * main.ts at M1 and util.ts at U2, plain, under a 2500-byte limit in `oldestFiles`. A save of main.ts takes the project
   * to 3000 bytes; before its trim runs, `from` is renamed to `to` (the source then sits at `newSource`). The trim takes
   * the oldest file whole, so only the check's protection keeps the saved version.
   */
  async function plainRenamed(from: string, to: string, newSource: string): Promise<{ readonly h: Harness; readonly content: Uint8Array }> {
    const h = harness({ settings: limited(2500, 'oldestFiles') });
    seed(h, mainAt(M1));
    seed(h, utilAt(U2));
    const content = utf8('n'.repeat(1000));
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    h.now = LATER;
    renamedOnDisk(h, newSource);
    await h.core.moveHistory(from, to);
    await h.core.whenIdle();
    return { h, content };
  }

  /** The same with the versions in month archives: main.ts at Nov 10 and util.ts at Nov 20, under a limit of what they weigh. */
  async function archivedRenamed(from: string, to: string, newSource: string): Promise<{ readonly h: Harness; readonly content: Uint8Array }> {
    const h = harness({ settings: limited(0, 'oldestFiles'), archive: true });
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261110100000.ts', data: noise(1, 1000) },
      { name: 'lib/util_20261120100000.ts', data: noise(2, 1000) },
    ]);
    h.settings = { ...h.settings, ...limited((await h.core.measureProject(ALPHA)).liveBytes, 'oldestFiles') };
    const content = noise(3, 1000);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    h.now = LATER;
    renamedOnDisk(h, newSource);
    await h.core.moveHistory(from, to);
    await h.core.whenIdle();
    return { h, content };
  }

  it('keeps the saved plain version when the file is renamed before the trim', async () => {
    const { h, content } = await plainRenamed(SRC, RENAMED, RENAMED);
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${alphaFiles(h)}`);
    assert.equal((await versionsHolding(h, RENAMED, content)).length, 1, `the saved bytes don't open at the new name: ${alphaFiles(h)}`);
  });

  it('keeps the saved plain version when its parent folder is renamed before the trim', async () => {
    const { h, content } = await plainRenamed('/w/alpha/src', CODE_DIR, IN_CODE);
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${alphaFiles(h)}`);
    assert.equal((await versionsHolding(h, IN_CODE, content)).length, 1, `the saved bytes don't open under the new folder: ${alphaFiles(h)}`);
  });

  it('keeps the saved archived version when the file is renamed before the trim', async () => {
    const { h, content } = await archivedRenamed(SRC, RENAMED, RENAMED);
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${alphaFiles(h)}`);
    assert.equal((await versionsHolding(h, RENAMED, content)).length, 1, 'the saved bytes don\'t open at the new name');
  });

  it('keeps the saved archived version when its parent folder is renamed before the trim', async () => {
    const { h, content } = await archivedRenamed('/w/alpha/src', CODE_DIR, IN_CODE);
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${alphaFiles(h)}`);
    assert.equal((await versionsHolding(h, IN_CODE, content)).length, 1, "the saved bytes don't open under the new folder");
  });
});

describe('HistoryCore: a size trim keeps the saved version after an intake or an Unpack (HK-76)', () => {
  it('keeps the saved version that an intake took into a month archive before the trim', async () => {
    const h = harness({ settings: limited(2500, 'oldestFiles', { storageArchive: 'off' }), archive: true });
    h.fs.writeOutside(mainAt(M1), noise(1, 1000));
    h.fs.writeOutside(utilAt(U2), noise(2, 1000));
    const content = noise(3, 1000);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    assert.equal(h.fs.isFile(mainAt(NOW_STAMP)), true, 'setup: the save did not write a plain version');
    h.now = LATER;
    // The size measure is held at its first look at the root while the intake runs, so the trim comes after it.
    const gate = holdFirstLook(h.fs, ROOT);
    try {
      await untilHeld(gate, 'the size measure looking at the root');
      h.settings = { ...h.settings, storageArchive: 'monthly' };
      await h.core.migrate();
      assert.equal(h.fs.isFile(mainAt(NOW_STAMP)), false, 'setup: the intake left the saved version plain');
    } finally {
      gate.open();
    }
    await h.core.whenIdle();
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${alphaFiles(h)}`);
    assert.equal((await versionsHolding(h, SRC, content)).length, 1, 'the saved bytes are gone after the intake and the trim');
  });

  it('keeps the saved version that an Unpack made plain before the trim', async () => {
    const h = harness({ settings: limited(0, 'oldestFiles'), archive: true });
    h.archive.plant(NOVEMBER, [
      { name: 'src/main_20261110100000.ts', data: noise(1, 1000) },
      { name: 'lib/util_20261120100000.ts', data: noise(2, 1000) },
    ]);
    h.settings = { ...h.settings, ...limited((await h.core.measureProject(ALPHA)).liveBytes, 'oldestFiles') };
    const content = noise(3, 1000);
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    h.now = LATER;
    const gate = holdFirstLook(h.fs, ROOT);
    try {
      await untilHeld(gate, 'the size measure looking at the root');
      h.settings = { ...h.settings, storageArchive: 'off' };
      await h.core.unpack();
      assert.equal(h.fs.isFile(mainAt(NOW_STAMP)), true, `setup: the Unpack did not make the saved version plain: ${alphaFiles(h)}`);
    } finally {
      gate.open();
    }
    await h.core.whenIdle();
    assert.ok(h.trims.length > 0, `setup: no trim ran: ${alphaFiles(h)}`);
    assert.equal((await versionsHolding(h, SRC, content)).length, 1, `the saved bytes are gone after the Unpack and the trim: ${alphaFiles(h)}`);
  });
});

describe('HistoryCore: a later size check keeps a saved version whose own check is still in flight (HK-76)', () => {
  const BETA_ROOT = '/w/beta/.history';
  const BETA_SRC = '/w/beta/src/main.ts';
  const BETA_LIB = '/w/beta/lib/b.ts';

  it("keeps the version when the file moves into another project and that project's own check trims first", async () => {
    const h = harness({ settings: limited(2500, 'oldestFiles') });
    seed(h, mainAt(M1));
    seed(h, `${BETA_ROOT}/lib/b_${U2}.ts`);
    const content = utf8('n'.repeat(1000));
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content }));
    // alpha's check stays in flight: its measure is held at its first look at the root.
    const gate = holdFirstLook(h.fs, ROOT);
    try {
      await untilHeld(gate, "alpha's size measure looking at the root");
      h.now = LATER;
      renamedOnDisk(h, BETA_SRC);
      await h.core.moveHistory(SRC, BETA_SRC);
      // beta now holds main.ts at M1 and at NOW, and b.ts at U2; a save of b.ts sets off beta's own check.
      savedVersion(await save(h, BETA_LIB));
      await until(() => h.trims.some((trim) => trim.project?.name === 'beta'), "beta's size trim", TURNS);
    } finally {
      gate.open();
    }
    await h.core.whenIdle();
    assert.equal((await versionsHolding(h, BETA_SRC, content)).length, 1, `the saved bytes are gone: ${JSON.stringify(h.fs.filePaths(BETA_ROOT))}`);
  });
});
