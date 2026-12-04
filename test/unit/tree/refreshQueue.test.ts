// The History view's refresh queue: one run at a time, requests that pile up merged into one run.
import * as assert from 'node:assert/strict';
import { RefreshQueue } from '../../../src/core/tree/refreshQueue';

/** Lets every pending promise callback and timer of this turn run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A few ticks, enough for a queue to start its next run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await tick();
  }
}

/** A promise the test opens by hand. */
class Gate {
  readonly opened: Promise<void>;
  private release: (() => void) | undefined;

  constructor() {
    this.opened = new Promise((resolve) => {
      this.release = resolve;
    });
  }

  open(): void {
    this.release?.();
  }
}

/** A queue over string lists with a recording run: a request waits for its gate (by its joined text), `boom` throws. */
class Harness {
  readonly started: string[][] = [];
  readonly finished: string[][] = [];
  readonly merges: [string[], string[]][] = [];
  readonly errors: unknown[] = [];
  /** Requests a run pushes when it ends, by the joined text of its request. */
  readonly followUps = new Map<string, string[]>();
  maxActive = 0;
  private active = 0;
  private readonly gates = new Map<string, Gate>();

  readonly queue = new RefreshQueue<string[]>(
    async (request) => {
      this.active++;
      this.maxActive = Math.max(this.maxActive, this.active);
      this.started.push(request);
      try {
        const gate = this.gates.get(request.join(','));
        await (gate === undefined ? tick() : gate.opened);
        if (request.includes('boom')) {
          throw new Error('boom');
        }
      } finally {
        this.active--;
        this.finished.push(request);
        const followUp = this.followUps.get(request.join(','));
        if (followUp !== undefined) {
          void this.queue.push(followUp);
        }
      }
    },
    (a, b) => {
      this.merges.push([a, b]);
      return [...a, ...b];
    },
    (error) => {
      this.errors.push(error);
    },
  );

  /** A gate the run of the request `key` (its items joined by commas) waits for. */
  gate(key: string): Gate {
    const gate = new Gate();
    this.gates.set(key, gate);
    return gate;
  }
}

/** Whether `promise` has settled by now, after letting pending callbacks run. */
async function isDone(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await settle();
  return done;
}

describe('RefreshQueue', () => {
  it('runs a request', async () => {
    const harness = new Harness();
    await harness.queue.push(['a']);
    assert.deepEqual(harness.finished, [['a']]);
  });

  it('never runs two refreshes at the same time', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const gateB = harness.gate('b');
    const pushes = [harness.queue.push(['a'])];
    await settle();
    pushes.push(harness.queue.push(['b']));
    gateA.open();
    await settle();
    pushes.push(harness.queue.push(['c']));
    gateB.open();
    await Promise.all(pushes);
    assert.equal(harness.maxActive, 1);
    assert.deepEqual(harness.started, [['a'], ['b'], ['c']]);
  });

  it('starts a waiting request only after the running one finished', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const first = harness.queue.push(['a']);
    await settle();
    const second = harness.queue.push(['b']);
    await settle();
    assert.deepEqual(harness.started, [['a']]);
    gateA.open();
    await Promise.all([first, second]);
    assert.deepEqual(harness.started, [['a'], ['b']]);
  });

  it('merges the requests that pile up behind a running one into one run', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const pushes = [harness.queue.push(['a'])];
    await settle();
    pushes.push(harness.queue.push(['b']), harness.queue.push(['c']), harness.queue.push(['d']));
    gateA.open();
    await Promise.all(pushes);
    assert.deepEqual(harness.started, [['a'], ['b', 'c', 'd']]);
  });

  it('runs a single waiting request as it is, without merging', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const pushes = [harness.queue.push(['a'])];
    await settle();
    pushes.push(harness.queue.push(['b']));
    gateA.open();
    await Promise.all(pushes);
    assert.deepEqual(harness.merges, []);
    assert.deepEqual(harness.started, [['a'], ['b']]);
  });

  it('resolves a push only after the run that covers it finished', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const push = harness.queue.push(['a']);
    assert.equal(await isDone(push), false);
    gateA.open();
    await push;
    assert.deepEqual(harness.finished, [['a']]);
  });

  it('resolves merged pushes only after the merged run finished', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const gateMerged = harness.gate('b,c');
    const first = harness.queue.push(['a']);
    await settle();
    const second = harness.queue.push(['b']);
    const third = harness.queue.push(['c']);
    gateA.open();
    await first;
    assert.equal(await isDone(second), false);
    assert.equal(await isDone(third), false);
    gateMerged.open();
    await Promise.all([second, third]);
    assert.deepEqual(harness.finished, [['a'], ['b', 'c']]);
  });

  it('hands what a run threw to onError', async () => {
    const harness = new Harness();
    await harness.queue.push(['boom']);
    assert.equal(harness.errors.length, 1);
    const error = harness.errors[0];
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'boom');
  });

  it('resolves the push of a run that threw', async () => {
    const harness = new Harness();
    await assert.doesNotReject(harness.queue.push(['boom']));
  });

  it('goes on with the next request after a run threw', async () => {
    const harness = new Harness();
    const gateBoom = harness.gate('boom');
    const pushes = [harness.queue.push(['boom'])];
    await settle();
    pushes.push(harness.queue.push(['next']));
    gateBoom.open();
    await Promise.all(pushes);
    assert.deepEqual(harness.finished, [['boom'], ['next']]);
    await harness.queue.push(['later']);
    assert.deepEqual(harness.finished, [['boom'], ['next'], ['later']]);
  });

  it('is settled at once when idle', async () => {
    const harness = new Harness();
    await harness.queue.settled();
    assert.deepEqual(harness.started, []);
  });

  it('settles after the running and the waiting requests', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    void harness.queue.push(['a']);
    await settle();
    void harness.queue.push(['b']);
    const settled = harness.queue.settled();
    assert.equal(await isDone(settled), false);
    gateA.open();
    await settled;
    assert.deepEqual(harness.finished, [['a'], ['b']]);
  });

  it('settles only after requests pushed while it waits', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const gateB = harness.gate('b');
    void harness.queue.push(['a']);
    await settle();
    const settled = harness.queue.settled();
    void harness.queue.push(['b']);
    gateA.open();
    await settle();
    assert.equal(await isDone(settled), false);
    void harness.queue.push(['c']);
    gateB.open();
    await settled;
    assert.deepEqual(harness.finished, [['a'], ['b'], ['c']]);
  });

  it('settles only after requests a run pushed when it ended', async () => {
    const harness = new Harness();
    harness.followUps.set('a', ['chained']);
    void harness.queue.push(['a']);
    await harness.queue.settled();
    assert.deepEqual(harness.finished, [['a'], ['chained']]);
  });

  it('resolves waiting pushes on dispose without running them', async () => {
    const harness = new Harness();
    const gateA = harness.gate('a');
    const running = harness.queue.push(['a']);
    await settle();
    const waiting = harness.queue.push(['b']);
    harness.queue.dispose();
    await waiting;
    gateA.open();
    await running;
    await settle();
    assert.deepEqual(harness.started, [['a']]);
  });

  it('resolves a push after dispose at once and runs nothing', async () => {
    const harness = new Harness();
    harness.queue.dispose();
    await harness.queue.push(['late']);
    await settle();
    assert.deepEqual(harness.started, []);
  });

  it('is settled after dispose', async () => {
    const harness = new Harness();
    harness.queue.dispose();
    await harness.queue.settled();
  });

  it('can be disposed twice', () => {
    const harness = new Harness();
    harness.queue.dispose();
    assert.doesNotThrow(() => harness.queue.dispose());
  });
});
