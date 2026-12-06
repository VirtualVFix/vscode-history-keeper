// The recheck residuals of the storage writes over the fake disk: a folder that takes a new version's name before its
// rename (HK-05), an independent version and label that arrive at a move's destination after it was listed (HK-06),
// and a cross-volume copy that stops part way, then a retry (HK-28).
import * as assert from 'node:assert/strict';
import type { SaveOutcome } from '../../../src/contracts';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import type { ProjectInfo } from '../../../src/model';
import { FakeFileSystem, type FsCall } from './fakeFileSystem';
import { NOW_STAMP, harness, savedVersion, sidecarText, utf8 } from './helpers';

const HIST = '/w/alpha/.history';
const DIR = `${HIST}/src`;
const SRC = '/w/alpha/src/main.ts';
const T1 = '20261201090000';
const V_NOW = `${DIR}/main_${NOW_STAMP}.ts`;

/** What a save ended with: its outcome, or the error it rejected with. */
async function settle(promise: Promise<SaveOutcome>): Promise<SaveOutcome | Error> {
  return promise.catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
}

/** The temp files among `paths`. */
function tempFiles(paths: readonly string[]): string[] {
  return paths.filter((filePath) => filePath.endsWith(TEMP_SUFFIX));
}

describe('HistoryCore.saveVersion: a folder that takes the version name before the rename (HK-05)', () => {
  /** Another program makes a folder with a file in it at the new version's path. */
  function folderAtVersionPath(h: ReturnType<typeof harness>): void {
    h.fs.writeOutside(`${V_NOW}/inner/keep.txt`, 'not ours');
  }

  it('HK-05 keeps a folder and its contents that appear at the version path right before the save renames its temp file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('rename', (call) => call.to === V_NOW, () => folderAtVersionPath(h));
    await settle(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(`${V_NOW}/inner/keep.txt`), 'not ours', 'the folder that took the version path was deleted by the save');
    assert.equal(h.fs.isFolder(V_NOW), true);
  });

  it('HK-05 keeps a folder that appears at the version path while the save writes its temp file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('writeFile', (call) => call.path.endsWith(TEMP_SUFFIX), () => folderAtVersionPath(h));
    await settle(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(`${V_NOW}/inner/keep.txt`), 'not ours', 'the folder that took the version path was deleted by the save');
  });

  it('HK-05 keeps a folder that appears at the version path before the rename of a checkpoint with a sidecar', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('rename', (call) => call.to === V_NOW, () => folderAtVersionPath(h));
    await settle(h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'before refactor', source: 'agent' }));
    assert.equal(h.fs.text(`${V_NOW}/inner/keep.txt`), 'not ours', 'the folder that took the version path was deleted by the save');
  });

  it('HK-05 does not report a save as saved when a folder took the version path, and leaves no temp file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('rename', (call) => call.to === V_NOW, () => folderAtVersionPath(h));
    const result = await settle(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.ok(result instanceof Error || !result.saved, 'the save reported a version saved over a folder that took its path');
    assert.deepEqual(tempFiles(h.fs.filePaths()), []);
  });

  it('HK-05 still replaces the earlier version file when a second save lands in the same second (guard)', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'first');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.fs.writeOutside(SRC, 'second');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.replaced?.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'second');
    assert.deepEqual(h.fs.filePaths(HIST), [V_NOW]);
  });

  it('HK-05 still replaces an earlier checkpoint and its label in the same second (guard)', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'old checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, sidecarText({ kind: 'checkpoint', note: 'old' }));
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('new checkpoint'), note: 'new', force: true }));
    assert.equal(outcome.replaced?.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'new checkpoint');
    assert.deepEqual(JSON.parse(h.fs.text(`${V_NOW}.meta.json`) ?? 'null'), { kind: 'checkpoint', note: 'new' });
    assert.deepEqual(tempFiles(h.fs.filePaths()), []);
  });
});

describe('HistoryCore.moveHistory: an independent version and label that arrive after the destination was listed (HK-06)', () => {
  const OURS = sidecarText({ kind: 'checkpoint', note: 'our checkpoint' });
  const THEIRS = sidecarText({ kind: 'checkpoint', note: 'their checkpoint', source: 'agent' });
  const FILE_FROM = `${DIR}/main_${T1}.ts`;
  const FILE_TO = `${DIR}/app_${T1}.ts`;
  const FOLDER_FROM = `${HIST}/src/main_${T1}.ts`;
  const FOLDER_TO = `${HIST}/lib/main_${T1}.ts`;

  /** main.ts has one checkpoint with a label, and is renamed to app.ts, which has no history yet. */
  function fileRename(): ReturnType<typeof harness> {
    const h = harness();
    h.fs.writeOutside(FILE_FROM, 'our payload');
    h.fs.writeOutside(`${FILE_FROM}.meta.json`, OURS);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed source');
    return h;
  }

  /** The folder src, with one labelled checkpoint, moves onto lib, which has history of its own. */
  function folderMerge(): ReturnType<typeof harness> {
    const h = harness();
    h.fs.writeOutside(FOLDER_FROM, 'our payload');
    h.fs.writeOutside(`${FOLDER_FROM}.meta.json`, OURS);
    h.fs.writeOutside(`${HIST}/lib/other_${T1}.ts`, 'already there');
    h.fs.mkdirOutside('/w/alpha/lib');
    return h;
  }

  /** Another window writes a version and its label at `to`. */
  function independentPair(h: ReturnType<typeof harness>, to: string): void {
    h.fs.writeOutside(to, 'their payload');
    h.fs.writeOutside(`${to}.meta.json`, THEIRS);
  }

  /** Whether a call writes, renames or deletes inside the history folder. */
  const changesHistory = (call: FsCall): boolean => [call.path, call.to].some((p) => p !== undefined && p.startsWith(HIST + '/'));

  /** Both pairs are whole: theirs at the new name with its label, ours at the old name, and the clash is in the log. */
  async function assertBothPairsKept(h: ReturnType<typeof harness>, from: string, to: string): Promise<void> {
    assert.equal(h.fs.text(`${to}.meta.json`), THEIRS, 'the label of the version that arrived at the destination was lost or replaced');
    assert.equal(h.fs.text(to), 'their payload');
    const arrived = await h.core.versionAt(to);
    assert.deepEqual([arrived?.kind, arrived?.note, arrived?.source], ['checkpoint', 'their checkpoint', 'agent']);
    assert.equal(h.fs.text(from), 'our payload');
    assert.equal(h.fs.text(`${from}.meta.json`), OURS);
    assert.ok(
      h.log.warnings.some((message) => message.includes(from) && message.includes(to)),
      JSON.stringify(h.log.warnings),
    );
  }

  it('HK-06 keeps a version and label that arrive at the new name before the mover writes its label, and the source pair stays', async () => {
    const h = fileRename();
    h.fs.onNext(['writeFile', 'rename', 'createDirectory', 'deleteFile'], changesHistory, () => independentPair(h, FILE_TO));
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
    await assertBothPairsKept(h, FILE_FROM, FILE_TO);
  });

  it('HK-06 keeps a version and label that arrive at the new name between the label write and the version move, and the source pair stays', async () => {
    const h = fileRename();
    h.fs.onNext('rename', (call) => call.path === FILE_FROM && call.to === FILE_TO, () => independentPair(h, FILE_TO));
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
    await assertBothPairsKept(h, FILE_FROM, FILE_TO);
  });

  it('HK-06 keeps a version and label that arrive inside a merged folder between the label write and the version move', async () => {
    const h = folderMerge();
    h.fs.onNext('rename', (call) => call.path === FOLDER_FROM && call.to === FOLDER_TO, () => independentPair(h, FOLDER_TO));
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib').catch(() => undefined);
    await assertBothPairsKept(h, FOLDER_FROM, FOLDER_TO);
  });

  it('HK-06 keeps a label that arrives alone at the new name before the mover writes its own, and leaves the source pair', async () => {
    const h = fileRename();
    h.fs.onNext(['writeFile', 'rename', 'createDirectory', 'deleteFile'], changesHistory, () => h.fs.writeOutside(`${FILE_TO}.meta.json`, THEIRS));
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
    assert.equal(h.fs.text(`${FILE_TO}.meta.json`), THEIRS, 'the label that arrived at the destination was overwritten');
    assert.equal(h.fs.text(FILE_FROM), 'our payload');
    assert.equal(h.fs.text(`${FILE_FROM}.meta.json`), OURS);
  });
});

describe('HistoryCore.moveHistory: a cross-volume copy that stops part way, then a retry (HK-28)', () => {
  const LEFT: ProjectInfo = { name: 'alpha', root: '/vol1/alpha' };
  const OTHER: ProjectInfo = { name: 'beta', root: '/vol2/beta' };
  const OLD_SOURCE = '/vol1/alpha/src/main.ts';
  const NEW_SOURCE = '/vol2/beta/src/main.ts';
  const FROM = `/vol1/alpha/.history/src/main_${T1}.ts`;
  const TO = `/vol2/beta/.history/src/main_${T1}.ts`;
  const PAYLOAD = 'the whole payload of the checkpoint, long enough to cut in half';
  const LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

  /** alpha on one volume has a labelled checkpoint of main.ts, which moved to beta on another volume. */
  function crossVolume(): ReturnType<typeof harness> {
    const h = harness({ projects: [LEFT, OTHER], fs: new FakeFileSystem({ volumes: ['/vol1', '/vol2'] }) });
    h.fs.writeOutside(FROM, PAYLOAD);
    h.fs.writeOutside(`${FROM}.meta.json`, LABEL);
    h.fs.writeOutside(NEW_SOURCE, 'moved source');
    return h;
  }

  /** Whether `data` is the checkpoint's payload, under whatever name it is written. */
  const isPayload = (_filePath: string, data: Uint8Array): boolean => new TextDecoder().decode(data) === PAYLOAD;

  it('HK-28 leaves nothing at the destination when the cross-volume copy of a version stops part way, and the source pair stays', async () => {
    const h = crossVolume();
    h.fs.failWritePartWay(isPayload);
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE).catch(() => undefined);
    assert.deepEqual(h.fs.filePaths('/vol2/beta/.history'), [], 'the failed copy left files at the destination');
    assert.equal(h.fs.text(FROM), PAYLOAD);
    assert.equal(h.fs.text(`${FROM}.meta.json`), LABEL);
  });

  it('HK-28 finishes on retry with the exact payload, kind, note and source at the destination and nothing left at the source', async () => {
    const h = crossVolume();
    h.fs.failWritePartWay(isPayload);
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE).catch(() => undefined);
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE);
    assert.equal(h.fs.text(TO), PAYLOAD, 'the retry did not put the whole payload at the destination');
    const moved = await h.core.versionAt(TO);
    assert.deepEqual([moved?.kind, moved?.note, moved?.source], ['checkpoint', 'before the agent edit', 'agent']);
    assert.equal(h.fs.text(`${TO}.meta.json`), LABEL);
    assert.deepEqual(h.fs.filePaths('/vol1/alpha/.history'), []);
    assert.deepEqual(h.fs.filePaths('/vol2/beta/.history'), [TO, `${TO}.meta.json`]);
  });

  it('HK-28 keeps an independent version that arrives at the destination while the cross-volume copy stops part way', async () => {
    const h = crossVolume();
    h.fs.failWritePartWay(isPayload, () => h.fs.writeOutside(TO, 'independent version'));
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE).catch(() => undefined);
    assert.equal(h.fs.text(TO), 'independent version', 'the failed copy replaced the version that arrived at the destination');
    assert.deepEqual(h.fs.filePaths('/vol2/beta/.history'), [TO]);
    assert.equal(h.fs.text(FROM), PAYLOAD);
    assert.equal(h.fs.text(`${FROM}.meta.json`), LABEL);
  });
});
