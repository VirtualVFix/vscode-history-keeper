// HK-79 (b): in Restricted Mode the four limits come from the user only; once the user trusts the folder, VS Code hands
// the extension the effective values, workspace ones included. HistoryCore reads its settings on every call, so the
// switch reaches it as a new settings object. What it decided under the restricted values must not outlive the switch:
// a user limit with no workspace value carries on, a workspace value applies from the switch on and not before, and a
// size verdict stamped under the restricted values is taken again under the new ones.
import * as assert from 'node:assert/strict';
import type { StoreSettings } from '../../src/core/storage/historyCore';
import { SIZE_REFRESH_MS } from '../../src/core/storage/rootSizes';
import { ALPHA, NOW, harness, savedVersion, stamp, utf8, type Harness } from './storage/helpers';

/** `storage.maxSizeMB` counts megabytes of 1024 x 1024 bytes. */
const MB = 1024 * 1024;

const SRC = '/w/alpha/src/main.ts';
const ROOT = '/w/alpha/.history';

/** The plain version of main.ts at a timestamp. */
function mainAt(timestamp: string): string {
  return `${ROOT}/src/main_${timestamp}.ts`;
}

/** The plain version of util.ts at a timestamp. */
function utilAt(timestamp: string): string {
  return `${ROOT}/lib/util_${timestamp}.ts`;
}

// Seeded versions, days before NOW (2026-12-04 12:00).
const M1 = stamp(2026, 12, 1, 10);
const M2 = stamp(2026, 12, 2, 10);
const M3 = stamp(2026, 12, 3, 10);
const U1 = stamp(2026, 12, 1, 9);
const U2 = stamp(2026, 12, 3, 11);

/** Two minutes after NOW: past the grace of a recent save, well inside SIZE_REFRESH_MS. */
const LATER = NOW + 2 * 60 * 1000;
const LATER_STAMP = stamp(2026, 12, 4, 12, 2, 0);

/** The limit settings of one layer, user or workspace. */
type LimitLayer = Partial<Pick<StoreSettings, 'daysLimit' | 'maxVersionsPerFile' | 'storageMaxSizeMB' | 'storageTrimOrder'>>;

/** Where the settings come from: the user's values, the workspace's, and whether the folder is trusted yet. */
interface TrustSource {
  readonly user: LimitLayer;
  readonly workspace: LimitLayer;
  trusted: boolean;
}

/**
 * A harness whose settings come from `source` as VS Code gives them: in Restricted Mode the user's values only, once
 * trusted the workspace's on top. No age or count limit unless a layer sets one.
 */
function trustHarness(source: TrustSource): Harness {
  const h = harness();
  const base: StoreSettings = { ...h.settings, daysLimit: 0, maxVersionsPerFile: 0 };
  Object.defineProperty(h, 'settings', {
    get: (): StoreSettings => ({ ...base, ...source.user, ...(source.trusted ? source.workspace : {}) }),
    configurable: true,
  });
  return h;
}

/** The `storage.maxSizeMB` that stands for `bytes` bytes. */
function mbFor(bytes: number): number {
  return bytes / MB;
}

/** Writes a plain version of `bytes` bytes, as another program would. */
function seed(h: Harness, versionPath: string, bytes = 1000): void {
  h.fs.writeOutside(versionPath, 's'.repeat(bytes));
}

/** main.ts at M1, M2, M3 and util.ts at U1, U2, 1000 bytes each: 5000 bytes. */
function seedFive(h: Harness): void {
  for (const timestamp of [M1, M2, M3]) {
    seed(h, mainAt(timestamp));
  }
  for (const timestamp of [U1, U2]) {
    seed(h, utilAt(timestamp));
  }
}

/** Saves 1000 bytes of main.ts at the harness clock and waits for the size check after it. */
async function saveMain(h: Harness, fill = 'w'): Promise<void> {
  savedVersion(await h.core.saveVersion(SRC, { kind: 'save', content: utf8(fill.repeat(1000)) }));
  await h.core.whenIdle();
}

describe('HK-79: the limits when Restricted Mode ends', () => {
  it('HK-79: keeps a user size limit that has no workspace value once the folder is trusted', async () => {
    const source: TrustSource = { user: { storageMaxSizeMB: mbFor(5000) }, workspace: { storageTrimOrder: 'oldestVersions' }, trusted: false };
    const h = trustHarness(source);
    seedFive(h);
    source.trusted = true;

    await saveMain(h);

    assert.deepEqual(
      h.trims.map((trim) => trim.limitBytes),
      [5000],
      'the save after trust did not trim under the user limit of 5000 bytes',
    );
    const { liveBytes } = await h.core.measureProject(ALPHA);
    assert.ok(liveBytes <= 5000, `${liveBytes} bytes left over the user limit of 5000`);
  });

  it('HK-79: applies no workspace size limit in Restricted Mode, only the user one', async () => {
    const source: TrustSource = { user: { storageMaxSizeMB: mbFor(6000) }, workspace: { storageMaxSizeMB: mbFor(3000) }, trusted: false };
    const h = trustHarness(source);
    seedFive(h);

    await saveMain(h);

    assert.deepEqual(h.trims, [], 'a save at 6000 bytes trimmed under the workspace limit of 3000 in Restricted Mode');
  });

  it('HK-79: applies the workspace size limit from the first save after the folder is trusted', async () => {
    const source: TrustSource = { user: { storageMaxSizeMB: mbFor(6000) }, workspace: { storageMaxSizeMB: mbFor(3000) }, trusted: false };
    const h = trustHarness(source);
    seedFive(h);
    await saveMain(h);
    assert.equal(h.trims.length, 0, 'setup: the first save trimmed in Restricted Mode');

    source.trusted = true;
    h.now = LATER;
    await saveMain(h, 'x');

    assert.deepEqual(
      h.trims.map((trim) => trim.limitBytes),
      [3000],
      'the save after trust did not trim under the workspace limit: a verdict taken under the user limit stuck',
    );
    const { liveBytes } = await h.core.measureProject(ALPHA);
    assert.ok(liveBytes <= 3000, `${liveBytes} bytes left over the workspace limit of 3000`);
  });

  describe('a stuck verdict taken under the user values', () => {
    /**
     * main.ts at M1 and util.ts at U1, 1000 bytes each, a user limit of 1000 bytes under newestVersions, and a save of
     * main.ts at NOW: the trim removes main.ts at M1 and is stuck with the version just written and util.ts's only one.
     */
    async function stuckUnderUser(workspace: LimitLayer): Promise<{ readonly h: Harness; readonly source: TrustSource }> {
      const source: TrustSource = { user: { storageMaxSizeMB: mbFor(1000), storageTrimOrder: 'newestVersions' }, workspace, trusted: false };
      const h = trustHarness(source);
      seed(h, mainAt(M1));
      seed(h, utilAt(U1));
      await saveMain(h);
      assert.deepEqual(
        h.trims.map((trim) => trim.stuck),
        [true],
        'setup: the save in Restricted Mode did not end stuck',
      );
      return { h, source };
    }

    it('HK-79 control: without trust, the next save inside SIZE_REFRESH_MS trims nothing more', async () => {
      assert.ok(LATER - NOW < SIZE_REFRESH_MS, 'setup: the second save is not inside SIZE_REFRESH_MS');
      const { h } = await stuckUnderUser({ storageTrimOrder: 'oldestVersions' });
      h.now = LATER;

      await saveMain(h, 'x');

      assert.equal(h.trims.length, 1, JSON.stringify(h.trims));
    });

    it('HK-79: trims under the workspace trimOrder on the next save once the folder is trusted, inside SIZE_REFRESH_MS', async () => {
      const { h, source } = await stuckUnderUser({ storageTrimOrder: 'oldestVersions' });
      source.trusted = true;
      h.now = LATER;

      await saveMain(h, 'x');

      assert.deepEqual(h.trims.slice(1), [{ project: ALPHA, removed: 2, bytes: 2000, limitBytes: 1000, stuck: false }]);
      assert.deepEqual(h.fs.filePaths(ROOT), [mainAt(LATER_STAMP)]);
    });

    it('HK-79: measures the project again on the next save once a workspace size limit takes over, inside SIZE_REFRESH_MS', async () => {
      const { h, source } = await stuckUnderUser({ storageMaxSizeMB: mbFor(500) });
      source.trusted = true;
      h.now = LATER;
      h.fs.clearCalls();

      await saveMain(h, 'x');

      assert.ok(
        h.fs.callsOf('readDirectory').some((call) => call.path === `${ROOT}/lib`),
        'the save after trust skipped the project on the stuck verdict taken under the user limit',
      );
    });
  });
});
