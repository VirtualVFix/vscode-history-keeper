// settleWithin waits for persistence work at shutdown up to a budget, and SHUTDOWN_BUDGET_MS stays inside the time the
// host gives `deactivate`.
import * as assert from 'node:assert/strict';
import { settleWithin, SHUTDOWN_BUDGET_MS } from '../../../src/core/rules/shutdown';

/** A promise that resolves after `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The timers the process has pending now, from Node's active resources. */
function pendingTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

describe('settleWithin', () => {
  it('gives settled when the work finishes before the budget', async () => {
    assert.equal(await settleWithin(() => delay(5), 1000), 'settled');
  });

  it('gives timedOut when the work is still running at the end of the budget', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      assert.equal(await settleWithin(() => held, 50), 'timedOut');
    } finally {
      release();
    }
  });

  it('returns at about the end of the budget when the work never finishes', async () => {
    const start = Date.now();
    await settleWithin(() => new Promise<void>(() => undefined), 50);
    const took = Date.now() - start;
    assert.ok(took >= 40, `returned after ${took} ms, before the budget`);
    assert.ok(took < 1000, `returned after ${took} ms, long after the budget`);
  });

  it('gives settled, without throwing, when the work rejects', async () => {
    assert.equal(await settleWithin(() => Promise.reject(new Error('disk full')), 1000), 'settled');
  });

  it('gives settled, without throwing, when the work rejects later, inside the budget', async () => {
    const work = async (): Promise<void> => {
      await delay(5);
      throw new Error('disk full');
    };
    assert.equal(await settleWithin(work, 1000), 'settled');
  });

  it('gives settled, without throwing, when the work throws before returning a promise', async () => {
    const work = (): Promise<void> => {
      throw new Error('no store');
    };
    assert.equal(await settleWithin(work, 1000), 'settled');
  });

  it('calls the work once', async () => {
    let calls = 0;
    await settleWithin(async () => {
      calls++;
      await delay(1);
    }, 1000);
    assert.equal(calls, 1);
  });

  it('returns at once, not at the end of the budget, when the work is already done', async () => {
    const start = Date.now();
    assert.equal(await settleWithin(() => Promise.resolve(), 10_000), 'settled');
    assert.ok(Date.now() - start < 1000, 'waited for the budget');
  });

  it('leaves no timer running after the work settles', async () => {
    // Mocha starts its own test timeout once the synchronous part returns: count after that.
    await Promise.resolve();
    const before = pendingTimers();
    await settleWithin(() => Promise.resolve(), 60_000);
    assert.equal(pendingTimers(), before, 'a budget timer is still pending');
  });

  it('leaves no timer running after the work rejects', async () => {
    await Promise.resolve();
    const before = pendingTimers();
    await settleWithin(() => Promise.reject(new Error('disk full')), 60_000);
    assert.equal(pendingTimers(), before, 'a budget timer is still pending');
  });
});

describe('SHUTDOWN_BUDGET_MS', () => {
  it('is 4000 ms, below the about 5 seconds VS Code gives deactivate', () => {
    assert.equal(SHUTDOWN_BUDGET_MS, 4000);
    assert.ok(SHUTDOWN_BUDGET_MS < 5000);
  });
});
