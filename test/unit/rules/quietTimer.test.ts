// QuietTimer calls back once per key after the key has been quiet. Time is driven by hand through a fake TimerApi.
import * as assert from 'node:assert/strict';
import { QuietTimer, type TimerApi } from '../../../src/core/rules/quietTimer';

/** A manual clock: `advance` runs the callbacks that come due, in time order. */
class FakeTimers implements TimerApi {
  private now = 0;
  private nextId = 1;
  private readonly waiting = new Map<number, { at: number; callback: () => void }>();

  set(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.waiting.set(id, { at: this.now + ms, callback });
    return id;
  }

  clear(handle: unknown): void {
    if (typeof handle === 'number') {
      this.waiting.delete(handle);
    }
  }

  /** How many timers are set and not cleared or fired. */
  active(): number {
    return this.waiting.size;
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      let due: [number, { at: number; callback: () => void }] | undefined;
      for (const entry of this.waiting) {
        if (entry[1].at <= end && (due === undefined || entry[1].at < due[1].at)) {
          due = entry;
        }
      }
      if (due === undefined) {
        break;
      }
      this.waiting.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = end;
  }
}

function setup(quietMs = 1000) {
  const timers = new FakeTimers();
  const fired: string[] = [];
  const quiet = new QuietTimer<string>(quietMs, (key) => fired.push(key), timers);
  return { timers, fired, quiet };
}

describe('QuietTimer', () => {
  it('calls back once after the quiet time', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    timers.advance(999);
    assert.deepEqual(fired, []);
    timers.advance(1);
    assert.deepEqual(fired, ['a']);
    timers.advance(10_000);
    assert.deepEqual(fired, ['a']);
  });

  it('restarts the wait when the key is touched again', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    timers.advance(600);
    quiet.touch('a');
    timers.advance(600);
    assert.deepEqual(fired, []);
    timers.advance(400);
    assert.deepEqual(fired, ['a']);
    timers.advance(10_000);
    assert.deepEqual(fired, ['a']);
  });

  it('waits for each key on its own', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    timers.advance(500);
    quiet.touch('b');
    timers.advance(500);
    assert.deepEqual(fired, ['a']);
    timers.advance(500);
    assert.deepEqual(fired, ['a', 'b']);
  });

  it('does not let touching one key delay another', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    timers.advance(800);
    quiet.touch('b');
    timers.advance(200);
    assert.deepEqual(fired, ['a']);
  });

  it('uses the quiet time it was given', () => {
    const { timers, fired, quiet } = setup(250);
    quiet.touch('a');
    timers.advance(249);
    assert.deepEqual(fired, []);
    timers.advance(1);
    assert.deepEqual(fired, ['a']);
  });

  it('calls back again when a key is touched after it fired', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    timers.advance(1000);
    quiet.touch('a');
    timers.advance(1000);
    assert.deepEqual(fired, ['a', 'a']);
  });

  it('does not call back for a cancelled key', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    quiet.touch('b');
    quiet.cancel('a');
    timers.advance(5000);
    assert.deepEqual(fired, ['b']);
  });

  it('ignores cancel for a key that is not waiting', () => {
    const { quiet } = setup();
    assert.doesNotThrow(() => quiet.cancel('missing'));
    assert.equal(quiet.pending(), 0);
  });

  it('does not call back for any key after clear', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    quiet.touch('b');
    quiet.clear();
    timers.advance(5000);
    assert.deepEqual(fired, []);
    assert.equal(quiet.pending(), 0);
  });

  it('leaves no timer running after clear', () => {
    const { timers, quiet } = setup();
    quiet.touch('a');
    quiet.touch('b');
    quiet.clear();
    assert.equal(timers.active(), 0);
  });

  it('does not call back for any key after dispose', () => {
    const { timers, fired, quiet } = setup();
    quiet.touch('a');
    quiet.dispose();
    timers.advance(5000);
    assert.deepEqual(fired, []);
  });

  it('counts each waiting key once in pending', () => {
    const { quiet } = setup();
    assert.equal(quiet.pending(), 0);
    quiet.touch('a');
    quiet.touch('b');
    quiet.touch('a');
    assert.equal(quiet.pending(), 2);
  });

  it('drops a key from pending after it fired', () => {
    const { timers, quiet } = setup();
    quiet.touch('a');
    timers.advance(500);
    quiet.touch('b');
    timers.advance(500);
    assert.equal(quiet.pending(), 1);
    timers.advance(500);
    assert.equal(quiet.pending(), 0);
  });

  it('drops a key from pending when it is cancelled', () => {
    const { quiet } = setup();
    quiet.touch('a');
    quiet.touch('b');
    quiet.cancel('a');
    assert.equal(quiet.pending(), 1);
  });
});
