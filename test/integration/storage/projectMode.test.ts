// Saving in `project` mode with `storage.archive` off: where plain versions land on disk and the rules saveVersion applies.
import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import {
  cleanupStorage,
  recordChanges,
  savedVersion,
  setSetting,
  setUpStorage,
  timestampOf,
  track,
  unique,
  usePlainFiles,
  waitFor,
  wholeSecond,
  writeSource,
  type StorageEnv,
} from './helpers';

describe('storage: saving in project mode', () => {
  let env: StorageEnv;
  let id: string;
  /** A new source file in alpha/src with `content`. */
  const alphaFile = (content: string, name = `hk-save-${id}.ts`): string => writeSource(join(env.alpha.root, 'src', name), content);
  /** Version files of `name` (the source's base name without extension) in alpha's `.history/src`. */
  const versionFilesOf = (name: string): string[] => {
    const dir = join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src');
    return existsSync(dir) ? readdirSync(dir).filter((file) => file.startsWith(`${name}_`)) : [];
  };

  beforeEach(async () => {
    env = await setUpStorage();
    // These tests read the plain layout on disk. Saving into monthly archives has its own suite (archives.test.ts).
    await usePlainFiles();
    id = unique();
  });
  afterEach(cleanupStorage);

  it('writes a version to .history/<relative dir>/<name>_<timestamp><ext> with the file bytes', async () => {
    const text = `export const greeting = 'héllo ${id}';\n`;
    const source = alphaFile(text);
    const before = wholeSecond();
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.match(version.timestamp, /^\d{14}$/);
    assert.ok(version.time >= before && version.time <= Date.now(), 'the version time is not the time of the save');
    const expected = join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', `hk-save-${id}_${version.timestamp}.ts`);
    assert.equal(version.versionPath, expected);
    assert.ok(existsSync(expected), 'no version file on disk');
    assert.equal(readFileSync(expected, 'utf8'), text);
  });

  it('names the version with the local time of request.time, floored to the second', async () => {
    const source = alphaFile(`floor ${id}\n`);
    const second = wholeSecond(7);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: second + 789 }));
    assert.equal(version.timestamp, timestampOf(second));
    assert.equal(version.time, second);
    assert.ok(existsSync(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', `hk-save-${id}_${timestampOf(second)}.ts`)));
  });

  it('leaves no temp file next to the version', async () => {
    const source = alphaFile(`temp ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    const dir = join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src');
    assert.equal(
      readdirSync(dir).filter((file) => file.includes(`hk-save-${id}`)).length,
      1,
      `expected only the version, found ${readdirSync(dir).join(', ')}`,
    );
  });

  it('saves the given content instead of the file on disk', async () => {
    const source = alphaFile(`on disk ${id}\n`);
    const content = new TextEncoder().encode(`given ${id}\n`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save', content }));
    assert.equal(readFileSync(version.versionPath, 'utf8'), `given ${id}\n`);
  });

  it('writes a file of beta into beta/.history', async () => {
    const source = writeSource(join(env.beta.root, `hk-sub-${id}`, 'deep', 'util.ts'), `beta ${id}\n`);
    track(join(env.beta.root, `hk-sub-${id}`));
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    const expected = join(env.beta.root, PROJECT_HISTORY_FOLDER, `hk-sub-${id}`, 'deep', `util_${version.timestamp}.ts`);
    assert.equal(version.versionPath, expected);
    assert.ok(existsSync(expected), 'no version file on disk in beta');
  });

  it('keeps the unicode name of a file in its version name', async () => {
    const name = `hk-ünï-日本-${id}`;
    const source = alphaFile(`unicode ${id}\n`, `${name}.md`);
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.equal(version.versionPath, join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', `${name}_${version.timestamp}.md`));
    assert.ok(existsSync(version.versionPath), 'no version file on disk');
  });

  it('lists every version of a file whose name has glob characters, like [id].tsx', async () => {
    const source = alphaFile(`glob ${id}\n`, `[id]-(group)-{x}-${id}.tsx`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(20) }));
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10), content: new TextEncoder().encode('second\n') }));
    const versions = await env.store.listVersions(source);
    assert.equal(versions.length, 2);
    assert.ok(versions.every((version) => existsSync(version.versionPath)), 'a listed version is not on disk');
  });

  it('skips a second save of identical content as unchanged and writes no second file', async () => {
    const source = alphaFile(`same ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(5) }));
    const outcome = await env.store.saveVersion(source, { kind: 'save' });
    assert.deepEqual(outcome, { saved: false, reason: 'unchanged' });
    assert.equal(versionFilesOf(`hk-save-${id}`).length, 1);
  });

  it('keeps an identical save when skipUnchanged is off', async () => {
    await setSetting('skipUnchanged', false);
    const source = alphaFile(`same ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(5) }));
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.equal(versionFilesOf(`hk-save-${id}`).length, 2);
  });

  it('keeps an identical save with force', async () => {
    const source = alphaFile(`same ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(5) }));
    savedVersion(await env.store.saveVersion(source, { kind: 'save', force: true }));
    assert.equal(versionFilesOf(`hk-save-${id}`).length, 2);
  });

  it('keeps a save with changed content as a new version', async () => {
    const source = alphaFile(`first ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(5) }));
    writeSource(source, `second ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.equal(versionFilesOf(`hk-save-${id}`).length, 2);
  });

  it('replaces the version of the same second, keeping one file with the new bytes', async () => {
    // Without a version window: the second save would be held for the window's end.
    await setSetting('mergeWindow', 0);
    const source = alphaFile(`first ${id}\n`);
    const second = wholeSecond(3);
    const first = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: second }));
    const outcome = await env.store.saveVersion(source, { kind: 'save', time: second + 500, content: new TextEncoder().encode(`second ${id}\n`) });
    const version = savedVersion(outcome);
    assert.ok(outcome.saved);
    assert.equal(outcome.replaced?.versionPath, first.versionPath);
    assert.equal(version.versionPath, first.versionPath);
    assert.deepEqual(versionFilesOf(`hk-save-${id}`), [`hk-save-${id}_${timestampOf(second)}.ts`]);
    assert.equal(readFileSync(version.versionPath, 'utf8'), `second ${id}\n`);
  });

  it('holds a save within mergeWindow and writes it at the end of the window, beside the first version', async () => {
    await setSetting('mergeWindow', 60);
    const source = alphaFile(`first ${id}\n`);
    // The window of a version 57 s old ends 3 s from now.
    const first = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(57) }));
    const heldTime = wholeSecond();
    const outcome = await env.store.saveVersion(source, { kind: 'save', time: heldTime, content: new TextEncoder().encode(`second ${id}\n`) });
    assert.deepEqual(outcome, { saved: false, reason: 'deferred' });
    assert.ok(existsSync(first.versionPath), 'the first version of the window is gone');
    await waitFor(() => !env.store.isHolding(), 8000, 'the held save to be written at the end of the window');
    assert.deepEqual(versionFilesOf(`hk-save-${id}`).sort(), [`hk-save-${id}_${first.timestamp}.ts`, `hk-save-${id}_${timestampOf(heldTime)}.ts`].sort());
    assert.equal(readFileSync(join(dirname(first.versionPath), `hk-save-${id}_${timestampOf(heldTime)}.ts`), 'utf8'), `second ${id}\n`);
  });

  it('keeps a checkpoint within mergeWindow beside the newest save', async () => {
    await setSetting('mergeWindow', 60);
    const source = alphaFile(`first ${id}\n`);
    const first = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(30) }));
    writeSource(source, `second ${id}\n`);
    const outcome = await env.store.saveVersion(source, { kind: 'checkpoint', note: 'Before X', time: wholeSecond() });
    savedVersion(outcome);
    assert.ok(outcome.saved);
    assert.equal(outcome.replaced, undefined);
    assert.ok(existsSync(first.versionPath), 'the save was merged into the checkpoint');
  });

  it('skips a file bigger than maxFileSizeMB as tooLarge and writes nothing', async () => {
    await setSetting('maxFileSizeMB', 0.001);
    const source = alphaFile('x'.repeat(4096));
    const outcome = await env.store.saveVersion(source, { kind: 'save' });
    assert.deepEqual(outcome, { saved: false, reason: 'tooLarge' });
    assert.deepEqual(versionFilesOf(`hk-save-${id}`), []);
  });

  it('skips a file bigger than maxFileSizeMB even with force', async () => {
    await setSetting('maxFileSizeMB', 0.001);
    const source = alphaFile('x'.repeat(4096));
    const outcome = await env.store.saveVersion(source, { kind: 'checkpoint', force: true });
    assert.deepEqual(outcome, { saved: false, reason: 'tooLarge' });
  });

  it('keeps a big file when maxFileSizeMB is 0', async () => {
    await setSetting('maxFileSizeMB', 0);
    const source = alphaFile('x'.repeat(4096));
    const version = savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.equal(readFileSync(version.versionPath).length, 4096);
  });

  it('skips a source that does not exist as missing', async () => {
    const outcome = await env.store.saveVersion(join(env.alpha.root, 'src', `hk-nothing-${id}.ts`), { kind: 'save' });
    assert.deepEqual(outcome, { saved: false, reason: 'missing' });
  });

  it('skips a folder as missing', async () => {
    const folder = track(join(env.alpha.root, `hk-folder-${id}`));
    mkdirSync(folder);
    const outcome = await env.store.saveVersion(folder, { kind: 'save' });
    assert.deepEqual(outcome, { saved: false, reason: 'missing' });
  });

  it('skips a file inside .history as insideStorage', async () => {
    const outcome = await env.store.saveVersion(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', 'main_20261120090000.ts'), { kind: 'save' });
    assert.deepEqual(outcome, { saved: false, reason: 'insideStorage' });
  });

  it('skips a file inside the storage folder as insideStorage', async () => {
    const outcome = await env.store.saveVersion(join(env.store.target.folder, '_external', 'tmp', `hk-${id}_20261120090000.txt`), {
      kind: 'save',
      content: new TextEncoder().encode('inside'),
    });
    assert.deepEqual(outcome, { saved: false, reason: 'insideStorage' });
  });

  it('fires onDidChange with the source path after a save', async () => {
    const source = alphaFile(`event ${id}\n`);
    const changes = recordChanges(env.store);
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.ok(
      changes.some((change) => change.sourcePaths?.includes(source)),
      `no change named ${source}: ${JSON.stringify(changes)}`,
    );
  });

  it('deletes versions older than daysLimit after a save, never the new one', async () => {
    await setSetting('daysLimit', 1);
    const source = alphaFile(`old ${id}\n`);
    const old = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(3 * 86400) }));
    assert.ok(existsSync(old.versionPath), 'the version just written was purged');
    writeSource(source, `new ${id}\n`);
    const outcome = await env.store.saveVersion(source, { kind: 'save' });
    const version = savedVersion(outcome);
    assert.ok(outcome.saved);
    assert.equal(outcome.purged, 1);
    assert.ok(!existsSync(old.versionPath), 'the old version is still on disk');
    assert.ok(existsSync(version.versionPath));
  });

  it('keeps old versions when daysLimit is 0', async () => {
    const source = alphaFile(`old ${id}\n`);
    const old = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(400 * 86400) }));
    writeSource(source, `new ${id}\n`);
    const outcome = await env.store.saveVersion(source, { kind: 'save' });
    savedVersion(outcome);
    assert.ok(outcome.saved);
    assert.equal(outcome.purged, 0);
    assert.ok(existsSync(old.versionPath), 'daysLimit 0 purged an old version');
  });

  it('deletes the oldest versions beyond maxVersionsPerFile after a save', async () => {
    await setSetting('maxVersionsPerFile', 2);
    const source = alphaFile(`one ${id}\n`);
    const oldest = savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(30) }));
    savedVersion(await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(20), content: new TextEncoder().encode('two\n') }));
    const outcome = await env.store.saveVersion(source, { kind: 'save', time: wholeSecond(10), content: new TextEncoder().encode('three\n') });
    savedVersion(outcome);
    assert.ok(outcome.saved);
    assert.equal(outcome.purged, 1);
    assert.ok(!existsSync(oldest.versionPath), 'the oldest version is still on disk');
    assert.equal(versionFilesOf(`hk-save-${id}`).length, 2);
  });

  it('purges only the saved file, not the fixture versions of other files', async () => {
    await setSetting('daysLimit', 1);
    const source = alphaFile(`purge ${id}\n`);
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    assert.ok(existsSync(join(env.alpha.root, PROJECT_HISTORY_FOLDER, 'src', 'main_20261120090000.ts')), 'a save purged another file');
  });
});
