// `historyKeeper.storage.maxSizeMB` and `historyKeeper.storage.trimOrder` sit under `storage.` next to the mode and the
// folder, but they don't say where history is written: changing them asks no storage switch question, and the store
// doesn't take them for a change of its storage target.
import * as assert from 'node:assert/strict';
import { userSetting } from '../commands/helpers';
import { Cleanup, hooksFixture, type HooksFixture } from './helpers';
import { recordAsk, settle } from './scenario';

/** Longer than the storage switch's quiet time of 1 s after a settings change. */
const PAST_SWITCH_DEBOUNCE_MS = 1500;

describe('storage limit settings and the storage switch', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(() => {
    assert.equal(fixture.store.storageSettingsChanged(), false, 'setup: the store does not write where the settings say');
  });

  afterEach(async () => {
    try {
      await settle(fixture.hooks, PAST_SWITCH_DEBOUNCE_MS);
    } finally {
      await cleanup.run();
    }
  });

  const CHANGES: readonly { readonly key: string; readonly value: unknown }[] = [
    { key: 'storage.maxSizeMB', value: 50 },
    { key: 'storage.trimOrder', value: 'oldestFiles' },
  ];

  for (const { key, value } of CHANGES) {
    it(`asks no storage switch question when historyKeeper.${key} changes`, async () => {
      const asks = recordAsk(cleanup, fixture.hooks, undefined);

      await userSetting(cleanup, key, value);
      await settle(fixture.hooks, PAST_SWITCH_DEBOUNCE_MS);

      assert.deepEqual(asks.map((ask) => ask.message), []);
    });

    it(`doesn't report a storage settings change to the store's target when historyKeeper.${key} changes`, async () => {
      // A question that comes anyway must not wait for a user.
      recordAsk(cleanup, fixture.hooks, undefined);

      await userSetting(cleanup, key, value);

      assert.equal(fixture.store.storageSettingsChanged(), false);
    });
  }
});
