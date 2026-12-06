// HistoryCore saves that name the version folder the user was told about (HK-11, store side). Restore asks the user,
// then queues its safety save; a storage move queued or running at that moment runs first. A save whose `versionDir` is
// no longer the file's version folder when its turn comes keeps nothing and says `moved`, so the copy never lands in a
// folder the user wasn't told about. Saves without `versionDir`, or with the current folder, are kept as before.
import * as assert from 'node:assert/strict';
import type { SaveOutcome, SaveRequest } from '../../../src/contracts';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import { ALPHA, ALPHA_HASH, DATA, NOW_STAMP, harness, plain, savedVersion, utf8, type Harness } from './helpers';

const T1 = '20261201090000';
const NEXT = '/data2';
const FILE = '/w/alpha/src/main.ts';
const OLD_ROOT = `${DATA}/alpha-${ALPHA_HASH}`;
const NEW_ROOT = `${NEXT}/alpha-${ALPHA_HASH}`;
const OLD_DIR = `${OLD_ROOT}/src`;
const NEW_DIR = `${NEW_ROOT}/src`;
/** The current content Restore keeps as its safety version: not ASCII, so the bytes are checked as they are. */
const CURRENT = 'current café ✓\n';

/** A safety save of `CURRENT`, naming `versionDir` when given, as Restore makes it. */
function safetyRequest(versionDir?: string): SaveRequest {
  return { kind: 'beforeRestore', force: true, content: utf8(CURRENT), ...(versionDir === undefined ? {} : { versionDir }) };
}

/** A window in folder mode under /data, with alpha's root holding one version of FILE. */
function folderModeWindow(): Harness {
  const h = harness({ settings: { storageMode: 'folder', storageFolder: DATA } });
  h.fs.writeOutside(`${OLD_ROOT}/project.json`, JSON.stringify(ALPHA, null, 2) + '\n');
  h.fs.writeOutside(`${OLD_DIR}/main_${T1}.ts`, 'main, one');
  h.fs.writeOutside(FILE, CURRENT);
  return h;
}

/**
 * Switches the window's storage folder to /data2 with Move, and queues `request` for FILE while the move is held at its
 * first rename in alpha's root: the save starts after the user answered, behind a move already running. Returns the
 * save's outcome once both are done.
 */
async function saveQueuedBehindMove(h: Harness, request: SaveRequest): Promise<SaveOutcome> {
  h.settings = { ...h.settings, storageFolder: NEXT };
  const queued: { save?: Promise<SaveOutcome> } = {};
  h.fs.onNext(
    'rename',
    (call) => call.path === OLD_ROOT || call.path.startsWith(`${OLD_ROOT}/`),
    () => {
      queued.save = h.core.saveVersion(FILE, request);
    },
  );
  await h.core.applyStorageSettings(true);
  assert.ok(queued.save, 'setup: the move never renamed anything in the old root, so no save was queued behind it');
  return queued.save;
}

/** Files whose name carries the save's timestamp, anywhere on the disk. */
function filesOfThisSave(h: Harness): string[] {
  return h.fs.filePaths().filter((filePath) => filePath.includes(NOW_STAMP));
}

/** Temp files left anywhere on the disk. */
function tempFiles(h: Harness): string[] {
  return h.fs.filePaths().filter((filePath) => filePath.endsWith(TEMP_SUFFIX));
}

describe('HistoryCore.saveVersion: the version folder the user was told about (HK-11)', () => {
  it('HK-11 store side: a save naming the old folder, queued behind a storage move held mid-way, keeps nothing once the move finishes', async () => {
    const h = folderModeWindow();
    assert.equal(h.core.locate(FILE).versionDir, OLD_DIR, 'setup: the version folder before the move');

    const outcome = await saveQueuedBehindMove(h, safetyRequest(OLD_DIR));

    assert.deepEqual(plain(outcome), { saved: false, reason: 'moved' });
    assert.deepEqual(filesOfThisSave(h), [], 'a version was kept at the old or the new place');
    assert.deepEqual(tempFiles(h), [], 'a temp file was left');
    // The move itself went through.
    assert.equal(h.fs.text(`${NEW_DIR}/main_${T1}.ts`), 'main, one', 'the move did not finish');
    assert.equal(h.fs.isFile(`${OLD_DIR}/main_${T1}.ts`), false, 'the old version is still at the old place');
    assert.equal(h.core.locate(FILE).versionDir, NEW_DIR);
    assert.equal(h.core.storageSettingsChanged(), false);
  });

  it('HK-11 store side: a save without a version folder, queued behind the same storage move, keeps its version at the new place', async () => {
    const h = folderModeWindow();

    const saved = savedVersion(await saveQueuedBehindMove(h, safetyRequest()));

    assert.equal(saved.version.versionPath, `${NEW_DIR}/main_${NOW_STAMP}.ts`);
    assert.equal(h.fs.text(`${NEW_DIR}/main_${NOW_STAMP}.ts`), CURRENT);
    assert.equal(h.fs.isFile(`${OLD_DIR}/main_${NOW_STAMP}.ts`), false);
  });

  it('HK-11 store side: a save naming the current version folder is kept there as usual', async () => {
    const h = folderModeWindow();

    const saved = savedVersion(await h.core.saveVersion(FILE, safetyRequest(OLD_DIR)));

    assert.equal(saved.version.versionPath, `${OLD_DIR}/main_${NOW_STAMP}.ts`);
    assert.equal(saved.version.kind, 'beforeRestore');
    assert.equal(h.fs.text(`${OLD_DIR}/main_${NOW_STAMP}.ts`), CURRENT);
  });

  it('HK-11 store side: a retry naming the folder the file has after the move keeps its version there', async () => {
    const h = folderModeWindow();
    const first = await saveQueuedBehindMove(h, safetyRequest(OLD_DIR));
    assert.equal(first.saved, false, 'setup: the first save, naming the old folder, kept a version');

    const saved = savedVersion(await h.core.saveVersion(FILE, safetyRequest(h.core.locate(FILE).versionDir)));

    assert.equal(saved.version.versionPath, `${NEW_DIR}/main_${NOW_STAMP}.ts`);
    assert.equal(h.fs.text(`${NEW_DIR}/main_${NOW_STAMP}.ts`), CURRENT);
  });

  it('HK-11 store side: a save naming another folder with no move at all keeps nothing, says moved and writes nothing', async () => {
    const h = folderModeWindow();
    const before = h.fs.snapshot();
    h.fs.clearCalls();

    const outcome = await h.core.saveVersion(FILE, safetyRequest(NEW_DIR));

    assert.deepEqual(plain(outcome), { saved: false, reason: 'moved' });
    assert.deepEqual(h.fs.writeCalls(), [], 'the save changed the disk');
    assert.deepEqual(h.fs.snapshot(), before);
    assert.deepEqual(tempFiles(h), [], 'a temp file was left');
    assert.deepEqual(h.changes, [], 'the save reported a change');
  });
});
