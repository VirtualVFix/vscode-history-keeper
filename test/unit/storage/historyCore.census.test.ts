// The storage count through the store's own census port (`HistoryCore.censusSource`). Each count makes its own boundary
// decisions for plain folders and zips and never shares them with the store's operations (HK-64); a root that can't be
// listed costs one unreadable folder and nothing else (HK-66); a cancel stops the zip listing and its retries before
// the next read (HK-67); folders are told apart as the volume names them (HK-68); and a zip that couldn't be read is
// told from a damaged one (HK-72). The disk is the fake one, behind a port whose real paths and listings a test steers.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { CensusCancel } from '../../../src/contracts';
import type { ArchiveHost } from '../../../src/core/archive/ports';
import { countHistory, type CensusResult } from '../../../src/core/metrics/census';
import type { HistoryFileSystem } from '../../../src/core/storage/fileSystem';
import { HistoryCore, type StoreSettings, type VolumeRules } from '../../../src/core/storage/historyCore';
import type { ProjectInfo } from '../../../src/model';
import { deferred, tornZipBytes, zipLayout } from '../archive/lockTestKit';
import { portError } from './fakeArchiveFiles';
import { FakeFileSystem, RecordingLog } from './fakeFileSystem';
import { FakeTimers } from './fakeTimers';
import { ALPHA, ArchiveKit, BETA, FALLBACK, HOME, NOW, NOW_STAMP, defaultStoreSettings, savedVersion, utf8, type ArchiveOptions } from './helpers';
import { recordingFileSystem, type RecordedCall } from './recordingFileSystem';

const ALPHA_ROOT = '/w/alpha/.history';
const BETA_ROOT = '/w/beta/.history';
const SRC = '/w/alpha/src/main.ts';
/** The version folder of `SRC`: the folder whose real path the HK-64 tests move in and out of the root. */
const SRC_DIR = `${ALPHA_ROOT}/src`;
/** An ordinary folder of the same root, which always resolves inside it. */
const LIB_DIR = `${ALPHA_ROOT}/lib`;
/** A plain version's time within `daysLimit` of the rig's clock (NOW), so a save's purge keeps it. */
const T1 = '20261201090000';
const T2 = '20261102090000';
const NOVEMBER = `${ALPHA_ROOT}/history-2026-11.zip`;
const DECEMBER = `${ALPHA_ROOT}/history-2026-12.zip`;

/** An error as Node gives it for a failed call: the errno code in the message and in `code`. */
function errnoError(code: string, syscall: string, entryPath: string): Error {
  return Object.assign(new Error(`${code}: injected ${syscall} failure, '${entryPath}'`), { code });
}

/** What a test changes of the port between two calls. */
interface Steering {
  /** `realPath` answers that replace the disk's: another path, or `unresolvable` to reject as a dangling link does. */
  readonly realPaths: Map<string, string | 'unresolvable'>;
  /** Folders whose listing rejects, with the errno code of the error. */
  readonly denied: Map<string, string>;
  /** Runs before a listing reaches the disk: a test holds one here. */
  beforeList: ((folder: string) => Promise<void> | void) | undefined;
}

/** The fake disk as a port, with the answers of `steering` in front of its `realPath` and `readDirectory`. */
function steered(disk: FakeFileSystem, steering: Steering): HistoryFileSystem {
  return new Proxy<HistoryFileSystem>(disk, {
    get(target, property) {
      if (property === 'realPath') {
        return async (somePath: string): Promise<string> => {
          const answer = steering.realPaths.get(somePath);
          if (answer === 'unresolvable') {
            throw errnoError('ENOENT', 'realpath', somePath);
          }
          return answer ?? target.realPath(somePath);
        };
      }
      if (property === 'readDirectory') {
        return async (folder: string): ReturnType<HistoryFileSystem['readDirectory']> => {
          await steering.beforeList?.(folder);
          const code = steering.denied.get(folder);
          if (code !== undefined) {
            throw errnoError(code, 'scandir', folder);
          }
          return target.readDirectory(folder);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) : value;
    },
  });
}

/** The archive host of the store, with its sleeps (the broken-directory retry waits in one) held on demand. */
class HoldingHost implements ArchiveHost {
  private gate: { readonly reached: () => void; readonly released: Promise<void> } | undefined;

  constructor(private readonly inner: ArchiveHost) {}

  get pid(): number {
    return this.inner.pid;
  }

  get host(): string {
    return this.inner.host;
  }

  isAlive(pid: number): boolean {
    return this.inner.isAlive(pid);
  }

  now(): number {
    return this.inner.now();
  }

  async sleep(ms: number): Promise<void> {
    const gate = this.gate;
    if (gate !== undefined) {
      gate.reached();
      await gate.released;
    }
    return this.inner.sleep(ms);
  }

  every(ms: number, tick: () => void): ReturnType<ArchiveHost['every']> {
    return this.inner.every(ms, tick);
  }

  token(): string {
    return this.inner.token();
  }

  /** Holds every sleep from now on until `release`: `reached` settles when the first one starts. */
  holdSleeps(): { readonly reached: Promise<void>; release(): void } {
    const reached = deferred();
    const released = deferred();
    this.gate = { reached: () => reached.resolve(), released: released.promise };
    return {
      reached: reached.promise,
      release: () => {
        this.gate = undefined;
        released.resolve();
      },
    };
  }
}

/** A `HistoryCore` over the steered port, with every call that reached the port recorded. */
interface Rig {
  readonly core: HistoryCore;
  readonly disk: FakeFileSystem;
  /** The calls that reached the port, the boundary guards' `realPath` calls included. */
  readonly calls: RecordedCall[];
  readonly steering: Steering;
}

/** A rig with archives on: the store's archive port and its held host. */
interface ArchiveRig extends Rig {
  readonly kit: ArchiveKit;
  readonly host: HoldingHost;
}

/** What `rig` builds from. */
interface RigOptions {
  readonly projects?: readonly ProjectInfo[];
  /** Archives on, with these options. Omitted: plain versions only. */
  readonly archive?: ArchiveOptions;
}

function rig(options: RigOptions & { readonly archive: ArchiveOptions }): ArchiveRig;
function rig(options?: RigOptions): Rig;
function rig(options: RigOptions = {}): Rig {
  const disk = new FakeFileSystem();
  const steering: Steering = { realPaths: new Map(), denied: new Map(), beforeList: undefined };
  const recording = recordingFileSystem(steered(disk, steering));
  const state = { now: NOW };
  const timers = new FakeTimers(state);
  const settings: StoreSettings = { ...defaultStoreSettings(), mergeWindow: 0 };
  const projects = [...(options.projects ?? [ALPHA])];
  const kit = options.archive === undefined ? undefined : new ArchiveKit(disk, options.archive);
  const host = kit === undefined ? undefined : new HoldingHost(kit.host);
  const core = new HistoryCore({
    fs: recording.fs,
    path: path.posix,
    projects: () => projects,
    settings: () => settings,
    home: HOME,
    fallbackFolder: FALLBACK,
    now: () => state.now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log: new RecordingLog(),
    notify: () => undefined,
    ...(kit === undefined || host === undefined || options.archive === undefined ? {} : { archive: { ...kit.deps(options.archive), host } }),
  });
  return { core, disk, calls: recording.calls, steering, ...(kit === undefined ? {} : { kit, host }) };
}

/** A count of everything through a fresh census port of `core`, which fails the test when it gives no result. */
async function count(core: HistoryCore): Promise<CensusResult> {
  const cancel = { cancelled: false };
  const result = await countHistory(core.censusSource().open(cancel), { cancel });
  assert.ok(result, 'the count gave no result');
  return result;
}

function ownerOf(result: CensusResult, name: string): CensusResult['owners'][number] {
  const owner = result.owners.find((candidate) => candidate.name === name);
  assert.ok(owner, `no owner ${name} in ${result.owners.map((candidate) => candidate.name).join(', ')}`);
  return owner;
}

/** The calls recorded from `mark` on that are `method` on exactly `somePath`. */
function callsSince(calls: readonly RecordedCall[], mark: number, method: string, somePath: string): RecordedCall[] {
  return calls.slice(mark).filter((call) => call.method === method && call.paths[0] === somePath);
}

/** Plants a zip at `archivePath` with one stored entry per name. */
function plantZip(r: ArchiveRig, archivePath: string, entryNames: readonly string[]): void {
  r.kit.plant(
    archivePath,
    entryNames.map((name) => ({ name, data: `bytes of ${name}` })),
  );
}

describe('HistoryCore census: boundary decisions of its own (HK-64)', () => {
  /** A plain version of `main.ts` in `src`, one of `util.ts` in `lib`, and the source file. */
  function twoFolders(): Rig {
    const r = rig();
    r.disk.writeOutside(`${SRC_DIR}/main_${T1}.ts`, 'v1');
    r.disk.writeOutside(`${LIB_DIR}/util_${T1}.ts`, 'u1');
    r.disk.writeOutside(SRC, 'new text');
    return r;
  }

  /** Makes `src` resolve outside the root from now on. */
  function moveOut(r: Rig): void {
    r.steering.realPaths.set(SRC_DIR, '/elsewhere/src');
  }

  /** Makes `src` resolve where it is again. */
  function moveBack(r: Rig): void {
    r.steering.realPaths.delete(SRC_DIR);
  }

  it('HK-64: a count lists nothing under a folder that resolves outside its root, though the count before found it inside', async () => {
    const r = twoFolders();
    assert.equal(ownerOf(await count(r.core), 'alpha').plainVersions, 2, 'setup: the first count found both versions');
    moveOut(r);
    const mark = r.calls.length;
    const result = await count(r.core);
    assert.equal(ownerOf(result, 'alpha').plainVersions, 1);
    assert.deepEqual(callsSince(r.calls, mark, 'readDirectory', SRC_DIR), [], 'the count listed the folder that leads outside');
  });

  it('HK-64: a count does not inherit a refusal a store operation made before the folder came back inside', async () => {
    const r = twoFolders();
    moveOut(r);
    await r.core.listVersions(SRC);
    moveBack(r);
    assert.equal(ownerOf(await count(r.core), 'alpha').plainVersions, 2);
  });

  it('HK-64: a count resolves the folder itself right after a store operation resolved it', async () => {
    const r = twoFolders();
    await r.core.listVersions(SRC);
    const mark = r.calls.length;
    await count(r.core);
    assert.ok(callsSince(r.calls, mark, 'realPath', SRC_DIR).length > 0, 'the count used the real path the store operation resolved');
  });

  it('HK-64: a count resolves the folder itself right after another count resolved it', async () => {
    const r = twoFolders();
    await count(r.core);
    const mark = r.calls.length;
    await count(r.core);
    assert.ok(callsSince(r.calls, mark, 'realPath', SRC_DIR).length > 0, 'the second count used the real path the first one resolved');
  });

  it('HK-64: a save after a count that found the folder outside still writes there', async () => {
    const r = twoFolders();
    await count(r.core);
    moveOut(r);
    await count(r.core);
    moveBack(r);
    savedVersion(await r.core.saveVersion(SRC, { kind: 'save', content: utf8('v2') }));
    assert.equal(r.disk.text(`${SRC_DIR}/main_${NOW_STAMP}.ts`), 'v2');
  });

  it('HK-64: a count after the folder came back counts it again, with the version a save wrote meanwhile', async () => {
    const r = twoFolders();
    moveOut(r);
    await count(r.core);
    moveBack(r);
    savedVersion(await r.core.saveVersion(SRC, { kind: 'save', content: utf8('v2') }));
    assert.equal(ownerOf(await count(r.core), 'alpha').plainVersions, 3);
  });

  it('HK-64: a store read after a count resolves the folder itself', async () => {
    const r = twoFolders();
    await count(r.core);
    const mark = r.calls.length;
    await r.core.listVersions(SRC);
    assert.ok(callsSince(r.calls, mark, 'realPath', SRC_DIR).length > 0, 'the store read used a real path the count resolved');
  });

  it('HK-64: an ordinary folder of the root is listed by every count, whatever another folder resolves to', async () => {
    const r = twoFolders();
    for (const step of [(): void => undefined, moveOut, moveBack]) {
      step(r);
      const mark = r.calls.length;
      const result = await count(r.core);
      assert.equal(callsSince(r.calls, mark, 'readDirectory', LIB_DIR).length, 1, 'lib was not listed');
      assert.ok(ownerOf(result, 'alpha').plainVersions >= 1, 'lib was not counted');
    }
  });

  describe('zips', () => {
    /** Archives on, November's zip in alpha's root with one version of `main.ts`. */
    function zipped(): ArchiveRig {
      const r = rig({ archive: {} });
      plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
      r.disk.writeOutside(SRC, 'new text');
      return r;
    }

    it('HK-64: a count reads no zip of a root that stopped resolving, though the count before read it', async () => {
      const r = zipped();
      assert.equal((await count(r.core)).total.zippedVersions, 1, 'setup: the first count read the zip');
      r.steering.realPaths.set(ALPHA_ROOT, 'unresolvable');
      r.kit.files.clearCalls();
      const result = await count(r.core);
      assert.equal(result.total.zippedVersions, 0);
      assert.deepEqual(
        r.kit.files.callsOf('openRead').filter((call) => call.path === NOVEMBER),
        [],
        'the count opened a zip in a root that does not resolve',
      );
    });

    it('HK-64: a count reads the zips of a root that resolves again after a store operation found it unresolvable', async () => {
      const r = zipped();
      r.steering.realPaths.set(ALPHA_ROOT, 'unresolvable');
      await r.core.listVersions(SRC).catch(() => []);
      r.steering.realPaths.delete(ALPHA_ROOT);
      assert.equal((await count(r.core)).total.zippedVersions, 1);
    });
  });
});

describe('HistoryCore census: a project root that can not be listed (HK-66)', () => {
  /** Alpha and beta, each with one plain version and a zip of two, the root of `denied` refused with EACCES. */
  function twoProjects(denied: string): ArchiveRig {
    const r = rig({ projects: [ALPHA, BETA], archive: {} });
    r.disk.writeOutside(`${ALPHA_ROOT}/src/main_${T1}.ts`, 'a1');
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`, `src/other_${T2}.ts`]);
    r.disk.writeOutside(`${BETA_ROOT}/src/b_${T1}.ts`, 'b1');
    plantZip(r, `${BETA_ROOT}/history-2026-11.zip`, [`src/b_${T2}.ts`, `src/c_${T2}.ts`]);
    r.steering.denied.set(denied, 'EACCES');
    return r;
  }

  it("HK-66: finishes with one unreadable folder when the first project's root is denied", async () => {
    const result = await count(twoProjects(ALPHA_ROOT).core);
    assert.equal(result.foldersUnreadable, 1);
  });

  it("HK-66: finishes with one unreadable folder when the last project's root is denied", async () => {
    const result = await count(twoProjects(BETA_ROOT).core);
    assert.equal(result.foldersUnreadable, 1);
  });

  it('HK-66: keeps the plain and zipped totals of the project after the denied one', async () => {
    const beta = ownerOf(await count(twoProjects(ALPHA_ROOT).core), 'beta');
    assert.deepEqual([beta.plainVersions, beta.zippedVersions], [1, 2]);
  });

  it('HK-66: keeps the plain and zipped totals of the project before the denied one', async () => {
    const alpha = ownerOf(await count(twoProjects(BETA_ROOT).core), 'alpha');
    assert.deepEqual([alpha.plainVersions, alpha.zippedVersions], [1, 2]);
  });
});

describe('HistoryCore census: cancelling the zip listing (HK-67)', () => {
  /** The archive reads of the zips in alpha's root among `calls`: opens and stamps, which start a read. */
  function zipReads(r: ArchiveRig, from: number): string[] {
    return r.kit.files.calls
      .slice(from)
      .filter((call) => (call.op === 'openRead' || call.op === 'stamp') && call.path.startsWith(`${ALPHA_ROOT}/history-`))
      .map((call) => `${call.op} ${call.path}`);
  }

  it('HK-67: starts no zip read when the count was cancelled before the listing began', async () => {
    const r = rig({ archive: {} });
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    const cancel: CensusCancel = { cancelled: true };
    const found: unknown[] = [];
    for await (const archive of r.core.censusSource().open(cancel).archiveIndexes(ALPHA_ROOT)) {
      found.push(archive);
    }
    assert.deepEqual(found, []);
    assert.deepEqual(zipReads(r, 0), []);
  });

  it("HK-67: starts no zip read once cancelled while the root's listing is held", async () => {
    const r = rig({ archive: {} });
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    plantZip(r, DECEMBER, [`src/main_${NOW_STAMP}.ts`]);
    const cancel = { cancelled: false };
    const port = r.core.censusSource().open(cancel);
    const listing = deferred();
    const release = deferred();
    r.steering.beforeList = async (folder) => {
      if (folder === ALPHA_ROOT) {
        listing.resolve();
        await release.promise;
      }
    };
    const iterator = port.archiveIndexes(ALPHA_ROOT)[Symbol.asyncIterator]();
    const first = iterator.next();
    const held = await Promise.race([listing.promise.then(() => true), first.then(() => false)]);
    assert.ok(held, 'the zip listing ended without listing the root');
    cancel.cancelled = true;
    const mark = r.kit.files.calls.length;
    release.resolve();
    assert.equal((await first).done, true, 'the listing yielded a zip after the cancel');
    assert.deepEqual(zipReads(r, mark), []);
  });

  it('HK-67: starts no second read of a damaged zip, nor a read of the next one, once cancelled during the retry wait', async () => {
    const r = rig({ archive: {} });
    r.disk.writeOutside(NOVEMBER, tornZipBytes([{ name: `src/main_${T2}.ts`, data: 'torn' }]));
    plantZip(r, DECEMBER, [`src/main_${NOW_STAMP}.ts`]);
    const cancel = { cancelled: false };
    const port = r.core.censusSource().open(cancel);
    const sleeps = r.host.holdSleeps();
    const drained = (async (): Promise<string[]> => {
      const yielded: string[] = [];
      for await (const archive of port.archiveIndexes(ALPHA_ROOT)) {
        yielded.push(archive.archivePath);
      }
      return yielded;
    })();
    const waiting = await Promise.race([sleeps.reached.then(() => true), drained.then(() => false)]);
    assert.ok(waiting, 'the listing ended without waiting to retry the damaged zip');
    cancel.cancelled = true;
    const mark = r.kit.files.calls.length;
    sleeps.release();
    await drained;
    assert.deepEqual(zipReads(r, mark), []);
  });

  it('HK-67: makes no further read on an open zip, and opens no other, once cancelled while its first read is held', async () => {
    const r = rig({ archive: {} });
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    plantZip(r, DECEMBER, [`src/main_${NOW_STAMP}.ts`]);
    const cancel = { cancelled: false };
    const port = r.core.censusSource().open(cancel);
    const reading = deferred();
    const release = deferred();
    let held = false;
    r.kit.files.before = async (call) => {
      if (!held && call.op === 'read' && call.path.startsWith(`${ALPHA_ROOT}/history-`)) {
        held = true;
        reading.resolve();
        await release.promise;
      }
    };
    const drained = (async (): Promise<string[]> => {
      const yielded: string[] = [];
      for await (const archive of port.archiveIndexes(ALPHA_ROOT)) {
        yielded.push(archive.archivePath);
      }
      return yielded;
    })();
    const waiting = await Promise.race([reading.promise.then(() => true), drained.then(() => false)]);
    assert.ok(waiting, 'setup: the listing ended without reading a zip');
    cancel.cancelled = true;
    const mark = r.kit.files.calls.length;
    release.resolve();
    const yielded = await drained;
    const started = r.kit.files.calls
      .slice(mark)
      .filter((call) => call.op === 'read' || call.op === 'readSmall' || call.op === 'fstat' || call.op === 'openRead' || call.op === 'stamp')
      .map((call) => `${call.op} ${call.path}`);
    assert.deepEqual(started, [], 'a read started after the cancel');
    assert.deepEqual(yielded, [], 'the listing yielded a zip after the cancel');
    // The zip whose read was held is closed all the same: a cancel never leaks a handle.
    const closed = r.kit.files.calls.slice(mark).filter((call) => call.op === 'close' && call.path.startsWith(`${ALPHA_ROOT}/history-`));
    assert.equal(closed.length, 1, 'the held zip was not closed after the cancel');
  });
});

describe('HistoryCore census: folders as the volume names them (HK-68)', () => {
  /** A rig with archives on and the volume of every root answering `rules`. */
  function onVolume(rules: VolumeRules): ArchiveRig {
    return rig({ archive: { volumeOf: () => Promise.resolve(rules) } });
  }

  it('HK-68: counts a plain version in Src and an archived one in src as one file on a case-folding volume', async () => {
    const r = onVolume({ foldsCase: true, foldsUnicode: false });
    r.disk.writeOutside(`${ALPHA_ROOT}/Src/main_${T1}.ts`, 'plain');
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    const alpha = ownerOf(await count(r.core), 'alpha');
    assert.equal(alpha.versions, 2, 'setup: both versions were counted');
    assert.equal(alpha.files, 1);
  });

  it('HK-68: counts NFD and NFC spellings of one folder as one file on a Unicode-folding volume', async () => {
    const nfd = 'café'.normalize('NFD');
    const nfc = 'café'.normalize('NFC');
    assert.notEqual(nfd, nfc, 'setup: the two spellings are different strings');
    const r = onVolume({ foldsCase: false, foldsUnicode: true });
    r.disk.writeOutside(`${ALPHA_ROOT}/${nfd}/menu_${T1}.md`, 'plain');
    plantZip(r, NOVEMBER, [`${nfc}/menu_${T2}.md`]);
    const alpha = ownerOf(await count(r.core), 'alpha');
    assert.equal(alpha.versions, 2, 'setup: both versions were counted');
    assert.equal(alpha.files, 1);
  });

  it('HK-68: keeps Src and src two files on a case-sensitive volume', async () => {
    const r = onVolume({ foldsCase: false, foldsUnicode: false });
    r.disk.writeOutside(`${ALPHA_ROOT}/Src/main_${T1}.ts`, 'plain');
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    assert.equal(ownerOf(await count(r.core), 'alpha').files, 2);
  });

  it('HK-68: never folds file names: A.txt and a.txt stay two files on a folding volume', async () => {
    const r = onVolume({ foldsCase: true, foldsUnicode: true });
    r.disk.writeOutside(`${ALPHA_ROOT}/src/A_${T1}.txt`, 'plain');
    plantZip(r, NOVEMBER, [`src/a_${T2}.txt`]);
    assert.equal(ownerOf(await count(r.core), 'alpha').files, 2);
  });
});

describe('HistoryCore census: zips it could not read (HK-72)', () => {
  it('HK-72: counts a zip whose open is denied as unreadable, with none of its entries', async () => {
    const r = rig({ archive: {} });
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    r.kit.files.failWhere('openRead', (call) => call.path === NOVEMBER, portError('EACCES', 'open', NOVEMBER));
    const result = await count(r.core);
    assert.equal(result.zipsUnreadable, 1);
    assert.equal(result.total.zippedVersions, 0);
  });

  it('HK-72: does not count a zip whose open is denied as needing repair', async () => {
    const r = rig({ archive: {} });
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    r.kit.files.failWhere('openRead', (call) => call.path === NOVEMBER, portError('EACCES', 'open', NOVEMBER));
    assert.equal((await count(r.core)).zipsNeedingRepair, 0);
  });

  it('HK-72: counts a torn zip, its directory cut short, as needing repair and not as unreadable', async () => {
    const r = rig({ archive: {} });
    r.disk.writeOutside(NOVEMBER, tornZipBytes([{ name: `src/main_${T2}.ts`, data: 'torn' }]));
    const result = await count(r.core);
    assert.deepEqual([result.zipsNeedingRepair, result.zipsUnreadable], [1, 0]);
  });

  it('HK-72: counts a zip whose central directory is corrupt as needing repair and not as unreadable', async () => {
    const r = rig({ archive: {} });
    const layout = zipLayout([{ name: `src/main_${T2}.ts`, data: 'whole' }]);
    const bytes = Uint8Array.from(layout.bytes);
    // The first byte of the directory record's signature: the end record still points at a directory that isn't one.
    bytes[layout.directoryOffset] = 0;
    r.disk.writeOutside(NOVEMBER, bytes);
    const result = await count(r.core);
    assert.deepEqual([result.zipsNeedingRepair, result.zipsUnreadable], [1, 0]);
  });

  // A whole zip the reader won't take in because its directory is over the read caps: nothing says it is damaged.
  for (const [label, tunables] of [
    ['more records than readMaxEntries', { readMaxEntries: 1 }],
    ['a directory over readMaxDirectoryBytes', { readMaxDirectoryBytes: 40 }],
  ] as const) {
    it(`HK-72: counts a valid zip with ${label} as unreadable, not as needing repair`, async () => {
      const r = rig({ archive: { tunables } });
      plantZip(r, NOVEMBER, [`src/main_${T2}.ts`, `src/other_${T2}.ts`]);
      const result = await count(r.core);
      assert.deepEqual([result.zipsNeedingRepair, result.zipsUnreadable], [0, 1]);
    });
  }

  it('HK-72: counts a zip that was read as neither unreadable nor needing repair', async () => {
    const r = rig({ archive: {} });
    plantZip(r, NOVEMBER, [`src/main_${T2}.ts`]);
    const result = await count(r.core);
    assert.deepEqual([result.zipsNeedingRepair, result.zipsUnreadable, result.total.zippedVersions], [0, 0, 1]);
  });
});
