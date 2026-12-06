// Limits of disk capture (`captureExternalChanges: all`): a file over `maxFileSizeMB` is never read, a changed size is
// told apart without reading the newest version (HK-10), and a rolling burst keeps none of its files, not even the
// ones that were quiet for a second before the burst showed or whose events came late, while two changes a few seconds
// apart each keep a version (HK-17).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import type { HistoryStore } from '../../../src/contracts';
import { BURST_LOG_LINE } from '../../../src/hooks/diskCapture';
import type { Version } from '../../../src/model';
import { Cleanup, closeAllEditors, hooksFixture, sleep, versionsOf, versionText, waitFor, type HooksFixture } from './helpers';
import { hooksFile, settle } from './scenario';

/** One call the hooks made to the store, by method and source path. */
interface StoreCall {
  readonly method: 'listVersions' | 'readVersion' | 'saveVersion';
  readonly sourcePath: string;
}

describe('disk capture limits', () => {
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

  /**
   * Records the store calls that `listVersions`, `readVersion` and `saveVersion` get, then lets them through. The test's
   * own reads go through `real`, so they stay out of the record.
   */
  function recordStoreCalls(store: HistoryStore): { calls: StoreCall[]; real: Pick<HistoryStore, 'listVersions' | 'readVersion'> } {
    const calls: StoreCall[] = [];
    const listVersions = store.listVersions.bind(store);
    const readVersion = store.readVersion.bind(store);
    const saveVersion = store.saveVersion.bind(store);
    cleanup.store(store, 'listVersions', (sourcePath) => {
      calls.push({ method: 'listVersions', sourcePath });
      return listVersions(sourcePath);
    });
    cleanup.store(store, 'readVersion', (version) => {
      calls.push({ method: 'readVersion', sourcePath: version.sourcePath });
      return readVersion(version);
    });
    cleanup.store(store, 'saveVersion', (sourcePath, request) => {
      calls.push({ method: 'saveVersion', sourcePath });
      return saveVersion(sourcePath, request);
    });
    return { calls, real: { listVersions, readVersion } };
  }

  /** The `disk` versions of `path`, read through `real` so a recorder doesn't see them. */
  async function diskVersions(real: Pick<HistoryStore, 'listVersions'>, path: string): Promise<readonly Version[]> {
    return (await real.listVersions(path)).filter((version) => version.kind === 'disk');
  }

  /** Writes `path` with Node and gives it one `save` version of `text`, while disk capture is off. */
  async function fileWithHistory(store: HistoryStore, path: string, text: string): Promise<void> {
    cleanup.writeFile(store, path, text);
    const outcome = await store.saveVersion(path, { kind: 'save' });
    assert.ok(outcome.saved, `setup: no save version of ${path}`);
  }

  describe('size limit (HK-10)', () => {
    it('HK-10: never looks up the history of a file over the size limit written on disk, and keeps no version', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'all');
      // About 1 KB.
      await cleanup.setting('maxFileSizeMB', 0.001);
      const file = hooksFile('alpha', 'over-limit-disk', '.txt');
      const { calls, real } = recordStoreCalls(store);

      cleanup.writeFile(store, file, 'x'.repeat(4096));
      await settle(hooks, 4000);

      const forFile = calls.filter((call) => call.sourcePath === file).map((call) => call.method);
      assert.deepEqual(forFile, [], 'disk capture went past the size check of the over-limit file');
      assert.equal((await real.listVersions(file)).length, 0, 'the over-limit file got a version');
    });

    it('HK-10: keeps a disk version of a changed size without reading the newest version first', async () => {
      const { store } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      const file = hooksFile('alpha', 'size-changed-disk', '.txt');
      await fileWithHistory(store, file, 'short\n');
      await settle(fixture.hooks, 1500);
      await cleanup.setting('captureExternalChanges', 'all');
      const { calls, real } = recordStoreCalls(store);

      fs.writeFileSync(file, 'a good deal longer than before\n');
      await waitFor(async () => (await diskVersions(real, file)).length > 0, 'a disk version of the changed file');

      const forFile = calls.filter((call) => call.sourcePath === file).map((call) => call.method);
      const saveAt = forFile.indexOf('saveVersion');
      assert.ok(saveAt >= 0, `no saveVersion call recorded: ${forFile.join(', ')}`);
      assert.ok(
        !forFile.slice(0, saveAt).includes('readVersion'),
        `the newest version was read although its size differs: ${forFile.join(', ')}`,
      );
    });

    it('HK-10: keeps a disk version of a same-size change with different bytes', async () => {
      const { store } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      const file = hooksFile('alpha', 'same-size-disk', '.txt');
      await fileWithHistory(store, file, 'abcdef\n');
      await settle(fixture.hooks, 1500);
      await cleanup.setting('captureExternalChanges', 'all');

      fs.writeFileSync(file, 'ghijkl\n');

      await waitFor(async () => {
        for (const version of await versionsOf(store, file)) {
          if (version.kind === 'disk' && (await versionText(store, version)) === 'ghijkl\n') {
            return true;
          }
        }
        return false;
      }, 'a disk version of the same-size change');
    });

    it('HK-10: keeps a disk version of a file over 5 MB with maxFileSizeMB 0', async () => {
      const { store } = fixture;
      await cleanup.setting('captureExternalChanges', 'all');
      await cleanup.setting('maxFileSizeMB', 0);
      const file = hooksFile('alpha', 'unlimited-disk', '.txt');
      const size = 6 * 1024 * 1024;

      cleanup.writeFile(store, file, 'y'.repeat(size));

      await waitFor(async () => (await versionsOf(store, file)).some((version) => version.kind === 'disk'), 'a disk version of the large file');
      const disk = (await versionsOf(store, file)).find((version) => version.kind === 'disk');
      assert.ok(disk);
      assert.equal((await store.readVersion(disk)).byteLength, size);
    });
  });

  describe('rolling burst (HK-17)', () => {
    it('HK-17: keeps no version of a burst of 21 files spread over 2 s, keeps their earlier versions and logs it once', async () => {
      const { store, hooks } = fixture;
      // Runs last: lets the burst end (3 s without events) so the next test starts outside it.
      cleanup.defer(() => settle(hooks, 3500));
      await cleanup.setting('captureExternalChanges', 'off');
      const folder = `rolling-burst-${Date.now().toString(36)}`;
      const files = Array.from({ length: 21 }, (_, index) => hooksFile('alpha', `rolling-${index}`, '.txt', folder));
      for (const file of files) {
        await fileWithHistory(store, file, `before the burst ${file}\n`);
      }
      // The setup's own events must be over before capture starts.
      await settle(hooks, 1500);
      // One version per file: a version kept from the burst would push the earlier one out.
      await cleanup.setting('maxVersionsPerFile', 1);
      await cleanup.setting('captureExternalChanges', 'all');
      const loggedBefore = hooks.logged.length;

      // One file every 100 ms: the first ones are quiet for a second long before the 21st shows the burst.
      for (const file of files) {
        fs.writeFileSync(file, `changed in the burst ${file}\n`);
        await sleep(100);
      }
      await settle(hooks, 4500);

      for (const file of files) {
        const versions = await versionsOf(store, file);
        assert.deepEqual(
          versions.map((version) => version.kind),
          ['save'],
          `${file} should keep only its earlier save version${captureTrace(hooks.logged, loggedBefore)}`,
        );
        const [save] = versions;
        assert.ok(save);
        assert.equal(
          await versionText(store, save),
          `before the burst ${file}\n`,
          `${file} should keep its earlier save's text${captureTrace(hooks.logged, loggedBefore)}`,
        );
      }
      const burstLines = hooks.logged.slice(loggedBefore).filter((line) => line === BURST_LOG_LINE);
      assert.equal(burstLines.length, 1, `expected one burst log line, got: ${JSON.stringify(hooks.logged.slice(loggedBefore))}`);
    }).timeout(40_000);

    it('HK-17: keeps one disk version of an isolated change on disk', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      const file = hooksFile('alpha', 'isolated-disk', '.txt');
      await fileWithHistory(store, file, 'before the change\n');
      await settle(hooks, 1500);
      await cleanup.setting('captureExternalChanges', 'all');

      fs.writeFileSync(file, 'changed on its own\n');
      await waitFor(async () => (await versionsOf(store, file)).some((version) => version.kind === 'disk'), 'a disk version of the change');
      await settle(hooks, 4000);

      const disk = (await versionsOf(store, file)).filter((version) => version.kind === 'disk');
      assert.equal(disk.length, 1, `expected one disk version, got ${disk.length}`);
      const [only] = disk;
      assert.ok(only);
      assert.equal(await versionText(store, only), 'changed on its own\n');
    }).timeout(30_000);

    it('HK-17: keeps a disk version of each of two changes made 2 s apart, with the bytes of each', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      // Two disk versions a few seconds apart must not fold into one.
      await cleanup.setting('mergeWindow', 0);
      const file = hooksFile('alpha', 'spaced-disk', '.txt');
      await fileWithHistory(store, file, 'before the changes\n');
      await settle(hooks, 1500);
      await cleanup.setting('captureExternalChanges', 'all');

      // The first change is quiet for a second, then the second one comes before the burst window since the first closed.
      fs.writeFileSync(file, 'first change\n');
      await sleep(2000);
      fs.writeFileSync(file, 'second change, two seconds later\n');
      await settle(hooks, 4500);

      const disk = (await versionsOf(store, file)).filter((version) => version.kind === 'disk');
      const texts = await Promise.all(disk.map((version) => versionText(store, version)));
      assert.deepEqual(texts, ['second change, two seconds later\n', 'first change\n']);
    }).timeout(30_000);

    // Late, bunched delivery, as on a loaded host: the events of 11 files come about 2 s after the files changed, all at
    // once. The test writes those files late and sets their change times back, so the disk says when they changed.
    // Batch 1: 10 files changed at t0, t0 + 0.2 s, ..., t0 + 1.8 s. Batch 2: 11 files written at about t0 + 3.9 s with
    // change times t0 + 1.0 s to t0 + 2.0 s. By change time all 21 lie within 2 s, a burst. By arrival only batch 1's
    // files from t0 + 0.9 s on (5 of them) share a 3 s window with batch 2, 16 files: no burst. Today the burst count goes
    // by arrival, so every file gets a disk version and, with one version per file, loses its earlier save.
    it('HK-17: keeps no version of 21 files changed within 2 s whose last 11 events come 2 s late and bunched, and logs it once', async () => {
      const { store, hooks } = fixture;
      // Runs last: lets the burst end (3 s without events) so the next test starts outside it.
      cleanup.defer(() => settle(hooks, 3500));
      await cleanup.setting('captureExternalChanges', 'off');
      const folder = `late-burst-${Date.now().toString(36)}`;
      const files = Array.from({ length: 21 }, (_, index) => hooksFile('alpha', `late-${index}`, '.txt', folder));
      for (const file of files) {
        await fileWithHistory(store, file, `before the burst ${file}\n`);
      }
      // The setup's own events must be over before capture starts.
      await settle(hooks, 1500);
      // One version per file: a version kept from the burst would push the earlier one out.
      await cleanup.setting('maxVersionsPerFile', 1);
      await cleanup.setting('captureExternalChanges', 'all');
      const loggedBefore = hooks.logged.length;
      const onTime = files.slice(0, 10);
      const late = files.slice(10);

      const t0 = Date.now();
      for (const [index, file] of onTime.entries()) {
        await sleepUntil(t0 + index * 200);
        fs.writeFileSync(file, `changed in the burst ${file}\n`);
      }
      await sleepUntil(t0 + 3900);
      for (const [index, file] of late.entries()) {
        fs.writeFileSync(file, `changed in the burst ${file}\n`);
        const changedAt = new Date(t0 + 1000 + index * 100);
        fs.utimesSync(file, changedAt, changedAt);
      }
      // Much later and batch 1's captures would be over by any rule before batch 2 comes.
      const lateBy = Date.now() - t0;
      assert.ok(lateBy < 4500, `setup: the late files were written ${lateBy} ms after the first change, expected about 3900`);
      await settle(hooks, 5000);

      for (const file of files) {
        const versions = await versionsOf(store, file);
        assert.deepEqual(
          versions.map((version) => version.kind),
          ['save'],
          `${file} should keep only its earlier save version${captureTrace(hooks.logged, loggedBefore)}`,
        );
        const [save] = versions;
        assert.ok(save);
        assert.equal(
          await versionText(store, save),
          `before the burst ${file}\n`,
          `${file} should keep its earlier save's text${captureTrace(hooks.logged, loggedBefore)}`,
        );
      }
      const burstLines = hooks.logged.slice(loggedBefore).filter((line) => line === BURST_LOG_LINE);
      assert.equal(burstLines.length, 1, `expected one burst log line, got: ${JSON.stringify(hooks.logged.slice(loggedBefore))}`);
    }).timeout(60_000);

    it('HK-17: keeps one disk version of an isolated change whose change time is 2 s before its event', async () => {
      const { store, hooks } = fixture;
      await cleanup.setting('captureExternalChanges', 'off');
      const file = hooksFile('alpha', 'isolated-late-disk', '.txt');
      await fileWithHistory(store, file, 'before the change\n');
      await settle(hooks, 1500);
      await cleanup.setting('captureExternalChanges', 'all');

      fs.writeFileSync(file, 'changed on its own, seen late\n');
      const changedAt = new Date(Date.now() - 2000);
      fs.utimesSync(file, changedAt, changedAt);
      await waitFor(async () => (await versionsOf(store, file)).some((version) => version.kind === 'disk'), 'a disk version of the change');
      await settle(hooks, 4000);

      const disk = (await versionsOf(store, file)).filter((version) => version.kind === 'disk');
      assert.equal(disk.length, 1, `expected one disk version, got ${disk.length}`);
      const [only] = disk;
      assert.ok(only);
      assert.equal(await versionText(store, only), 'changed on its own, seen late\n');
    }).timeout(30_000);
  });
});

/**
 * How the lines of disk capture start: each event with its change and arrival times, the event that started a burst,
 * each capture's outcome with the time it was held until, and the errors. A failing burst test shows them.
 */
const CAPTURE_LOG_PREFIXES: readonly string[] = [
  'Change on disk ',
  'Burst started by ',
  'Capture of ',
  "Couldn't look at a change on disk",
  "Couldn't keep a version of the change on disk",
];

/** The disk capture lines logged from index `from` on, one per line after a heading, for an assertion message. */
function captureTrace(logged: readonly string[], from: number): string {
  const lines = logged
    .slice(from)
    .filter((line) => line === BURST_LOG_LINE || CAPTURE_LOG_PREFIXES.some((prefix) => line.startsWith(prefix)));
  return `\ndisk capture log (${lines.length} lines):\n${lines.join('\n')}`;
}

/** Waits until the clock reads `time` (ms), or not at all when it's past. Keeps a timed sequence from drifting. */
function sleepUntil(time: number): Promise<void> {
  return sleep(Math.max(0, time - Date.now()));
}
