// RootSizes keeps the size of each storage root this window knows, so a save lists a project in full only when a root
// is new to the window, its measure is old, or the known size is over the limit. A stuck project waits for the refresh.
import * as assert from 'node:assert/strict';
import { RootSizes, SIZE_REFRESH_MS } from '../../../src/core/storage/rootSizes';
import type { TrimOrder } from '../../../src/model';

const ROOT = '/w/alpha/.history';
const OTHER = '/data/alpha-afcf74e2';
const LIMIT = 1000;

/** A RootSizes on a clock the test moves through `clock.now`. */
function sizes(): { readonly rootSizes: RootSizes; readonly clock: { now: number } } {
  const clock = { now: 1_000_000 };
  return { rootSizes: new RootSizes(() => clock.now), clock };
}

describe('RootSizes', () => {
  it('refreshes a measure after 5 minutes', () => {
    assert.equal(SIZE_REFRESH_MS, 5 * 60 * 1000);
  });

  it('asks for a pass for a root it has not measured', () => {
    const { rootSizes } = sizes();
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), true);
  });

  it('asks for no pass after a measure under the limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 400, false);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
  });

  it('asks for no pass for a measure exactly at the limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, LIMIT, false);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
  });

  it('asks for no pass just before the measure is SIZE_REFRESH_MS old', () => {
    const { rootSizes, clock } = sizes();
    rootSizes.measured(ROOT, 400, false);
    clock.now += SIZE_REFRESH_MS - 1;
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
  });

  it('asks for a pass once the measure is older than SIZE_REFRESH_MS', () => {
    const { rootSizes, clock } = sizes();
    rootSizes.measured(ROOT, 400, false);
    clock.now += SIZE_REFRESH_MS + 1;
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), true);
  });

  it('starts the refresh time again at each measure', () => {
    const { rootSizes, clock } = sizes();
    rootSizes.measured(ROOT, 400, false);
    clock.now += SIZE_REFRESH_MS + 1;
    rootSizes.measured(ROOT, 400, false);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
  });

  it('asks for a pass when the bytes a save added push the known size over the limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 900, false);
    rootSizes.added(ROOT, 101);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), true);
  });

  it('asks for no pass while the added bytes keep the known size at or under the limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 900, false);
    rootSizes.added(ROOT, 60);
    rootSizes.added(ROOT, 40);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
  });

  it('adds up the saves since the measure', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 900, false);
    rootSizes.added(ROOT, 60);
    rootSizes.added(ROOT, 40);
    assert.equal(rootSizes.total([ROOT]), 1000);
  });

  it('does nothing for added bytes of a root it has not measured', () => {
    const { rootSizes } = sizes();
    rootSizes.added(ROOT, 500);
    assert.equal(rootSizes.total([ROOT]), undefined);
    rootSizes.measured(ROOT, 100, false);
    assert.equal(rootSizes.total([ROOT]), 100);
  });

  it('gives no total until every root of the project is measured', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 100, false);
    assert.equal(rootSizes.total([ROOT, OTHER]), undefined);
    rootSizes.measured(OTHER, 250, false);
    assert.equal(rootSizes.total([ROOT, OTHER]), 350);
  });

  it('asks for a pass while one root of the project is not measured', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 100, false);
    assert.equal(rootSizes.needsPass([ROOT, OTHER], LIMIT), true);
  });

  it('compares the sum over the roots of the project with the limit, not each root alone', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 600, false);
    rootSizes.measured(OTHER, 500, false);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
    assert.equal(rootSizes.needsPass([ROOT, OTHER], LIMIT), true);
  });

  it('gives 0 as the total of no roots, since none is unmeasured', () => {
    const { rootSizes } = sizes();
    assert.equal(rootSizes.total([]), 0);
  });

  it('keeps the roots apart: a measure of one root says nothing about another', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 100, false);
    assert.equal(rootSizes.needsPass([OTHER], LIMIT), true);
  });

  it('asks for no pass for a stuck project over the limit before SIZE_REFRESH_MS', () => {
    const { rootSizes, clock } = sizes();
    rootSizes.measured(ROOT, 1500, true);
    rootSizes.added(ROOT, 100);
    clock.now += SIZE_REFRESH_MS - 1;
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), false);
  });

  it('asks for a pass for a stuck project once its measure is older than SIZE_REFRESH_MS', () => {
    const { rootSizes, clock } = sizes();
    rootSizes.measured(ROOT, 1500, true);
    clock.now += SIZE_REFRESH_MS + 1;
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), true);
  });

  it('ends the wait of a stuck project with a measure that is not stuck', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, true);
    rootSizes.measured(ROOT, 900, false);
    rootSizes.added(ROOT, 200);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT), true);
  });

  it('asks for a pass for a project over a limit lowered after the measure', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 900, false);
    assert.equal(rootSizes.needsPass([ROOT], 800), true);
  });
});

describe('RootSizes: a stuck or backed-off verdict belongs to the settings it was taken under', () => {
  const ORDER: TrimOrder = 'newestVersions';
  /** Still under the stuck size of 1500, so a project at 1500 is over it. */
  const RAISED = 1200;

  it('holds back the pass of a stuck project under the same limit and order', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, true, LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT, ORDER), false);
  });

  it('asks for a pass for a project stuck under another limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, true, LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], RAISED, ORDER), true);
  });

  it('asks for a pass for a project stuck under another trim order', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, true, LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT, 'oldestVersions'), true);
  });

  it('holds back the pass of a project in back-off under the same limit and order', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, false, LIMIT, ORDER);
    rootSizes.backOff([ROOT], LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT, ORDER), false);
  });

  it('asks for a pass for a project in back-off taken under another limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, false, LIMIT, ORDER);
    rootSizes.backOff([ROOT], LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], RAISED, ORDER), true);
  });

  it('asks for a pass for a project in back-off taken under another trim order', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 1500, false, LIMIT, ORDER);
    rootSizes.backOff([ROOT], LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], LIMIT, 'oldestFiles'), true);
  });

  it('asks for a pass after clearStuck for a stuck project whose known size is under the limit', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 400, true, LIMIT, ORDER);
    rootSizes.clearStuck();
    assert.equal(rootSizes.needsPass([ROOT], LIMIT, ORDER), true);
  });

  it('asks for a pass after clearStuck for a root in back-off that was never measured', () => {
    const { rootSizes } = sizes();
    rootSizes.backOff([ROOT], LIMIT, ORDER);
    rootSizes.clearStuck();
    assert.equal(rootSizes.needsPass([ROOT], LIMIT, ORDER), true);
  });

  it('keeps the known size when the limit changes: a measure under the new limit asks for no pass', () => {
    const { rootSizes } = sizes();
    rootSizes.measured(ROOT, 900, false, LIMIT, ORDER);
    assert.equal(rootSizes.needsPass([ROOT], 2000, 'oldestVersions'), false);
  });
});
