// Changes on disk (`captureExternalChanges`): files changed by another program get a `disk` version, depending on the
// mode, and a burst of many files at once is skipped with one log line, counting files without history too.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { Uri, window, workspace } from 'vscode';
import type { HistoryStore } from '../../../src/contracts';
import { Cleanup, closeAllEditors, hooksFixture, sleep, versionsOf, versionText, waitFor, type HooksFixture } from './helpers';
import { hooksFile, settle } from './scenario';

describe('changes on disk', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
  });

  /** True once `path` has a `disk` version holding `text`. */
  async function hasDiskVersion(store: HistoryStore, path: string, text: string): Promise<boolean> {
    for (const version of await versionsOf(store, path)) {
      if (version.kind === 'disk' && (await versionText(store, version)) === text) {
        return true;
      }
    }
    return false;
  }

  /** Writes a file with Node and gives it one `save` version of that content. */
  async function fileWithHistory(store: HistoryStore, prefix: string): Promise<string> {
    const file = hooksFile('alpha', prefix, '.txt');
    cleanup.writeFile(store, file, 'kept by a save\n');
    const outcome = await store.saveVersion(file, { kind: 'save' });
    assert.ok(outcome.saved, 'setup: the save version was not kept');
    return file;
  }

  it('keeps a disk version when a file with history changes on disk in tracked mode', async () => {
    const { store } = fixture;
    await cleanup.setting('captureExternalChanges', 'tracked');
    const file = await fileWithHistory(store, 'tracked-history');

    fs.writeFileSync(file, 'changed by another program\n');

    await waitFor(() => hasDiskVersion(store, file, 'changed by another program\n'), 'a disk version with the new content');
  });

  it('keeps nothing when a file without history and without an editor changes on disk in tracked mode', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'tracked');
    const file = hooksFile('alpha', 'tracked-untracked', '.txt');
    cleanup.writeFile(store, file, 'first\n');
    await sleep(300);

    fs.writeFileSync(file, 'changed by another program\n');
    await settle(hooks);

    assert.equal((await versionsOf(store, file)).length, 0);
  });

  it('keeps a disk version when a file without history that is open in an editor changes on disk in tracked mode', async () => {
    const { store } = fixture;
    await cleanup.setting('captureExternalChanges', 'tracked');
    const file = hooksFile('alpha', 'tracked-open', '.txt');
    cleanup.writeFile(store, file, 'first\n');
    await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)));

    fs.writeFileSync(file, 'changed while open\n');

    await waitFor(() => hasDiskVersion(store, file, 'changed while open\n'), 'a disk version with the new content');
  });

  it('keeps nothing when a file with history changes on disk with capture off', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'off');
    const file = await fileWithHistory(store, 'capture-off');

    fs.writeFileSync(file, 'changed by another program\n');
    await settle(hooks);

    const kinds = (await versionsOf(store, file)).map((version) => version.kind);
    assert.deepEqual(kinds, ['save']);
  });

  it('keeps a disk version of a new file created on disk in all mode', async () => {
    const { store } = fixture;
    await cleanup.setting('captureExternalChanges', 'all');
    const file = hooksFile('alpha', 'all-new', '.txt');

    cleanup.writeFile(store, file, 'created by another program\n');

    await waitFor(() => hasDiskVersion(store, file, 'created by another program\n'), 'a disk version of the new file');
  });

  it('skips a burst of 25 files changed at once and logs it once', async () => {
    const { store, hooks } = fixture;
    // Runs last: lets the burst end (3 s without events) so the next test starts outside it.
    cleanup.defer(() => settle(hooks, 3500));
    await cleanup.setting('captureExternalChanges', 'all');
    const loggedBefore = hooks.logged.length;
    const folder = `burst-${Date.now().toString(36)}`;
    const files = Array.from({ length: 25 }, (_, index) => hooksFile('alpha', `burst-${index}`, '.txt', folder));

    for (const file of files) {
      cleanup.writeFile(store, file, `burst file ${file}\n`);
    }
    await settle(hooks, 4000);

    for (const file of files) {
      assert.equal((await versionsOf(store, file)).length, 0, `${file} got a version during the burst`);
    }
    const burstLines = hooks.logged.slice(loggedBefore).filter((line) => /more than 20 files/.test(line));
    assert.equal(burstLines.length, 1, `expected one burst log line, got: ${JSON.stringify(hooks.logged.slice(loggedBefore))}`);
  });

  describe('a burst in tracked mode where only some files have history', () => {
    /** 25 files in a fresh folder, 5 of them with one `save` version, made while capture is off. Then tracked mode is on. */
    async function burstSetup(): Promise<{ files: string[]; tracked: string[]; loggedBefore: number }> {
      const { store, hooks } = fixture;
      // Runs last: lets the burst end (3 s without events) so the next test starts outside it.
      cleanup.defer(() => settle(hooks, 3500));
      await cleanup.setting('captureExternalChanges', 'off');
      const folder = `burst-tracked-${Date.now().toString(36)}`;
      const files = Array.from({ length: 25 }, (_, index) => hooksFile('alpha', `burst-tracked-${index}`, '.txt', folder));
      for (const file of files) {
        cleanup.writeFile(store, file, `before the burst ${file}\n`);
      }
      // Spread over the burst, so files with history come before and after the change that starts it.
      const tracked = files.filter((_, index) => index % 6 === 0);
      for (const file of tracked) {
        assert.ok((await store.saveVersion(file, { kind: 'save' })).saved, `setup: no version of ${file}`);
      }
      // The setup's own events must be over before tracked mode starts.
      await settle(hooks, 1500);
      await cleanup.setting('captureExternalChanges', 'tracked');
      return { files, tracked, loggedBefore: hooks.logged.length };
    }

    it('keeps no disk version of any file, the ones with history included', async () => {
      const { store, hooks } = fixture;
      const { files, tracked } = await burstSetup();

      for (const file of files) {
        fs.writeFileSync(file, `changed in the burst ${file}\n`);
      }
      await settle(hooks, 4000);

      for (const file of files) {
        const kinds = (await versionsOf(store, file)).map((version) => version.kind);
        assert.deepEqual(kinds, tracked.includes(file) ? ['save'] : [], `${file} got a version during the burst`);
      }
    });

    it('logs the burst once', async () => {
      const { hooks } = fixture;
      const { files, loggedBefore } = await burstSetup();

      for (const file of files) {
        fs.writeFileSync(file, `changed in the burst ${file}\n`);
      }
      await settle(hooks, 4000);

      const burstLines = hooks.logged.slice(loggedBefore).filter((line) => /more than 20 files/.test(line));
      assert.equal(burstLines.length, 1, `expected one burst log line, got: ${JSON.stringify(hooks.logged.slice(loggedBefore))}`);
    });
  });
});
