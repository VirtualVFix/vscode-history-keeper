// The version window as a pure state machine: which requests take part, where a window ends, what a request does in
// each state, and the state after a write and after the window's end. Held requests are plain strings here.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { afterEnd, afterWrite, IDLE, isPlainRequest, onArrival, sameSourcePath, windowEnd, type WindowState } from '../../../src/core/rules/versionWindow';

const SECOND = 1000;
/** A whole second, so floors are easy to read. */
const T0 = 1_780_000_000_000;

/** An open window until `end`, holding `held` when given. */
function open(end: number, held?: string): WindowState<string> {
  return held === undefined ? { open: true, end } : { open: true, end, held };
}

/** Deep equality that treats an absent field and an undefined one alike. */
function same(actual: unknown, expected: unknown): void {
  const normal = (value: unknown): unknown => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
  assert.deepEqual(normal(actual), normal(expected));
}

describe('versionWindow: plain requests', () => {
  it('counts a save without note, source or force as plain', () => {
    assert.equal(isPlainRequest({ kind: 'save' }), true);
  });

  it('counts a disk change without note, source or force as plain', () => {
    assert.equal(isPlainRequest({ kind: 'disk' }), true);
  });

  for (const kind of ['original', 'checkpoint', 'beforeRestore'] as const) {
    it(`never counts a ${kind} as plain`, () => {
      assert.equal(isPlainRequest({ kind }), false);
    });
  }

  it('does not count a forced save as plain', () => {
    assert.equal(isPlainRequest({ kind: 'save', force: true }), false);
  });

  it('counts a save with force false as plain', () => {
    assert.equal(isPlainRequest({ kind: 'save', force: false }), true);
  });

  it('does not count a save with a note as plain', () => {
    assert.equal(isPlainRequest({ kind: 'save', note: 'kept by hand' }), false);
  });

  it('counts a save with a blank note as plain', () => {
    for (const note of ['', '   ', '\t\n']) {
      assert.equal(isPlainRequest({ kind: 'save', note }), true, JSON.stringify(note));
    }
  });

  it('does not count a disk change with a note as plain', () => {
    assert.equal(isPlainRequest({ kind: 'disk', note: 'ünïcødé ✓' }), false);
  });

  it("does not count an agent's save as plain", () => {
    assert.equal(isPlainRequest({ kind: 'save', source: 'agent' }), false);
  });
});

describe('versionWindow: where a window ends', () => {
  it('ends the window W seconds after the version time', () => {
    assert.equal(windowEnd(T0, 5), T0 + 5 * SECOND);
  });

  it("anchors the end to the version's whole second", () => {
    assert.equal(windowEnd(T0 + 999, 5), T0 + 5 * SECOND);
    assert.equal(windowEnd(T0 + 1, 5), T0 + 5 * SECOND);
  });

  it('takes the number of seconds as given', () => {
    assert.equal(windowEnd(T0 + 300, 60), T0 + 60 * SECOND);
  });
});

describe('versionWindow: a request while idle (rule 1)', () => {
  it('writes a plain request at once', () => {
    same(onArrival(IDLE, 'a', true, T0, 5), { action: 'write', flush: undefined });
  });

  it('writes a request that is not plain at once', () => {
    same(onArrival(IDLE, 'checkpoint', false, T0, 5), { action: 'write', flush: undefined });
  });

  it('writes a plain request at once with W 0', () => {
    same(onArrival(IDLE, 'a', true, T0, 0), { action: 'write', flush: undefined });
  });
});

describe('versionWindow: the state after the request itself (rules 1, 6, 7)', () => {
  it('opens a window from the written version, nothing held', () => {
    same(afterWrite(true, T0 + 400, T0 + 450, 5), open(T0 + 5 * SECOND));
  });

  it('stays idle when nothing was written', () => {
    same(afterWrite(true, undefined, T0, 5), IDLE);
  });

  it('stays idle when the window of the written version is already over (a late disk capture)', () => {
    same(afterWrite(true, T0 - 10 * SECOND, T0, 5), IDLE);
  });

  it('opens a window when the written version is older but its window is not over yet', () => {
    same(afterWrite(true, T0 - 2 * SECOND, T0, 5), open(T0 + 3 * SECOND));
  });

  it('goes idle after a request that is not plain', () => {
    same(afterWrite(false, T0, T0, 5), IDLE);
  });

  it('opens no window with W 0', () => {
    same(afterWrite(true, T0, T0, 0), IDLE);
  });
});

describe('versionWindow: a plain request in an open window (rule 2)', () => {
  it('holds a plain request that arrives before the end', () => {
    same(onArrival(open(T0 + 5 * SECOND), 'b', true, T0 + 2 * SECOND, 5), { action: 'hold', state: open(T0 + 5 * SECOND, 'b') });
  });

  it('holds a plain request one millisecond before the end', () => {
    same(onArrival(open(T0 + 5 * SECOND), 'b', true, T0 + 5 * SECOND - 1, 5), { action: 'hold', state: open(T0 + 5 * SECOND, 'b') });
  });

  it('replaces the request held before', () => {
    same(onArrival(open(T0 + 5 * SECOND, 'b'), 'c', true, T0 + 3 * SECOND, 5), { action: 'hold', state: open(T0 + 5 * SECOND, 'c') });
  });

  it('keeps the end when the setting changed since the window opened', () => {
    same(onArrival(open(T0 + 5 * SECOND), 'b', true, T0 + 2 * SECOND, 60), { action: 'hold', state: open(T0 + 5 * SECOND, 'b') });
  });
});

describe('versionWindow: a held request and an older one that arrives later (rule 2)', () => {
  const END = T0 + 5 * SECOND;
  /** A window until END holding `held`, made at `heldTime`. */
  function holding(held: string, heldTime: number): WindowState<string> {
    return { open: true, end: END, held, heldTime };
  }

  it('keeps the time of the request it holds', () => {
    same(onArrival(open(END), 'b', true, T0 + 2 * SECOND, 5, T0 + 2 * SECOND), { action: 'hold', state: holding('b', T0 + 2 * SECOND) });
  });

  it('keeps the time a request carries, not the time it arrives', () => {
    same(onArrival(open(END), 'b', true, T0 + 3 * SECOND, 5, T0 + 1 * SECOND), { action: 'hold', state: holding('b', T0 + 1 * SECOND) });
  });

  it('keeps the held request when a plain request made before it arrives later', () => {
    same(onArrival(holding('b', T0 + 3 * SECOND), 'c', true, T0 + 4 * SECOND, 5, T0 + 1 * SECOND), {
      action: 'hold',
      state: holding('b', T0 + 3 * SECOND),
    });
  });

  it('keeps the held request when the later request was made one millisecond before it', () => {
    same(onArrival(holding('b', T0 + 3 * SECOND), 'c', true, T0 + 4 * SECOND, 5, T0 + 3 * SECOND - 1), {
      action: 'hold',
      state: holding('b', T0 + 3 * SECOND),
    });
  });

  it('replaces the held request with one made at the same time', () => {
    same(onArrival(holding('b', T0 + 3 * SECOND), 'c', true, T0 + 4 * SECOND, 5, T0 + 3 * SECOND), {
      action: 'hold',
      state: holding('c', T0 + 3 * SECOND),
    });
  });

  it('replaces the held request with one made after it', () => {
    same(onArrival(holding('b', T0 + 2 * SECOND), 'c', true, T0 + 4 * SECOND, 5, T0 + 3 * SECOND), {
      action: 'hold',
      state: holding('c', T0 + 3 * SECOND),
    });
  });

  it('holds an older request when nothing is held yet', () => {
    same(onArrival(open(END), 'c', true, T0 + 4 * SECOND, 5, T0 - 2 * SECOND), { action: 'hold', state: holding('c', T0 - 2 * SECOND) });
  });

  it('still writes the held request first for an older request that is not plain', () => {
    same(onArrival(holding('b', T0 + 3 * SECOND), 'checkpoint', false, T0 + 4 * SECOND, 5, T0 + 1 * SECOND), { action: 'write', flush: 'b' });
  });

  it('still runs the end first for an older request that arrives at the end', () => {
    same(onArrival(holding('b', T0 + 3 * SECOND), 'c', true, END, 5, T0 + 1 * SECOND), { action: 'endFirst' });
  });
});

describe('versionWindow: a late request made before the newest version the window wrote (rule 2)', () => {
  const END = T0 + 5 * SECOND;
  /** The newest version the window wrote was made at 4.6 s. */
  const LAST = T0 + 4600;

  /**
   * An open window until END whose newest written version was made at `lastWritten`, holding `held` (made at
   * `heldTime`) when given. Built as a variable, not a literal, so it type-checks before `OpenWindow` has the field.
   */
  function written(lastWritten: number, held?: string, heldTime?: number): WindowState<string> {
    const state = { open: true as const, end: END, lastWritten, ...(held === undefined ? {} : { held }), ...(heldTime === undefined ? {} : { heldTime }) };
    return state;
  }

  it('drops a plain request made before the newest version the window wrote, state unchanged', () => {
    const state = written(LAST);
    same(onArrival(state, 'late', true, T0 + 4800, 5, T0 + 4300), { action: 'hold', state });
  });

  it('drops a plain request made one millisecond before the newest version the window wrote', () => {
    const state = written(LAST);
    same(onArrival(state, 'late', true, T0 + 4800, 5, LAST - 1), { action: 'hold', state });
  });

  it('keeps the held request when a request made before the newest written version arrives', () => {
    const state = written(LAST, 'b', T0 + 4700);
    same(onArrival(state, 'late', true, T0 + 4800, 5, T0 + 4300), { action: 'hold', state });
  });

  it('holds a plain request made at the time of the newest written version', () => {
    same(onArrival(written(LAST), 'c', true, T0 + 4800, 5, LAST), { action: 'hold', state: written(LAST, 'c', LAST) });
  });

  it('holds a plain request made after the newest written version, and keeps that time in the state', () => {
    same(onArrival(written(LAST), 'c', true, T0 + 4800, 5, T0 + 4700), { action: 'hold', state: written(LAST, 'c', T0 + 4700) });
  });

  it('keeps the time of the newest written version when a newer request replaces the held one', () => {
    same(onArrival(written(LAST, 'b', T0 + 4700), 'c', true, T0 + 4900, 5, T0 + 4800), { action: 'hold', state: written(LAST, 'c', T0 + 4800) });
  });

  it('holds a plain request that carries no time, as before', () => {
    same(onArrival(written(LAST), 'c', true, T0 + 4800, 5), { action: 'hold', state: written(LAST, 'c') });
  });

  it('still writes a request that is not plain at once, even when made before the newest written version', () => {
    same(onArrival(written(LAST, 'b', T0 + 4700), 'checkpoint', false, T0 + 4800, 5, T0 + 4300), { action: 'write', flush: 'b' });
  });

  it('still runs the end first for a request made before the newest written version that arrives at the end', () => {
    same(onArrival(written(LAST), 'late', true, END, 5, T0 + 4300), { action: 'endFirst' });
  });
});

describe('versionWindow: which source paths share a window', () => {
  it('treats the same posix path as the same file', () => {
    assert.equal(sameSourcePath('/w/alpha/src/main.ts', '/w/alpha/src/main.ts', path.posix), true);
  });

  it('tells posix paths that differ only in case apart', () => {
    assert.equal(sameSourcePath('/w/alpha/src/Main.ts', '/w/alpha/src/main.ts', path.posix), false);
  });

  it('treats Windows paths that differ only in case as the same file', () => {
    assert.equal(sameSourcePath('C:\\w\\Alpha\\src\\Main.ts', 'c:\\w\\alpha\\src\\main.ts', path.win32), true);
  });

  it('treats the same Windows path as the same file', () => {
    assert.equal(sameSourcePath('c:\\w\\alpha\\src\\main.ts', 'c:\\w\\alpha\\src\\main.ts', path.win32), true);
  });

  it('tells another Windows file apart', () => {
    assert.equal(sameSourcePath('c:\\w\\alpha\\src\\util.ts', 'c:\\w\\alpha\\src\\main.ts', path.win32), false);
  });

  it('tells apart a Windows file whose name only starts with the other name', () => {
    assert.equal(sameSourcePath('c:\\w\\alpha\\src\\main.tsx', 'c:\\w\\alpha\\src\\main.ts', path.win32), false);
  });

  it('tells apart a Windows file inside a folder of the other name', () => {
    assert.equal(sameSourcePath('c:\\w\\alpha\\src\\main.ts\\inner.ts', 'c:\\w\\alpha\\src\\main.ts', path.win32), false);
  });

  it('treats non-ASCII Windows names that differ only in case as the same file', () => {
    assert.equal(sameSourcePath('c:\\w\\ÄRGER\\Ünïcødé.ts', 'c:\\w\\ärger\\ünïcødé.ts', path.win32), true);
  });
});

describe('versionWindow: a plain request at or after the end before the timer ran (rule 5)', () => {
  it('asks for the end to run first when the request arrives at the end', () => {
    same(onArrival(open(T0 + 5 * SECOND, 'b'), 'c', true, T0 + 5 * SECOND, 5), { action: 'endFirst' });
  });

  it('asks for the end to run first when the request arrives after the end, nothing held', () => {
    same(onArrival(open(T0 + 5 * SECOND), 'c', true, T0 + 9 * SECOND, 5), { action: 'endFirst' });
  });
});

describe('versionWindow: a request that is not plain in an open window (rule 6)', () => {
  it('writes the held request first, then this one', () => {
    same(onArrival(open(T0 + 5 * SECOND, 'b'), 'checkpoint', false, T0 + 2 * SECOND, 5), { action: 'write', flush: 'b' });
  });

  it('writes only this one when nothing is held', () => {
    same(onArrival(open(T0 + 5 * SECOND), 'checkpoint', false, T0 + 2 * SECOND, 5), { action: 'write', flush: undefined });
  });
});

describe('versionWindow: W 0 while a window from an earlier W is open (rule 7)', () => {
  it('writes the held request first, then this one', () => {
    same(onArrival(open(T0 + 5 * SECOND, 'b'), 'c', true, T0 + 2 * SECOND, 0), { action: 'write', flush: 'b' });
  });

  it('writes this one at once when nothing is held', () => {
    same(onArrival(open(T0 + 5 * SECOND), 'c', true, T0 + 2 * SECOND, 0), { action: 'write', flush: undefined });
  });
});

describe("versionWindow: the window's end (rules 3 and 4)", () => {
  it('opens a new window from the end when the held request was written', () => {
    same(afterEnd(open(T0 + 5 * SECOND, 'b'), true, 5), open(T0 + 10 * SECOND));
  });

  it('reads W again for the new window', () => {
    same(afterEnd(open(T0 + 5 * SECOND, 'b'), true, 30), open(T0 + 35 * SECOND));
  });

  it('goes idle when the held request was not written', () => {
    same(afterEnd(open(T0 + 5 * SECOND, 'b'), false, 5), IDLE);
  });

  it('goes idle when nothing was held', () => {
    same(afterEnd(open(T0 + 5 * SECOND), false, 5), IDLE);
  });

  it('goes idle when the held request was written and W is now 0', () => {
    same(afterEnd(open(T0 + 5 * SECOND, 'b'), true, 0), IDLE);
  });

  it('stays idle when it runs on an idle state', () => {
    same(afterEnd(IDLE, false, 5), IDLE);
  });
});

describe('versionWindow: a whole run of requests', () => {
  it('keeps the first and the last of ten plain requests within one window', () => {
    const written: string[] = [];
    let state: WindowState<string> = IDLE;
    for (let i = 0; i < 10; i += 1) {
      const now = T0 + i * 450;
      const request = `v${i}`;
      const step = onArrival(state, request, true, now, 5);
      if (step.action === 'hold') {
        state = step.state;
      } else if (step.action === 'write') {
        written.push(request);
        state = afterWrite(true, now, now, 5);
      } else {
        assert.fail(`unexpected ${step.action} at request ${i}`);
      }
    }
    if (!state.open) {
      assert.fail('the window should be open');
    }
    if (state.held !== undefined) {
      written.push(state.held);
    }
    same(written, ['v0', 'v9']);
  });
});
