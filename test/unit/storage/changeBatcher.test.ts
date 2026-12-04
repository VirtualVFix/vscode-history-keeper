// The watcher debounce: one change after a quiet delay, paths once in first-seen order, `{}` wins, flush and dispose.
import * as assert from 'node:assert/strict';
import type { HistoryChange } from '../../../src/contracts';
import { ChangeBatcher } from '../../../src/core/storage/changeBatcher';
import { plain } from './helpers';

/** Real waits stay short, with margins wide enough for a busy machine. */
const DELAY = 60;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A batcher and the changes it fired. */
function recorder(delayMs = DELAY): { batcher: ChangeBatcher; fired: HistoryChange[] } {
  const fired: HistoryChange[] = [];
  const batcher = new ChangeBatcher(delayMs, (change) => fired.push(change));
  return { batcher, fired };
}

describe('storage changeBatcher', () => {
  it('fires nothing before the delay has passed', () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    assert.deepEqual(fired, []);
    batcher.dispose();
  });

  it('fires once after the quiet delay', async () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    await wait(DELAY * 3);
    assert.deepEqual(plain(fired), [{ sourcePaths: ['/w/a.ts'] }]);
    batcher.dispose();
  });

  it('restarts the wait on every add', async () => {
    const { batcher, fired } = recorder(200);
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    await wait(100);
    batcher.add({ sourcePaths: ['/w/b.ts'] });
    await wait(150);
    // 250 ms after the first add, past its delay, but only 150 ms after the second.
    assert.equal(fired.length, 0);
    await wait(250);
    assert.deepEqual(plain(fired), [{ sourcePaths: ['/w/a.ts', '/w/b.ts'] }]);
    batcher.dispose();
  });

  it('lists every source path once, in the order first seen', () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts', '/w/b.ts'] });
    batcher.add({ sourcePaths: ['/w/b.ts', '/w/c.ts'] });
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    batcher.flush();
    assert.deepEqual(plain(fired), [{ sourcePaths: ['/w/a.ts', '/w/b.ts', '/w/c.ts'] }]);
    batcher.dispose();
  });

  it('fires a change without sourcePaths when any change had none', () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    batcher.add({});
    batcher.add({ sourcePaths: ['/w/b.ts'] });
    batcher.flush();
    assert.equal(fired.length, 1);
    assert.equal(fired[0]?.sourcePaths, undefined);
    batcher.dispose();
  });

  it('flush fires what was collected at once', () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    batcher.flush();
    assert.deepEqual(plain(fired), [{ sourcePaths: ['/w/a.ts'] }]);
    batcher.dispose();
  });

  it('flush fires nothing when nothing was collected', () => {
    const { batcher, fired } = recorder();
    batcher.flush();
    assert.deepEqual(fired, []);
    batcher.dispose();
  });

  it('does not fire again when the delay passes after a flush', async () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    batcher.flush();
    await wait(DELAY * 3);
    assert.equal(fired.length, 1);
    batcher.dispose();
  });

  it('starts a fresh batch after firing', () => {
    const { batcher, fired } = recorder();
    batcher.add({});
    batcher.flush();
    batcher.add({ sourcePaths: ['/w/b.ts'] });
    batcher.flush();
    assert.equal(fired.length, 2);
    assert.deepEqual(plain(fired[1]), { sourcePaths: ['/w/b.ts'] });
    batcher.dispose();
  });

  it('dispose drops what was collected without firing', async () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    batcher.dispose();
    await wait(DELAY * 3);
    assert.deepEqual(fired, []);
  });

  it('flush after dispose fires nothing', () => {
    const { batcher, fired } = recorder();
    batcher.add({ sourcePaths: ['/w/a.ts'] });
    batcher.dispose();
    batcher.flush();
    assert.deepEqual(fired, []);
  });
});
