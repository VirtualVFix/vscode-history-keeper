// HistoryCore.whenIdle, the hook the integration tests wait on: it resolves only once no migration runs or is chained, no
// intake or sweep task runs or is queued, no sweep check is armed and no Unpack runs. Work held part way (a lock that
// waits, a folder look that waits, fake time that doesn't move) shows that it doesn't resolve early: each test records
// what the disk looked like at the moment it resolved. It resolves true when it found something to wait for, so the hook
// can skip a second round when the core was idle already. Then `runSweepChecksForTests`, which starts the armed checks early.
import * as assert from 'node:assert/strict';
import { track, until } from '../archive/lockTestKit';
import { NOW, SECOND, sidecarText, type ArchiveHarness } from './helpers';
import { advanceInSteps, archived, gateFolderLooks, holdFirstLock, settleLonger, sortedNames, writePlain } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const META = '.meta.json';

const T1 = '20261201100000';
const T2 = '20261202100000';
/** An agent checkpoint a minute before NOW. */
const T_AG = '20261204115900';

const MAIN = `${DIR}/main_${T1}.ts`;
const UTIL = `${DIR}/util_${T2}.ts`;
const AG = `${DIR}/main_${T_AG}.ts`;
const AGENT_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });
/** A checkpoint the user labeled: no `source`, so the sweep leaves it. */
const USER_LABEL = sidecarText({ kind: 'checkpoint', note: 'before the refactor' });

/** Whether nothing is left at the public names of a plain pair. */
function gone(h: ArchiveHarness, plainPath: string): boolean {
  return !h.fs.isFile(plainPath) && !h.fs.isFile(plainPath + META);
}

/** Calls whenIdle now and records, at the moment it resolves, whether each of `plainPaths` was gone by then. */
function idleSeeing(h: ArchiveHarness, plainPaths: readonly string[]): { readonly done: () => boolean; readonly promise: Promise<boolean[]> } {
  return track(h.core.whenIdle().then(() => plainPaths.map((plainPath) => gone(h, plainPath))));
}

describe('HistoryCore.whenIdle', () => {
  it('resolves at once when nothing runs', async () => {
    const h = archived();
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle with nothing running', 20);
  });

  it('resolves at once after a migration that finished', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main');
    await h.core.migrate();
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle after a finished migration', 20);
  });

  it('waits for a migration batch that is part way, and resolves after its work is done', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main');
    const hold = holdFirstLock(h, ARCHIVE);
    const migration = h.core.migrate();
    await until(hold.reached, 'setup: the migration reached the lock of the archive', 2000);
    const idle = idleSeeing(h, [MAIN]);
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while a migration batch was waiting for its lock');
    hold.release();
    await migration;
    assert.deepEqual(await idle.promise, [true], 'whenIdle resolved before the batch had moved the version');
  });

  it('waits for a migration asked for while another one runs', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main');
    const hold = holdFirstLock(h, ARCHIVE);
    const first = h.core.migrate();
    await until(hold.reached, 'setup: the first migration reached the lock of the archive', 2000);
    // Written after the first walk, so only the second migration takes it.
    writePlain(h, UTIL, 'util');
    const second = h.core.migrate();
    const idle = idleSeeing(h, [MAIN, UTIL]);
    hold.release();
    await Promise.all([first, second]);
    assert.deepEqual(await idle.promise, [true, true], 'whenIdle resolved before the chained migration had moved its version');
  });

  it('waits for a sweep check armed by a noted change, until fake time runs it', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG);
    const idle = idleSeeing(h, [AG]);
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while a sweep check was armed');
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(await idle.promise, [true], 'whenIdle resolved before the armed check swept the checkpoint');
  });

  it('waits for a sweep check that a migration arms after whenIdle was called', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main');
    // An agent checkpoint not quiet yet: the migration leaves it and arms a sweep check for it.
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 500);
    const gate = gateFolderLooks(h.fs, ROOT);
    const migration = h.core.migrate();
    await until(() => gate.held() > 0, 'setup: the migration started its walk', 2000);
    const idle = idleSeeing(h, [MAIN, AG]);
    gate.open();
    await migration;
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while the sweep check the migration armed was waiting');
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.deepEqual(await idle.promise, [true, true], 'whenIdle resolved before the armed check swept the checkpoint');
  });

  it('waits for a sweep pass that is part way', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL);
    const hold = holdFirstLock(h, ARCHIVE);
    const sweep = h.core.sweep();
    await until(hold.reached, 'setup: the sweep reached the lock of the archive', 2000);
    const idle = idleSeeing(h, [AG]);
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while a sweep was waiting for its lock');
    hold.release();
    await sweep;
    assert.deepEqual(await idle.promise, [true], 'whenIdle resolved before the sweep had moved the checkpoint');
  });

  it('waits for an Unpack that is part way', async () => {
    const h = archived({ settings: { storageArchive: 'off' } });
    h.archive.plant(ARCHIVE, [{ name: `src/main_${T1}.ts`, data: 'main' }]);
    const hold = holdFirstLock(h, ARCHIVE);
    const unpack = h.core.unpack();
    await until(hold.reached, 'setup: the Unpack reached the lock of the archive', 2000);
    const idle = track(h.core.whenIdle().then(() => h.fs.isFile(MAIN)));
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while an Unpack was waiting for its lock');
    hold.release();
    await unpack;
    assert.equal(await idle.promise, true, 'whenIdle resolved before the Unpack had written the plain version');
  });

  it('waits for an armed sweep check, and resolves once dispose clears it, without fake time moving', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG);
    const idle = track(h.core.whenIdle());
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while a sweep check was armed');
    h.core.dispose();
    await until(idle.done, 'whenIdle after dispose', 2000);
  });

  it('resolves after dispose when called after it', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 50);
    h.core.notePlainChange(AG);
    h.core.dispose();
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle called after dispose', 2000);
  });

  it('resolves false when nothing runs and no check is armed', async () => {
    const h = archived();
    assert.equal(await h.core.whenIdle(), false);
  });

  it('resolves false after a migration that finished before the call', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main');
    await h.core.migrate();
    assert.equal(await h.core.whenIdle(), false);
  });

  it('resolves true when it found a migration running', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main');
    const hold = holdFirstLock(h, ARCHIVE);
    const migration = h.core.migrate();
    await until(hold.reached, 'setup: the migration reached the lock of the archive', 2000);
    const idle = h.core.whenIdle();
    hold.release();
    await migration;
    assert.equal(await idle, true);
  });

  it('resolves true when it found a sweep check armed', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main', undefined, NOW - 50);
    h.core.notePlainChange(MAIN);
    const idle = h.core.whenIdle();
    await advanceInSteps(h, NOW + 4 * SECOND, SECOND);
    assert.equal(await idle, true);
  });
});

// Test-hook support: the storage hook `idle()` starts the armed checks early, so the integration tests don't sit out the
// 2 s quiet time of checks that have nothing to do. An early check is only a look, so it must change no outcome.
describe('HistoryCore.runSweepChecksForTests', () => {
  /** A second folder of the same root, with an agent checkpoint of its own. */
  const LIB_AG = `${ROOT}/lib/util_${T_AG}.ts`;

  it('starts the check armed for a plain change at once, so whenIdle resolves without fake time moving and nothing stays armed', async () => {
    const h = archived();
    writePlain(h, MAIN, 'main', undefined, NOW - 50);
    h.core.notePlainChange(MAIN);
    assert.equal(h.timers.pending(), 1, 'setup: the noted change armed no sweep check');
    h.core.runSweepChecksForTests();
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle after the armed check was started early', 2000);
    assert.equal(h.now, NOW, 'the clock moved');
    assert.equal(h.timers.pending(), 0, 'a timer of the sweep check is still armed');
  });

  it('starts the checks of every armed folder, sweeping their quiet agent checkpoints without fake time moving', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 5 * SECOND);
    writePlain(h, LIB_AG, 'lib checkpoint', AGENT_LABEL, NOW - 5 * SECOND);
    h.core.notePlainChange(AG);
    h.core.notePlainChange(LIB_AG);
    h.core.runSweepChecksForTests();
    await until(() => gone(h, AG) && gone(h, LIB_AG), 'both quiet agent checkpoints swept by the early checks', 2000);
    assert.equal(h.now, NOW, 'the clock moved');
    assert.deepEqual(await sortedNames(h, ARCHIVE), [`lib/util_${T_AG}.ts`, `lib/util_${T_AG}.ts${META}`, `src/main_${T_AG}.ts`, `src/main_${T_AG}.ts${META}`]);
  });

  it('leaves a pair that is not an agent checkpoint plain', async () => {
    const h = archived();
    const labeled = `${DIR}/util_${T_AG}.ts`;
    writePlain(h, MAIN, 'main', undefined, NOW - 5 * SECOND);
    writePlain(h, labeled, 'labeled by the user', USER_LABEL, NOW - 5 * SECOND);
    h.core.notePlainChange(MAIN);
    h.core.notePlainChange(labeled);
    h.core.runSweepChecksForTests();
    const idle = track(h.core.whenIdle());
    await until(idle.done, 'whenIdle after the early check of a folder without agent checkpoints', 2000);
    assert.equal(h.fs.text(MAIN), 'main');
    assert.equal(h.fs.text(labeled), 'labeled by the user');
    assert.equal(h.fs.text(labeled + META), USER_LABEL);
    assert.equal(h.fs.isFile(ARCHIVE), false, 'an archive was written for pairs that are not an agent checkpoint');
  });

  it('does not sweep an agent checkpoint written 500 ms ago, which is swept only once its full 2 s quiet time has passed', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 500);
    h.core.notePlainChange(AG);
    h.core.runSweepChecksForTests();
    await settleLonger();
    assert.equal(h.fs.text(AG), 'agent checkpoint', 'the early check swept a checkpoint that was not quiet yet');
    assert.equal(h.fs.text(AG + META), AGENT_LABEL, 'the early check took the sidecar of a checkpoint that was not quiet yet');
    // Its files changed at NOW - 500, so the pair is quiet at NOW + 1500: the early check timed it again for that rest.
    await h.timers.advanceTo(NOW + 1500 - 1);
    await settleLonger();
    assert.equal(h.fs.text(AG), 'agent checkpoint', 'the checkpoint was swept before it was quiet for 2 s');
    assert.equal(h.fs.isFile(ARCHIVE), false, 'an archive was written before the checkpoint was quiet for 2 s');
    await h.timers.advanceTo(NOW + 1500);
    await until(() => gone(h, AG), 'the re-armed check swept the checkpoint once it was quiet for 2 s', 2000);
    assert.deepEqual(await sortedNames(h, ARCHIVE), [`src/main_${T_AG}.ts`, `src/main_${T_AG}.ts${META}`]);
  });

  it('leaves whenIdle waiting for the re-armed check of an agent checkpoint that is not quiet yet', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 500);
    h.core.notePlainChange(AG);
    h.core.runSweepChecksForTests();
    const idle = idleSeeing(h, [AG]);
    await settleLonger();
    assert.equal(idle.done(), false, 'whenIdle resolved while the checkpoint waited for the rest of its quiet time');
    await h.timers.advanceTo(NOW + 1500);
    await until(idle.done, 'whenIdle once the re-armed check ran', 2000);
    assert.deepEqual(await idle.promise, [true], 'whenIdle resolved before the re-armed check swept the checkpoint');
  });

  it('starts nothing after dispose', async () => {
    const h = archived();
    writePlain(h, AG, 'agent checkpoint', AGENT_LABEL, NOW - 5 * SECOND);
    h.core.notePlainChange(AG);
    h.core.dispose();
    h.fs.clearCalls();
    h.core.runSweepChecksForTests();
    await settleLonger();
    assert.deepEqual(h.fs.calls, [], 'the core touched the disk after dispose');
    assert.equal(h.fs.text(AG), 'agent checkpoint');
    assert.equal(h.fs.isFile(ARCHIVE), false);
  });
});
