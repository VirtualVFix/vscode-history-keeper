// HK-84 and HK-64: the background size measure only reads. It reads archives lock-free and never repairs, locks or
// writes one, even when it is called off part way; an archive it can't read makes the measure incomplete (not zero), and
// the trim queued behind it reads, and may repair, in the write queue. On the plain and the archive side it reads through
// guards of its own: starting, ending or calling off a scan neither clears, seeds nor reads the path decisions of the
// store's guards, or those of another scan.
import * as assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { GuardedArchiveFiles } from '../../../src/core/storage/archiveBoundary';
import { BoundaryFileSystem } from '../../../src/core/storage/boundary';
import { tornZipBytes, type ZipItem } from '../archive/lockTestKit';
import { ARCHIVE_WRITE_OPS, portError, type ArchiveCall } from './fakeArchiveFiles';
import { harness, stamp, type ArchiveHarness } from './helpers';
import { settleLonger } from './intakeFakes';
import { NOVEMBER, ROOT, SRC, holdFirstLook, limited, mainAt, noise, save, seed, untilHeld } from './sizeKit';

const BETA_ROOT = '/w/beta/.history';
const BETA_SRC = '/w/beta/src/main.ts';
const M1 = stamp(2026, 12, 1, 10);

/** November's zip: two versions of main.ts, 1500 raw bytes each. */
const NOVEMBER_ITEMS: readonly ZipItem[] = [
  { name: 'src/main_20261110100000.ts', data: noise(41, 1500) },
  { name: 'src/main_20261120100000.ts', data: noise(42, 1500) },
];

/** Turns of the event loop a measure over the fake disk needs to end, with room to spare. */
const SETTLE = 300;

/**
 * main.ts at M1 (1000 bytes) and November's zip in alpha's root, archives off, under a 4000-byte limit: with the zip
 * counted, a save of 1000 bytes takes the project over the limit; without it, the project stays under.
 */
function alphaWithZip(limitBytes = 4000): ArchiveHarness {
  const h = harness({ settings: limited(limitBytes, 'oldestVersions', { storageArchive: 'off' }), archive: true });
  h.archive.plant(NOVEMBER, NOVEMBER_ITEMS);
  seed(h, mainAt(M1));
  return h;
}

/** The archive port calls that change something next to alpha's archives (a lock, a temp file, the archive itself). */
function archiveWritesInRoot(h: ArchiveHarness): ArchiveCall[] {
  return h.archive.files.callsOf(...ARCHIVE_WRITE_OPS).filter((call) => call.path.startsWith(`${ROOT}/`) || (call.to ?? '').startsWith(`${ROOT}/`));
}

/** Holds the first archive port call on `archivePath` from now on until `open` is called. */
function holdFirstArchiveCall(h: ArchiveHarness, archivePath: string): { readonly held: () => number; open(): void } {
  let held = 0;
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = h.archive.files.before;
  h.archive.files.before = async (call) => {
    if (call.path === archivePath && held === 0) {
      held += 1;
      await opened;
    }
    await previous?.(call);
  };
  return { held: () => held, open: () => release() };
}

describe('HistoryCore: the background size measure and a damaged zip (HK-84)', () => {
  it('makes no lock or write call on the archives while it reads a damaged zip', async () => {
    const h = alphaWithZip();
    await save(h, SRC);
    // Before the measure starts (it waits one turn): the zip tears, and a save in beta holds the write queue, so the trim
    // the measure may queue can't run until the queue goes on.
    h.fs.writeOutside(NOVEMBER, tornZipBytes(NOVEMBER_ITEMS));
    h.archive.files.clearCalls();
    const betaHeld = holdFirstLook(h.fs, `${BETA_ROOT}/src`);
    const betaSaving = save(h, BETA_SRC);
    try {
      await untilHeld(betaHeld, 'the save in beta holding the write queue');
      await settleLonger(SETTLE);
      assert.deepEqual(archiveWritesInRoot(h), []);
    } finally {
      betaHeld.open();
      await betaSaving;
      await h.core.whenIdle();
    }
  });

  it('makes no lock or write call on the archives when it is called off while it reads a damaged zip', async () => {
    const h = alphaWithZip();
    await save(h, SRC);
    h.fs.writeOutside(NOVEMBER, tornZipBytes(NOVEMBER_ITEMS));
    h.archive.files.clearCalls();
    const read = holdFirstArchiveCall(h, NOVEMBER);
    try {
      await untilHeld(read, 'the measure reaching the damaged zip');
      h.core.dispose();
    } finally {
      read.open();
      await settleLonger(SETTLE);
    }
    assert.deepEqual(archiveWritesInRoot(h), []);
  });

  it('counts an unreadable zip as unknown, not as zero: the queued trim reads it and trims', async () => {
    const h = alphaWithZip();
    await save(h, SRC);
    // The measure's first look at the zip fails with EIO, once; the zip itself is whole. Writing its bytes again gives it a
    // new stamp, so the measure can't answer from what the save read.
    const bytes = h.fs.bytes(NOVEMBER);
    assert.ok(bytes !== undefined, 'setup: no zip');
    h.fs.writeOutside(NOVEMBER, bytes);
    let failed = false;
    h.archive.files.before = (call) => {
      if (!failed && call.path === NOVEMBER && (call.op === 'stamp' || call.op === 'openRead')) {
        failed = true;
        throw portError('EIO', call.op, call.path);
      }
    };
    await h.core.whenIdle();
    assert.equal(failed, true, 'setup: the measure never looked at the zip');
    assert.equal(h.trims.length, 1, `infos: ${JSON.stringify(h.log.infos)}, warnings: ${JSON.stringify(h.log.warnings)}`);
  });

  it('repairs a damaged zip in the queued trim and trims the project (control)', async () => {
    const h = alphaWithZip();
    await save(h, SRC);
    h.fs.writeOutside(NOVEMBER, tornZipBytes(NOVEMBER_ITEMS));
    await h.core.whenIdle();
    assert.equal(h.trims.length, 1, `warnings: ${JSON.stringify(h.log.warnings)}`);
    assert.ok((await h.archive.names(NOVEMBER)) !== undefined || !h.fs.isFile(NOVEMBER), 'the zip is still damaged');
  });
});

// HK-64: the guards the scans read through, told apart by instance.

/** A method as the prototypes hold it. */
type Method = (this: object, ...args: unknown[]) => unknown;

function isMethod(value: unknown): value is Method {
  return typeof value === 'function';
}

/** The guard methods that reach the port they wrap: the file guard's, then the archive guard's. */
const FILE_GUARD_METHODS = ['stat', 'readFile', 'readFileUpTo', 'writeFile', 'rename', 'deleteFile', 'deleteEmptyFolder', 'readDirectory', 'createDirectory', 'realPath', 'syncFile', 'syncFolder', 'linkNew', 'createNew'];
const ARCHIVE_GUARD_METHODS = ['openRead', 'openWrite', 'createExclusive', 'stamp', 'readSmall', 'rename', 'link', 'unlink', 'touch', 'list', 'syncFolder'];
/** The archive port's handle operations: they run after the guard's call returned, so no guard is on their stack. */
const HANDLE_OPS: ReadonlySet<string> = new Set(['read', 'write', 'truncate', 'sync', 'fstat', 'close']);

/** One call that reached the fake disk or the fake archive port, and the guard instance whose method made it, if any. */
interface GuardedCall {
  readonly side: 'file' | 'archive';
  readonly op: string;
  readonly path: string;
  readonly guard: object | undefined;
}

/**
 * Instruments every file guard and archive guard, the store's and any a scan makes: each `begin()` is counted per
 * instance, and each call that reaches the fake disk or the archive port is recorded with the guard whose method made it
 * (an async context set around every guard method). `restore` puts the prototypes back.
 */
class GuardSpy {
  readonly begins = new Map<object, number>();
  readonly calls: GuardedCall[] = [];
  private readonly context = new AsyncLocalStorage<object>();
  private readonly restores: (() => void)[] = [];

  constructor(h: ArchiveHarness) {
    for (const [prototype, methods] of [
      [BoundaryFileSystem.prototype, FILE_GUARD_METHODS],
      [GuardedArchiveFiles.prototype, ARCHIVE_GUARD_METHODS],
    ] as const) {
      this.wrap(prototype, methods);
      this.countBegins(prototype);
    }
    const fs = h.fs;
    const readDirectory = fs.readDirectory.bind(fs);
    fs.readDirectory = (folderPath) => {
      this.record('file', 'readDirectory', folderPath);
      return readDirectory(folderPath);
    };
    const stat = fs.stat.bind(fs);
    fs.stat = (filePath) => {
      this.record('file', 'stat', filePath);
      return stat(filePath);
    };
    const realPath = fs.realPath.bind(fs);
    fs.realPath = (somePath) => {
      this.record('file', 'realPath', somePath);
      return realPath(somePath);
    };
    const previous = h.archive.files.before;
    h.archive.files.before = async (call) => {
      if (!HANDLE_OPS.has(call.op)) {
        this.record('archive', call.op, call.path);
      }
      await previous?.(call);
    };
  }

  /** The instances `begin()` was called on since `mark`, with how often. */
  begunSince(mark: ReadonlyMap<object, number>): Map<object, number> {
    const begun = new Map<object, number>();
    for (const [guard, count] of this.begins) {
      const more = count - (mark.get(guard) ?? 0);
      if (more > 0) {
        begun.set(guard, more);
      }
    }
    return begun;
  }

  /** A copy of the `begin()` counts now. */
  beginMark(): Map<object, number> {
    return new Map(this.begins);
  }

  restore(): void {
    this.restores.splice(0).forEach((restore) => restore());
  }

  private record(side: 'file' | 'archive', op: string, path: string): void {
    this.calls.push({ side, op, path, guard: this.context.getStore() });
  }

  private wrap(prototype: object, methods: readonly string[]): void {
    const context = this.context;
    for (const name of methods) {
      const original: unknown = Reflect.get(prototype, name);
      if (!isMethod(original)) {
        continue;
      }
      Reflect.set(prototype, name, function (this: object, ...args: unknown[]): unknown {
        return context.run(this, () => original.apply(this, args));
      });
      this.restores.push(() => Reflect.set(prototype, name, original));
    }
  }

  private countBegins(prototype: object): void {
    const original: unknown = Reflect.get(prototype, 'begin');
    if (!isMethod(original)) {
      return;
    }
    const begins = this.begins;
    Reflect.set(prototype, 'begin', function (this: object, ...args: unknown[]): unknown {
      begins.set(this, (begins.get(this) ?? 0) + 1);
      return original.apply(this, args);
    });
    this.restores.push(() => Reflect.set(prototype, 'begin', original));
  }
}

/** Runs `body` with every guard instrumented, and puts the prototypes back whatever happens. */
async function withGuardSpy(h: ArchiveHarness, body: (spy: GuardSpy) => Promise<void>): Promise<void> {
  const spy = new GuardSpy(h);
  try {
    await body(spy);
  } finally {
    spy.restore();
  }
}

/** The guards the store's own operations use: the ones a save `begin()`s (the file guard and the archive guard). */
async function storeGuardsOfSave(h: ArchiveHarness, spy: GuardSpy, sourcePath = SRC): Promise<Set<object>> {
  const mark = spy.beginMark();
  await save(h, sourcePath);
  const begun = new Set(spy.begunSince(mark).keys());
  assert.ok(begun.size > 0, "setup: the save began none of the store's guards");
  return begun;
}

/** The calls from index `from` on whose path is in `root`. */
function callsIn(spy: GuardSpy, from: number, root: string, side: 'file' | 'archive'): GuardedCall[] {
  return spy.calls.slice(from).filter((call) => call.side === side && (call.path === root || call.path.startsWith(`${root}/`)));
}

/** alpha with November's zip and a limit far over it: the first save's scan ends under the limit, with no trim. */
function alphaUnderLimit(): ArchiveHarness {
  return alphaWithZip(10 * 1024 * 1024);
}

describe('HistoryCore: the guards a background size scan reads through (HK-64)', () => {
  it("calls begin() on neither of the store's guards from its start to its end", async () => {
    const h = alphaUnderLimit();
    await withGuardSpy(h, async (spy) => {
      const store = await storeGuardsOfSave(h, spy);
      const mark = spy.beginMark();
      await h.core.whenIdle();
      const begun = [...spy.begunSince(mark).keys()].filter((guard) => store.has(guard));
      assert.equal(begun.length, 0, "the scan began the store's guards");
    });
  });

  it("lists, stats and resolves alpha's plain files through a file guard of its own, never the store's", async () => {
    const h = alphaUnderLimit();
    await withGuardSpy(h, async (spy) => {
      const store = await storeGuardsOfSave(h, spy);
      const from = spy.calls.length;
      await h.core.whenIdle();
      const calls = callsIn(spy, from, ROOT, 'file');
      assert.ok(calls.some((call) => call.op === 'readDirectory'), 'setup: the scan listed nothing in the root');
      assert.deepEqual(
        calls.filter((call) => call.guard === undefined || store.has(call.guard)).map((call) => `${call.op} ${call.path}${call.guard === undefined ? ' (no guard)' : " (the store's guard)"}`),
        [],
      );
    });
  });

  it("reads alpha's zip through an archive guard of its own, never the store's", async () => {
    const h = alphaUnderLimit();
    await withGuardSpy(h, async (spy) => {
      const store = await storeGuardsOfSave(h, spy);
      const from = spy.calls.length;
      await h.core.whenIdle();
      const calls = callsIn(spy, from, ROOT, 'archive');
      assert.ok(calls.some((call) => call.path === NOVEMBER), 'setup: the scan never read the zip');
      assert.deepEqual(
        calls.filter((call) => call.guard === undefined || store.has(call.guard)).map((call) => `${call.op} ${call.path}${call.guard === undefined ? ' (no guard)' : " (the store's guard)"}`),
        [],
      );
    });
  });

  it('shares no guard between two scans in flight at once, one per project', async () => {
    const h = alphaUnderLimit();
    seed(h, `${BETA_ROOT}/src/main_${M1}.ts`);
    await withGuardSpy(h, async (spy) => {
      const store = await storeGuardsOfSave(h, spy);
      // Each gate goes up once its save returned (a save lists its root too) and before its scan starts.
      const alphaScan = holdFirstLook(h.fs, ROOT);
      let betaScan: { readonly held: () => number; open(): void } | undefined;
      try {
        await untilHeld(alphaScan, "alpha's scan reaching its root");
        await save(h, BETA_SRC);
        betaScan = holdFirstLook(h.fs, BETA_ROOT);
        await untilHeld(betaScan, "beta's scan reaching its root");
      } finally {
        alphaScan.open();
        betaScan?.open();
      }
      const from = spy.calls.length;
      await h.core.whenIdle();
      const guardsOf = (root: string): Set<object | undefined> => new Set([...callsIn(spy, from, root, 'file'), ...callsIn(spy, from, root, 'archive')].map((call) => call.guard));
      const alpha = guardsOf(ROOT);
      const beta = guardsOf(BETA_ROOT);
      assert.ok(alpha.size > 0 && beta.size > 0, 'setup: a scan read nothing after its root was let go');
      const shared = [...alpha].filter((guard) => guard !== undefined && beta.has(guard));
      assert.equal(shared.length, 0, `the two scans read through ${shared.length} shared guard(s)`);
      assert.equal([...alpha, ...beta].filter((guard) => guard !== undefined && store.has(guard)).length, 0, "a scan read through the store's guards");
    });
  });

  it("calls begin() on neither of the store's guards and reads nothing through them when it is called off part way", async () => {
    const h = alphaUnderLimit();
    await withGuardSpy(h, async (spy) => {
      const store = await storeGuardsOfSave(h, spy);
      const mark = spy.beginMark();
      const from = spy.calls.length;
      const scan = holdFirstLook(h.fs, ROOT);
      try {
        await untilHeld(scan, 'the scan reaching its root');
        h.core.dispose();
      } finally {
        scan.open();
        await settleLonger(SETTLE);
      }
      const begun = [...spy.begunSince(mark).keys()].filter((guard) => store.has(guard));
      const through = spy.calls.slice(from).filter((call) => call.guard !== undefined && store.has(call.guard));
      assert.deepEqual({ begun: begun.length, readThroughStore: through.length }, { begun: 0, readThroughStore: 0 });
    });
  });
});
