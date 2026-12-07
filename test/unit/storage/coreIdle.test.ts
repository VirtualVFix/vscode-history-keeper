// HistoryCore.whenIdle, the hook the integration tests wait on: it resolves only once no migration runs or is chained, no
// intake or sweep task runs or is queued, no sweep check is armed and no Unpack runs. Work held part way (a lock that
// waits, a folder look that waits, fake time that doesn't move) shows that it doesn't resolve early: each test records
// what the disk looked like at the moment it resolved.
import * as assert from 'node:assert/strict';
import { track, until } from '../archive/lockTestKit';
import { NOW, SECOND, sidecarText, type ArchiveHarness } from './helpers';
import { advanceInSteps, archived, gateFolderLooks, holdFirstLock, settleLonger, writePlain } from './intakeFakes';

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
});
