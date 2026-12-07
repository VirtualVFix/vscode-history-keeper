// Turns per key, for the disk captures of one file: a turn goes only once every turn taken before it for the same key
// was released, whatever order they are released in, and turns of other keys never wait for it.
import * as assert from 'node:assert/strict';
import { TurnQueue, type Turn } from '../../../src/core/rules/turnQueue';

/** Lets every promise chain already started run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Whether `turn.ready` settled once the chains already started ran. */
async function isReady(turn: Turn): Promise<boolean> {
  let ready = false;
  void turn.ready.then(() => {
    ready = true;
  });
  await settle();
  return ready;
}

describe('TurnQueue: the order of turns of one key', () => {
  it('lets the first turn of a key go at once', async () => {
    const queue = new TurnQueue();
    assert.equal(await isReady(queue.take('/w/a.ts')), true);
  });

  it('holds the second turn until the first is released', async () => {
    const queue = new TurnQueue();
    const first = queue.take('/w/a.ts');
    const second = queue.take('/w/a.ts');
    assert.equal(await isReady(second), false);
    first.release();
    assert.equal(await isReady(second), true);
  });

  it('does not let a later turn go when a middle turn is released before an earlier one', async () => {
    const queue = new TurnQueue();
    const first = queue.take('/w/a.ts');
    const middle = queue.take('/w/a.ts');
    const last = queue.take('/w/a.ts');
    middle.release();
    assert.equal(await isReady(last), false, 'the last turn went before the first was released');
    first.release();
    assert.equal(await isReady(last), true);
  });

  it('holds every later turn while the first is not released, whichever of them are', async () => {
    const queue = new TurnQueue();
    const first = queue.take('/w/a.ts');
    const second = queue.take('/w/a.ts');
    const third = queue.take('/w/a.ts');
    const fourth = queue.take('/w/a.ts');
    second.release();
    fourth.release();
    for (const turn of [second, third, fourth]) {
      assert.equal(await isReady(turn), false);
    }
    first.release();
    assert.equal(await isReady(third), true);
    assert.equal(await isReady(fourth), false, 'went before the turn ahead of it was released');
  });

  it('lets the turns go in the order they were taken when they are released in reverse', async () => {
    const queue = new TurnQueue();
    const turns = [queue.take('/w/a.ts'), queue.take('/w/a.ts'), queue.take('/w/a.ts')];
    const order: number[] = [];
    turns.forEach((turn, index) => {
      void turn.ready.then(() => order.push(index));
    });
    await settle();
    for (const turn of [...turns].reverse()) {
      turn.release();
    }
    await settle();
    assert.deepEqual(order, [0, 1, 2]);
  });

  it('lets a turn taken after every earlier one was released go at once', async () => {
    const queue = new TurnQueue();
    queue.take('/w/a.ts').release();
    queue.take('/w/a.ts').release();
    await settle();
    assert.equal(await isReady(queue.take('/w/a.ts')), true);
  });

  it('treats a second release of the same turn as one', async () => {
    const queue = new TurnQueue();
    const first = queue.take('/w/a.ts');
    const second = queue.take('/w/a.ts');
    const third = queue.take('/w/a.ts');
    first.release();
    first.release();
    assert.equal(await isReady(second), true);
    assert.equal(await isReady(third), false);
  });
});

describe('TurnQueue: keys', () => {
  it('lets turns of another key go while a key is busy', async () => {
    const queue = new TurnQueue();
    queue.take('/w/a.ts');
    assert.equal(await isReady(queue.take('/w/b.ts')), true);
  });

  it('keeps keys that differ only in case apart', async () => {
    const queue = new TurnQueue();
    queue.take('/w/a.ts');
    assert.equal(await isReady(queue.take('/w/A.ts')), true);
  });

  it('keeps non-ASCII keys apart from each other', async () => {
    const queue = new TurnQueue();
    queue.take('/w/ünïcødé.ts');
    assert.equal(await isReady(queue.take('/w/unicode.ts')), true);
    assert.equal(await isReady(queue.take('/w/ünïcødé.ts')), false);
  });

  it('counts a key as active while one of its turns is not released', async () => {
    const queue = new TurnQueue();
    const first = queue.take('/w/a.ts');
    queue.take('/w/b.ts');
    first.release();
    await settle();
    assert.equal(queue.activeKeys(), 1);
  });

  it('forgets a key once every turn of it was released', async () => {
    const queue = new TurnQueue();
    const first = queue.take('/w/a.ts');
    const second = queue.take('/w/a.ts');
    second.release();
    first.release();
    await settle();
    assert.equal(queue.activeKeys(), 0);
  });

  it('has no active key before any turn is taken', () => {
    assert.equal(new TurnQueue().activeKeys(), 0);
  });
});
