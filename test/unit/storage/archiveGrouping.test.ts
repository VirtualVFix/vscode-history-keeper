// HK-52: grouping a large migration or move by month. 30,000 items of one month and 1,050 of another keep their order and
// the batch boundaries they have today, and the grouping does work in proportion to the items, not to their square.
//
// The work is counted, not timed: every step of an array iterator (`for...of`, spread) runs through a counting `next`
// while the grouping runs, and the count stops the grouping once it passes four steps per item. Copying a month's bucket
// on every insert takes about n^2/2 steps and stops after a few hundred items; appending in place takes about one per
// item. Replacing `next` makes V8 drop its fast path for array iteration for good in that isolate, so the count runs in a
// worker thread with an isolate of its own, which loads the compiled module and ends with the count. The order tests
// patch nothing and run here.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as archiveMoves from '../../../src/core/storage/archiveMoves';
import { batchesOf, INTAKE_BATCH_SIZE, type PlainPair } from '../../../src/core/storage/archiveIntake';

/** The compiled modules the worker loads: the tests run from `out/test/unit/storage`, the sources from `out/src`. */
const INTAKE_MODULE = path.resolve(__dirname, '../../../src/core/storage/archiveIntake.js');
const MOVES_MODULE = path.resolve(__dirname, '../../../src/core/storage/archiveMoves.js');

/** Items of the large month. */
const LARGE = 30_000;
/** Items of the second month: not a whole number of batches. */
const SECOND = 1_050;
const LARGE_MONTH = '2026-12';
const SECOND_MONTH = '2026-11';
/** Iterator steps the grouping may take per item. */
const STEPS_PER_ITEM = 4;

/** The month of item `i` of the input: every 29th item (from the 29th on) is of the second month, `SECOND` of them in all. */
function monthOfItem(i: number): string {
  return i % 29 === 28 && i < 29 * SECOND ? SECOND_MONTH : LARGE_MONTH;
}

/** What the worker posts back: whether the export was there, the steps counted, whether they passed the budget, and any other error. */
interface StepReport {
  readonly missing: boolean;
  readonly steps: number;
  readonly over: boolean;
  readonly error?: string;
}

/**
 * The worker's code (CommonJS, run with `eval`): loads `modulePath`, takes its export `exportName`, counts every step of
 * an array iterator while that export groups `items`, and stops the grouping with a throw once the steps pass `budget`.
 * The module is loaded before the counter goes in, so loading costs no steps.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { modulePath, exportName, items, budget } = workerData;
const group = require(modulePath)[exportName];
if (typeof group !== 'function') {
  parentPort.postMessage({ missing: true, steps: 0, over: false });
} else {
  const prototype = Object.getPrototypeOf([][Symbol.iterator]());
  const original = prototype.next;
  let steps = 0;
  let over = false;
  prototype.next = function () {
    steps += 1;
    if (steps > budget) {
      over = true;
      throw new Error('over budget');
    }
    return original.call(this);
  };
  let error;
  try {
    group(items);
  } catch (caught) {
    if (!over) {
      error = String((caught && caught.stack) || caught);
    }
  } finally {
    prototype.next = original;
  }
  parentPort.postMessage({ missing: false, steps, over, error });
}
`;

/**
 * Has a worker thread count the array iterator steps the export `exportName` of the compiled module at `modulePath` takes
 * to group `items`, stopping past `budget`. Rejects when the worker fails or ends without a report.
 */
function countStepsInWorker(modulePath: string, exportName: string, items: readonly object[], budget: number): Promise<StepReport> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { modulePath, exportName, items, budget } });
    let reported = false;
    worker.once('message', (report: StepReport) => {
      reported = true;
      resolve(report);
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (!reported) {
        reject(new Error(`the counting worker ended with code ${code} and no report`));
      }
    });
  });
}

/** Fails unless the worker found the export, the grouping ran without another error, and it stayed within `budget` steps. */
function assertLinear(report: StepReport, what: string, budget: number): void {
  assert.equal(report.missing, false, `the module exports no ${what}`);
  assert.equal(report.error, undefined, `${what} failed in the worker`);
  assert.equal(report.over, false, `${what} took more than ${budget} iterator steps`);
}

/** `items` in chunks of `size`, the last one shorter. */
function chunks<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, n) => items.slice(n * size, (n + 1) * size));
}

describe('HK-52: the migration groups plain pairs by month', function () {
  // A grouping that copies buckets is slow, and the order test runs it to the end.
  this.timeout(60000);

  /** The input: `LARGE + SECOND` pairs of different files, the second month spread through the first. */
  function pairs(): PlainPair[] {
    return Array.from({ length: LARGE + SECOND }, (_, i) => ({
      versionPath: `/w/alpha/.history/src/f${i}_20261201100000.ts`,
      sidecarPath: undefined,
      entryName: `src/f${i}_20261201100000.ts`,
      month: monthOfItem(i),
    }));
  }

  it('HK-52: keeps the oldest month first, the input order inside each month, and batches of 100', () => {
    const input = pairs();
    const expected = [
      ...chunks(
        input.filter((pair) => pair.month === SECOND_MONTH),
        INTAKE_BATCH_SIZE,
      ),
      ...chunks(
        input.filter((pair) => pair.month === LARGE_MONTH),
        INTAKE_BATCH_SIZE,
      ),
    ];
    const toNames = (batches: readonly (readonly PlainPair[])[]): string[][] => batches.map((batch) => batch.map((pair) => pair.entryName));
    assert.equal(expected.length, Math.ceil(SECOND / INTAKE_BATCH_SIZE) + LARGE / INTAKE_BATCH_SIZE, 'setup: the input has other months');
    assert.deepEqual(toNames(batchesOf(input)), toNames(expected));
  });

  it('HK-52: groups 30,000 pairs of one month and a second month with work linear in the pairs', async () => {
    const input = pairs();
    const budget = STEPS_PER_ITEM * input.length;
    assertLinear(await countStepsInWorker(INTAKE_MODULE, 'batchesOf', input, budget), 'batchesOf', budget);
  });
});

/** One planned move of an archived version, as far as the grouping looks at it. */
interface MonthItem {
  readonly id: number;
  readonly month: string;
}

/** The grouping of `archiveMoves.ts`, which a move of archived versions lands month by month. */
type ByMonth = <T extends { readonly month: string }>(items: readonly T[]) => Map<string, T[]>;

/** `byMonth` of `archiveMoves.ts`. Looked up at run time, so this file compiles while the export doesn't exist yet. */
function movesByMonth(): ByMonth {
  const found: unknown = (archiveMoves as unknown as Record<string, unknown>)['byMonth'];
  assert.equal(typeof found, 'function', 'archiveMoves.ts exports no byMonth');
  return found as ByMonth;
}

describe('HK-52: a move groups archived versions by month', function () {
  this.timeout(60000);

  /** The input: `LARGE + SECOND` items, the second month spread through the first. */
  function items(): MonthItem[] {
    return Array.from({ length: LARGE + SECOND }, (_, id) => ({ id, month: monthOfItem(id) }));
  }

  it('HK-52: keeps the months in the order they first appear and every item of a month in input order', () => {
    const input = items();
    const groups = movesByMonth()(input);
    assert.deepEqual([...groups.keys()], [LARGE_MONTH, SECOND_MONTH]);
    assert.deepEqual(
      (groups.get(LARGE_MONTH) ?? []).map((item) => item.id),
      input.filter((item) => item.month === LARGE_MONTH).map((item) => item.id),
    );
    assert.deepEqual(
      (groups.get(SECOND_MONTH) ?? []).map((item) => item.id),
      input.filter((item) => item.month === SECOND_MONTH).map((item) => item.id),
    );
  });

  it('HK-52: groups 30,000 items of one month and a second month with work linear in the items', async () => {
    const input = items();
    const budget = STEPS_PER_ITEM * input.length;
    assertLinear(await countStepsInWorker(MOVES_MODULE, 'byMonth', input, budget), 'byMonth', budget);
  });
});
