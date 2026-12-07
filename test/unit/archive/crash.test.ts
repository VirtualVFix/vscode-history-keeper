// Crash safety of the writer, byte by byte: each operation runs once on MemoryArchiveFiles, then the file is rebuilt as
// a crash would leave it at every step of the journal (`crashState`). Each state must read as the old or the new
// archive, or read as broken and recover to the old entries plus some of the new ones: only entries being written may
// be missing, nothing else is lost, no entry ever has wrong bytes, and an entry whose dead marker is on disk never
// comes back. A rewrite never touches the archive's own file before its rename.
import * as assert from 'node:assert/strict';
import type { NewEntry } from '../../../src/core/archive/format';
import { tempPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import { readArchive, type ParsedArchive } from '../../../src/core/archive/reader';
import { appendEntries, dropEntries, recoverArchive, rewriteArchive, type OnExisting } from '../../../src/core/archive/writer';
import { MemoryArchiveFiles, crashState, crashSteps, type JournalEntry } from './memoryFiles';
import {
  ARCHIVE,
  CAPS,
  assertBytes,
  contents,
  entry,
  entryBytes,
  entryOf,
  expected,
  isDeadAt,
  noise,
  openEntries,
  repeated,
  reread,
  sameBytes,
  writeHarness,
  type OpenHarness,
  type WriteHarness,
} from './writerHelpers';

const A = entry('src/a_20261207100000.ts', repeated('export const a = 1;\n', 10));
const B = entry('src/b_20261207100100.ts', noise(60, 2));
const C = entry('docs/c_20261207100200.md', '# C\n');
const D = entry('src/d_20261207100300.ts', repeated('const d = 4;\n', 8));
const VERSION = entry('src/v_20261207103000.ts', repeated('let v = 1;\n', 6));
const SIDECAR = entry('src/v_20261207103000.ts.json', '{"kind":"checkpoint"}');

/** One operation's run: the file before it, its journal, and what each name may hold in a crash state. */
interface Scenario {
  readonly label: string;
  readonly before: Uint8Array;
  readonly journal: readonly JournalEntry[];
  readonly ino: bigint;
  /** Name to bytes before the operation. */
  readonly old: ReadonlyMap<string, Uint8Array>;
  /** Name to bytes after it. */
  readonly next: ReadonlyMap<string, Uint8Array>;
  /** Names the operation writes: in a recovered state they may be missing, and in a read state unreadable. */
  readonly writing: ReadonlySet<string>;
  /** Names it drops, with the offset of their old local header. */
  readonly dropping: ReadonlyMap<string, number>;
  /** Names it replaces, with the offset of their old local header. */
  readonly replacing: ReadonlyMap<string, number>;
}

/** Name to bytes of entries. */
function mapOf(entries: readonly NewEntry[]): Map<string, Uint8Array> {
  return new Map(entries.map((e) => [e.name, e.data]));
}

/** Runs `operation` on an archive of `base` and records what a crash test needs. */
async function record(
  label: string,
  base: readonly NewEntry[],
  operation: (h: OpenHarness) => Promise<void>,
  next: ReadonlyMap<string, Uint8Array>,
  writing: readonly string[],
  dropped: readonly string[] = [],
): Promise<Scenario> {
  const h = await openEntries(base);
  const before = h.files.get(ARCHIVE);
  assert.ok(before !== undefined);
  const ino = (await h.handle.stamp()).ino;
  const mark = h.files.journal.length;
  const replaced = writing.filter((name) => base.some((e) => e.name === name));
  const offsets = (names: readonly string[]): Map<string, number> => new Map(names.map((n) => [n, entryOf(h.archive, n).offset]));
  await operation(h);
  const journal = h.files.journal.slice(mark);
  assertBytes(crashState(before, journal, ino, Infinity), h.files.get(ARCHIVE) ?? new Uint8Array(0), `${label}: the journal replays to the file`);
  assert.deepEqual(await contents(h.files), Object.fromEntries([...next].map(([n, b]) => [n, Buffer.from(b).toString('hex')])), `${label}: final contents`);
  return {
    label,
    before,
    journal,
    ino,
    old: mapOf(base),
    next,
    writing: new Set(writing),
    dropping: offsets(dropped),
    replacing: offsets(replaced),
  };
}

/** An append of `items` onto an archive of `base`. */
function appendScenario(label: string, base: readonly NewEntry[], items: readonly NewEntry[], onExisting: OnExisting): Promise<Scenario> {
  const next = mapOf(base);
  for (const item of items) {
    next.set(item.name, item.data);
  }
  return record(
    label,
    base,
    async (h) => {
      await appendEntries(h.ctx, h.archive, items, onExisting);
    },
    next,
    items.map((i) => i.name),
  );
}

/** A drop of `names` from an archive of `base`. */
function dropScenario(label: string, base: readonly NewEntry[], names: readonly string[]): Promise<Scenario> {
  const next = mapOf(base.filter((e) => !names.includes(e.name)));
  return record(
    label,
    base,
    async (h) => {
      await dropEntries(h.ctx, h.archive, names);
    },
    next,
    [],
    names,
  );
}

/** A harness on a fresh file holding `bytes`. */
async function onBytes(bytes: Uint8Array): Promise<WriteHarness> {
  const files = new MemoryArchiveFiles();
  files.put(ARCHIVE, bytes);
  return writeHarness(files);
}

/** Whether a name set is exactly the keys of a map. */
function sameNames(names: readonly string[], map: ReadonlyMap<string, Uint8Array>): boolean {
  return names.length === map.size && names.every((n) => map.has(n));
}

/** The archive a crash state gives: read as it is, or recovered when it reads as broken. */
async function openState(state: Uint8Array, forceRecovery: boolean): Promise<{ how: 'read' | 'recovered'; archive: ParsedArchive; live: Map<string, Uint8Array | undefined> }> {
  const h = await onBytes(state);
  let archive: ParsedArchive | undefined;
  if (!forceRecovery) {
    try {
      archive = await readArchive(h.handle, CAPS);
    } catch (error) {
      if (!(error instanceof ArchiveError) || error.kind !== 'broken') {
        throw error;
      }
    }
  }
  if (archive !== undefined) {
    return { how: 'read', archive, live: await entryBytes(h.handle, archive) };
  }
  const recovered = (await recoverArchive(h.ctx)).archive;
  const disk = await reread(h.files);
  assert.deepEqual(
    disk.entries.map((e) => e.name),
    recovered.entries.map((e) => e.name),
    'the recovered archive reads back as returned',
  );
  return { how: 'recovered', archive: recovered, live: await entryBytes(h.handle, recovered) };
}

/** Checks the rules every state must keep, read or recovered. */
function checkEntries(s: Scenario, state: Uint8Array, how: 'read' | 'recovered', live: ReadonlyMap<string, Uint8Array | undefined>, where: string): void {
  for (const [name, bytes] of live) {
    assert.ok(s.old.has(name) || s.next.has(name), `${where}: an entry nobody wrote: ${name}`);
    if (bytes === undefined) {
      assert.ok(how === 'read' && s.writing.has(name), `${where}: ${name} is unreadable`);
      continue;
    }
    assert.ok(sameBytes(bytes, s.old.get(name)) || sameBytes(bytes, s.next.get(name)), `${where}: wrong bytes for ${name}`);
  }
  for (const [name, bytes] of s.old) {
    if (!s.writing.has(name) && !s.dropping.has(name)) {
      assert.ok(sameBytes(live.get(name), bytes), `${where}: lost ${name}`);
    }
  }
  for (const [name, offset] of s.dropping) {
    if (isDeadAt(state, offset)) {
      assert.ok(!live.has(name), `${where}: ${name} came back after its dead marker was written`);
    }
  }
  for (const [name, offset] of s.replacing) {
    const bytes = live.get(name);
    if (isDeadAt(state, offset) && bytes !== undefined) {
      assert.ok(sameBytes(bytes, s.next.get(name)), `${where}: the old ${name} came back after its dead marker was written`);
    }
  }
}

/** Opens the state after `k` crash steps and checks it. */
async function checkStep(s: Scenario, k: number, steps: number): Promise<void> {
  const state = crashState(s.before, s.journal, s.ino, k);
  const { how, live } = await openState(state, false);
  const where = `${s.label}, crash after step ${k} of ${steps} (${how})`;
  checkEntries(s, state, how, live, where);
  if (how === 'read') {
    const names = [...live.keys()];
    assert.ok(sameNames(names, s.old) || sameNames(names, s.next), `${where}: lists neither the old nor the new names: ${names.join(', ')}`);
  }
}

/** The journal entries fully done when a crash cuts inode `ino`'s changes after `k` steps (as `crashState` counts). */
function journalBefore(journal: readonly JournalEntry[], ino: bigint, k: number): JournalEntry[] {
  let budget = k;
  for (let i = 0; i < journal.length; i += 1) {
    const e = journal[i];
    if (e === undefined || e.ino !== ino || e.kind === 'sync') {
      continue;
    }
    const size = e.kind === 'write' ? e.data.length : 1;
    if (budget < size) {
      return journal.slice(0, i);
    }
    budget -= size;
  }
  return [...journal];
}

/** Checks every crash step of a scenario; the first reads as old, the last as new. */
async function crashEverywhere(s: Scenario): Promise<void> {
  const steps = crashSteps(s.journal, s.ino);
  assert.ok(steps > 0, `${s.label}: the operation wrote something`);
  for (let k = 0; k <= steps; k += 1) {
    await checkStep(s, k, steps);
  }
  const first = await openState(crashState(s.before, s.journal, s.ino, 0), false);
  assert.equal(first.how, 'read');
  assert.ok([...s.old].every(([n, b]) => sameBytes(first.live.get(n), b)) && first.live.size === s.old.size, `${s.label}: step 0 is the old archive`);
  const last = await openState(crashState(s.before, s.journal, s.ino, steps), false);
  assert.equal(last.how, 'read');
  assert.ok([...s.next].every(([n, b]) => sameBytes(last.live.get(n), b)) && last.live.size === s.next.size, `${s.label}: the last step is the new archive`);
}

/** Forces a recovery at every crash step and checks the entries it gives. `keepAll`: every untouched entry must survive. */
async function recoverEverywhere(s: Scenario, keepAll: boolean): Promise<void> {
  const steps = crashSteps(s.journal, s.ino);
  for (let k = 0; k <= steps; k += 1) {
    const state = crashState(s.before, s.journal, s.ino, k);
    const { live } = await openState(state, true);
    const where = `${s.label}, recovery after step ${k} of ${steps}`;
    if (keepAll) {
      checkEntries(s, state, 'recovered', live, where);
      continue;
    }
    for (const [name, bytes] of live) {
      assert.ok(bytes !== undefined && (sameBytes(bytes, s.old.get(name)) || sameBytes(bytes, s.next.get(name))), `${where}: wrong bytes for ${name}`);
    }
    for (const [name, offset] of s.dropping) {
      if (isDeadAt(state, offset)) {
        assert.ok(!live.has(name), `${where}: ${name} came back after its dead marker was written`);
      }
    }
  }
}

describe('archive writer: crash at every byte of an append', function () {
  this.timeout(60000);

  it('reads as old or new, or recovers the old entries plus at most the new one, for an append of one entry', async () => {
    await crashEverywhere(await appendScenario('append of one entry', [A, B, C], [D], 'fail'));
  });

  it('reads as old or new, or recovers the old entries plus at most the new ones, for a version and its sidecar', async () => {
    await crashEverywhere(await appendScenario('append of a version and its sidecar', [A, B, C], [VERSION, SIDECAR], 'replace'));
  });

  it('never loses an old entry when the first entry of the archive is dead', async () => {
    const h = await openEntries([A, B, C], { dead: new Set([A.name]) });
    const before = h.files.get(ARCHIVE);
    assert.ok(before !== undefined);
    const ino = (await h.handle.stamp()).ino;
    await appendEntries(h.ctx, h.archive, [D], 'fail');
    const s: Scenario = {
      label: 'append after a dead first entry',
      before,
      journal: h.files.journal,
      ino,
      old: mapOf([B, C]),
      next: mapOf([B, C, D]),
      writing: new Set([D.name]),
      dropping: new Map([[A.name, 0]]),
      replacing: new Map(),
    };
    await crashEverywhere(s);
  });
});

describe('archive writer: crash at every byte of a replace', function () {
  this.timeout(60000);

  it('reads as old or new, or recovers, for a tail replace with a shorter entry', async () => {
    await crashEverywhere(await appendScenario('tail replace, shorter', [A, B, C], [entry(C.name, '#\n')], 'replace'));
  });

  it('reads as old or new, or recovers, for a tail replace with a longer entry', async () => {
    await crashEverywhere(await appendScenario('tail replace, longer', [A, B, C], [entry(C.name, noise(80, 7))], 'replace'));
  });

  it('reads as old or new, or recovers, for a tail replace of a version and its sidecar', async () => {
    const items = [entry(VERSION.name, repeated('let v = 2;\n', 6)), entry(SIDECAR.name, '{"kind":"save"}')];
    await crashEverywhere(await appendScenario('tail replace of two', [A, B, VERSION, SIDECAR], items, 'replace'));
  });

  it('reads as old or new, or recovers, for a replace in the middle', async () => {
    await crashEverywhere(await appendScenario('middle replace', [A, B, C], [entry(B.name, noise(50, 9))], 'replace'));
  });

  // Needs recovery to read a dead marker cut after its third byte (`50 4B DE 04`) as dead.
  it('keeps every entry not being replaced through a recovery at any crash point of a replace in the middle', async () => {
    await recoverEverywhere(await appendScenario('middle replace', [A, B, C], [entry(B.name, noise(50, 9))], 'replace'), true);
  });
});

describe('archive writer: crash at every byte of a drop', function () {
  this.timeout(60000);

  it('reads as old or new, or recovers, for a drop in the middle', async () => {
    await crashEverywhere(await dropScenario('drop in the middle', [A, B, C, D], [B.name]));
  });

  it('reads as old or new, or recovers, for a drop of the first and a middle entry', async () => {
    await crashEverywhere(await dropScenario('drop of two', [A, B, C, D], [A.name, C.name]));
  });

  it('reads as old or new, or recovers, for a drop of every entry', async () => {
    await crashEverywhere(await dropScenario('drop of all', [A, B, C], [A.name, B.name, C.name]));
  });

  it('never brings back a dropped entry whose dead marker was written, through a recovery at any crash point', async () => {
    await recoverEverywhere(await dropScenario('drop of two after the first', [A, B, C, D], [B.name, D.name]), false);
  });

  // Needs recovery to read a dead marker cut after its third byte (`50 4B DE 04`) as dead, at offset 0 too.
  it('keeps every entry that was not dropped through a recovery at any crash point', async () => {
    await recoverEverywhere(await dropScenario('drop of two', [A, B, C, D], [A.name, C.name]), true);
  });
});

describe('archive writer: crash during a rewrite', function () {
  this.timeout(60000);
  const plan = { drop: [B.name], rename: new Map([[C.name, 'docs/c.md']]), add: [D] };

  it('leaves the old archive at its path at every step before the rename', async () => {
    const h = await openEntries([A, B, C]);
    const old = h.files.get(ARCHIVE);
    const oldIno = (await h.files.stamp(ARCHIVE))?.ino;
    const seen: { op: string; whole: boolean }[] = [];
    let renamed = false;
    h.files.before = async (op) => {
      if (renamed) {
        return;
      }
      // `before` runs ahead of the operation, so the rename itself still sees the old archive.
      seen.push({ op, whole: sameBytes(h.files.get(ARCHIVE), old) && h.files.has(ARCHIVE) });
      renamed = op === 'rename';
    };
    await rewriteArchive(h.ctx, h.archive, plan);
    h.files.before = undefined;
    assert.ok(renamed, 'the rewrite renames');
    assert.deepEqual(
      seen.filter((s) => !s.whole).map((s) => s.op),
      [],
      'the archive is whole before every step up to the rename',
    );
    assert.equal(crashSteps(h.files.journal, oldIno ?? -1n), 0, "nothing is written to the old archive's file");
    assert.deepEqual(await contents(h.files), expected([A, D, entry('docs/c.md', C.data)]));
  });

  it("reads the old archive after a crash at chosen offsets of the temp file's writes", async () => {
    const h = await openEntries([A, B, C]);
    const old = h.files.get(ARCHIVE);
    assert.ok(old !== undefined);
    const oldIno = (await h.files.stamp(ARCHIVE))?.ino ?? -1n;
    await rewriteArchive(h.ctx, h.archive, plan);
    const temps = new Set(h.tokens.map((t) => tempPathOf(ARCHIVE, t)));
    const tempIno = h.files.journal.find((e) => temps.has(e.path))?.ino;
    const tempSteps = tempIno === undefined ? 0 : crashSteps(h.files.journal, tempIno);
    for (const k of new Set([0, 1, Math.floor(tempSteps / 2), Math.max(0, tempSteps - 1)])) {
      // Until the rename, the archive's name leads to its old file: whatever the journal did to it before the cut.
      const archiveAtCrash = crashState(old, journalBefore(h.files.journal, tempIno ?? -1n, k), oldIno, Infinity);
      const state = await openState(archiveAtCrash, false);
      assert.equal(state.how, 'read', `crash after temp step ${k} of ${tempSteps}`);
      assert.ok(
        [A, B, C].every((e) => sameBytes(state.live.get(e.name), e.data)) && state.live.size === 3,
        `crash after temp step ${k} of ${tempSteps}: the old archive`,
      );
    }
  });
});
