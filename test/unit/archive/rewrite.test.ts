// rewriteArchive: drop, rename and add through a temp file renamed over the archive; records it can't read are copied
// raw; foreign layouts come out in our write subset. Also needsCompaction. Runs on MemoryArchiveFiles; one test runs
// `unzip -t` on the result.
import * as assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { CentralRecord } from '../../../src/core/archive/format';
import { tempPathOf } from '../../../src/core/archive/names';
import type { ArchiveHandle } from '../../../src/core/archive/ports';
import { localSpan, readArchive, type ParsedArchive } from '../../../src/core/archive/reader';
import { needsCompaction, rewriteArchive, type RewritePlan } from '../../../src/core/archive/writer';
import { foreignArchive, type ForeignLayout } from './foreignZip';
import type { MemoryOp } from './memoryFiles';
import {
  ARCHIVE,
  CAPS,
  FOLDER,
  MTIME,
  assertBytes,
  buildArchive,
  builtRecord,
  contents,
  entry,
  entryOf,
  expected,
  fromUtf8,
  indexOfBytes,
  namesOf,
  noise,
  openBytes,
  openEntries,
  rejectsWith,
  repeated,
  reread,
  tunablesWith,
  utf8,
  type BuildOptions,
  type HarnessOptions,
  type OpenHarness,
  type RecordPatch,
} from './writerHelpers';
import { makeTempDir, removeTempDir, requireTool, runTool } from './zipTools';

const A = entry('src/a_20261207100000.ts', repeated('export const a = 1;\n', 20));
const B = entry('src/b_20261207100100.ts', noise(120, 2));
const C = entry('docs/c_20261207100200.md', '# C\n', MTIME + 5000);
const D = entry('src/d_20261207100300.ts', repeated('const d = 4;\n', 15));
const SECRET = entry('private/secret_20261207100500.env', 'API_TOKEN=s3cr3t-0123456789abcdef');

/** Every name the files hold besides the archive. */
function leftovers(h: OpenHarness): string[] {
  return h.files.paths().filter((p) => p !== ARCHIVE);
}

/** The raw compressed bytes of a record, found through its local header. */
async function rawData(handle: ArchiveHandle, archive: ParsedArchive, record: CentralRecord): Promise<Uint8Array> {
  const span = await localSpan(handle, archive, record);
  return handle.read(span.dataOffset, record.compressedSize);
}

/** The record whose raw name is `name`. */
function recordNamed(archive: ParsedArchive, name: string): CentralRecord {
  const record = archive.records.find((r) => fromUtf8(r.rawName) === name);
  assert.ok(record !== undefined, `no record ${name}`);
  return record;
}

describe('archive writer: rewriteArchive content', () => {
  it("removes a dropped entry's data and name from the file", async () => {
    const h = await openEntries([A, SECRET, B]);
    const before = h.files.get(ARCHIVE);
    assert.ok(before !== undefined && indexOfBytes(before, SECRET.data) >= 0, 'the secret is stored, so it can be found');
    await rewriteArchive(h.ctx, h.archive, { drop: [SECRET.name] });
    const after = h.files.get(ARCHIVE);
    assert.ok(after !== undefined);
    assert.equal(indexOfBytes(after, SECRET.data), -1, 'the data is gone');
    assert.equal(indexOfBytes(after, utf8(SECRET.name)), -1, 'the name is gone');
  });

  it('keeps the entries it does not drop with their bytes', async () => {
    const h = await openEntries([A, SECRET, B]);
    await rewriteArchive(h.ctx, h.archive, { drop: [SECRET.name] });
    assert.deepEqual(await contents(h.files), expected([A, B]));
  });

  it("removes a dead entry's bytes and leaves no dead bytes", async () => {
    const h = await openEntries([A, SECRET, B], { dead: new Set([SECRET.name]) });
    assert.ok(h.archive.deadBytes > 0);
    await rewriteArchive(h.ctx, h.archive, {});
    const after = h.files.get(ARCHIVE);
    assert.ok(after !== undefined);
    assert.equal(indexOfBytes(after, SECRET.data), -1);
    const disk = await reread(h.files);
    assert.equal(disk.deadBytes, 0);
    assert.equal(disk.appendable, true);
    assert.deepEqual(await contents(h.files), expected([A, B]));
  });

  it('gives the renamed entries their new names with the same bytes', async () => {
    const h = await openEntries([A, B, C]);
    await rewriteArchive(h.ctx, h.archive, { rename: new Map([[C.name, 'docs/moved/c_20261207100200.md']]) });
    assert.deepEqual(await contents(h.files), expected([A, B, entry('docs/moved/c_20261207100200.md', C.data)]));
  });

  it("keeps a renamed entry's modification time", async () => {
    const h = await openEntries([A, B, C]);
    await rewriteArchive(h.ctx, h.archive, { rename: new Map([[C.name, 'docs/c2.md']]) });
    assert.equal(entryOf(await reread(h.files), 'docs/c2.md').mtimeMs, C.mtimeMs);
  });

  it('adds new entries after the kept ones', async () => {
    const h = await openEntries([A, B]);
    await rewriteArchive(h.ctx, h.archive, { add: [C, D] });
    assert.deepEqual(await contents(h.files), expected([A, B, C, D]));
    assert.deepEqual(namesOf(await reread(h.files)), [A.name, B.name, C.name, D.name]);
  });

  it('drops, renames and adds in one rewrite', async () => {
    const h = await openEntries([A, SECRET, B]);
    await rewriteArchive(h.ctx, h.archive, { drop: [SECRET.name], rename: new Map([[B.name, 'lib/b.ts']]), add: [D] });
    assert.deepEqual(await contents(h.files), expected([A, entry('lib/b.ts', B.data), D]));
  });

  it('gives an archive in our write subset with no dead bytes, the directory right after the entries', async () => {
    const h = await openEntries([A, B, C], { dead: new Set([B.name]) });
    await rewriteArchive(h.ctx, h.archive, {});
    const disk = await reread(h.files);
    assert.equal(disk.appendable, true);
    assert.equal(disk.dataStart, 0);
    assert.equal(disk.deadBytes, 0);
    assert.equal(disk.fileSize, disk.directoryOffset + disk.directorySize + 22);
  });
});

describe('archive writer: rewriteArchive keeps records it cannot read', () => {
  const regular = entry('src/regular.ts', 'export {};\n');
  const encrypted = entry('secret/enc.txt', 'encrypted bytes');
  const otherMethod = entry('src/bzip.bin', noise(30, 6));
  const symlink = entry('src/link', '../target');
  const badName = entry('xx/evil.txt', 'evil');
  const folder = entry('docs1', new Uint8Array(0));
  const patches = new Map<string, RecordPatch>([
    [encrypted.name, { flags: 0x0801 }],
    [otherMethod.name, { method: 12 }],
    [symlink.name, { externalAttributes: (0o120777 << 16) >>> 0 }],
    [badName.name, { rawName: '../evil.txt' }],
    [folder.name, { rawName: 'docs/', externalAttributes: ((0o040755 << 16) | 0x10) >>> 0 }],
  ]);
  const all = [regular, encrypted, otherMethod, symlink, badName, folder];
  const options: BuildOptions & HarnessOptions = { patches };
  const rawNames = ['src/regular.ts', 'secret/enc.txt', 'src/bzip.bin', 'src/link', '../evil.txt', 'docs/'];

  it('still has every record after a rewrite', async () => {
    const h = await openEntries(all, options);
    assert.deepEqual(namesOf(h.archive), [regular.name], 'the reader skips the patched ones');
    await rewriteArchive(h.ctx, h.archive, {});
    assert.deepEqual(
      (await reread(h.files)).records.map((r) => fromUtf8(r.rawName)),
      rawNames,
    );
  });

  it('keeps their flags, method and attributes', async () => {
    const built = buildArchive(all, options);
    const h = await openBytes(built.bytes);
    await rewriteArchive(h.ctx, h.archive, {});
    const disk = await reread(h.files);
    for (const name of rawNames) {
      const before = built.records.find((r) => fromUtf8(r.rawName) === name);
      assert.ok(before !== undefined);
      const after = recordNamed(disk, name);
      assert.deepEqual(
        { flags: after.flags, method: after.method, externalAttributes: after.externalAttributes, crc32: after.crc32 },
        { flags: before.flags, method: before.method, externalAttributes: before.externalAttributes, crc32: before.crc32 },
        name,
      );
    }
  });

  it('keeps their raw data bytes', async () => {
    const h = await openEntries(all, options);
    const originals = new Map<string, Uint8Array>();
    for (const record of h.archive.records) {
      originals.set(fromUtf8(record.rawName), await rawData(h.handle, h.archive, record));
    }
    await rewriteArchive(h.ctx, h.archive, {});
    const handle = await h.files.openRead(ARCHIVE);
    assert.ok(handle !== undefined);
    const disk = await readArchive(handle, CAPS);
    for (const name of rawNames) {
      const original = originals.get(name);
      assert.ok(original !== undefined);
      assertBytes(await rawData(handle, disk, recordNamed(disk, name)), original, name);
    }
    await handle.close();
  });

  it('skips them on the next read for the same reasons as before', async () => {
    const h = await openEntries(all, options);
    const reasons = h.archive.skipped.map((s) => s.reason).sort();
    assert.deepEqual(reasons, ['encrypted', 'folder', 'method', 'name', 'symlink']);
    await rewriteArchive(h.ctx, h.archive, {});
    assert.deepEqual((await reread(h.files)).skipped.map((s) => s.reason).sort(), reasons);
  });

  it('keeps them when other entries are dropped and added', async () => {
    const h = await openEntries(all, options);
    await rewriteArchive(h.ctx, h.archive, { drop: [regular.name], add: [D] });
    const disk = await reread(h.files);
    assert.deepEqual(
      disk.records.map((r) => fromUtf8(r.rawName)),
      [...rawNames.slice(1), D.name],
    );
    assert.deepEqual(await contents(h.files), expected([D]));
  });

  it('keeps the patched records in a built archive as the test expects', () => {
    // Guards the fixture: the patches above must reach both the local header and the record.
    const built = buildArchive(all, options);
    assert.equal(builtRecord(built, '../evil.txt').name, undefined);
    assert.equal(builtRecord(built, encrypted.name).flags, 0x0801);
  });
});

describe('archive writer: rewriteArchive of foreign layouts', () => {
  const items = [A, B, C, D];

  for (const layout of ['dataDescriptor', 'zip64'] as const satisfies readonly ForeignLayout[]) {
    it(`reads the hand-built ${layout} archive as not appendable`, async () => {
      const h = await openBytes(foreignArchive(items, layout));
      assert.equal(h.archive.appendable, false);
      assert.deepEqual(namesOf(h.archive), items.map((i) => i.name));
    });

    it(`writes a ${layout} archive in our write subset`, async () => {
      const h = await openBytes(foreignArchive(items, layout));
      await rewriteArchive(h.ctx, h.archive, {});
      const disk = await reread(h.files);
      assert.equal(disk.appendable, true);
      assert.ok(disk.records.every((r) => (r.flags & 0x0008) === 0), 'no data descriptor flag');
      assert.equal(disk.fileSize, disk.directoryOffset + disk.directorySize + 22, 'no zip64 records after the directory');
    });

    it(`keeps every entry's bytes of a ${layout} archive`, async () => {
      const h = await openBytes(foreignArchive(items, layout));
      await rewriteArchive(h.ctx, h.archive, {});
      assert.deepEqual(await contents(h.files), expected(items));
    });
  }
});

describe('archive writer: rewriteArchive through a temp file', () => {
  it('writes the temp file, syncs it, renames it over the archive, then syncs the folder', async () => {
    const h = await openEntries([A, B, C]);
    const log: [MemoryOp, string][] = [];
    h.files.before = (op, p) => {
      log.push([op, p]);
    };
    await rewriteArchive(h.ctx, h.archive, { drop: [B.name] });
    h.files.before = undefined;
    const temps = h.tokens.map((t) => tempPathOf(ARCHIVE, t));
    const created = log.findIndex(([op, p]) => op === 'createExclusive' && temps.includes(p));
    assert.ok(created >= 0, `a temp file from ${temps.join(', ')} is created exclusively`);
    const temp = log[created]?.[1];
    const synced = log.findIndex(([op, p], i) => i > created && op === 'sync' && p === temp);
    const renamed = log.findIndex(([op, p]) => op === 'rename' && p === temp);
    const folderSynced = log.findIndex(([op, p], i) => i > renamed && op === 'syncFolder' && p === FOLDER);
    assert.ok(synced > created, 'the temp file is synced');
    assert.ok(renamed > synced, 'then renamed');
    assert.ok(folderSynced > renamed, 'then the folder is synced');
  });

  it('replaces the archive with the new file and leaves no temp file', async () => {
    const h = await openEntries([A, B, C]);
    const oldIno = (await h.handle.stamp()).ino;
    await rewriteArchive(h.ctx, h.archive, { drop: [B.name] });
    assert.deepEqual(leftovers(h), []);
    assert.notEqual((await h.files.stamp(ARCHIVE))?.ino, oldIno);
    assert.deepEqual(await contents(h.files), expected([A, C]));
  });

  it('closes the temp file it opened', async () => {
    const h = await openEntries([A, B, C]);
    const open = h.files.openHandles;
    await rewriteArchive(h.ctx, h.archive, { drop: [B.name] });
    assert.equal(h.files.openHandles, open);
  });

  it("never writes to the archive's own file", async () => {
    const h = await openEntries([A, B, C]);
    const oldIno = (await h.handle.stamp()).ino;
    await rewriteArchive(h.ctx, h.archive, { drop: [B.name], add: [D] });
    assert.deepEqual(
      h.files.journal.filter((e) => e.ino === oldIno),
      [],
    );
  });

  it('leaves the archive whole and no temp file when any step before the rename fails', async () => {
    const setup = (): Promise<OpenHarness> => openEntries([A, B, C]);
    const plan: RewritePlan = { drop: [B.name], add: [D] };
    const dry = await setup();
    const ops: MemoryOp[] = [];
    dry.files.before = (op) => {
      ops.push(op);
    };
    await rewriteArchive(dry.ctx, dry.archive, plan);
    const renameAt = ops.indexOf('rename');
    assert.ok(renameAt >= 0, 'the rewrite renames');
    for (let failAt = 0; failAt <= renameAt; failAt += 1) {
      const h = await setup();
      const before = h.files.get(ARCHIVE);
      const ino = (await h.files.stamp(ARCHIVE))?.ino;
      const open = h.files.openHandles;
      let count = 0;
      h.files.before = (op) => {
        count += 1;
        if (count - 1 === failAt) {
          throw new Error(`crash at ${op} (step ${failAt})`);
        }
      };
      await assert.rejects(rewriteArchive(h.ctx, h.archive, plan), Error, `step ${failAt} (${ops[failAt] ?? ''})`);
      h.files.before = undefined;
      assertBytes(h.files.get(ARCHIVE), before ?? new Uint8Array(0), `archive bytes after a failure at step ${failAt}`);
      assert.equal((await h.files.stamp(ARCHIVE))?.ino, ino, `same file after a failure at step ${failAt}`);
      assert.deepEqual(leftovers(h), [], `no temp file after a failure at step ${failAt} (${ops[failAt] ?? ''})`);
      assert.equal(h.files.openHandles, open, `no open temp handle after a failure at step ${failAt}`);
    }
  });
});

describe('archive writer: rewriteArchive refuses', () => {
  /** Asserts the archive and the folder are as they were. */
  async function assertUntouched(h: OpenHarness, before: Uint8Array | undefined): Promise<void> {
    assertBytes(h.files.get(ARCHIVE), before ?? new Uint8Array(0));
    assert.deepEqual(leftovers(h), []);
  }

  for (const [label, plan] of [
    ['a rename onto an existing name', { rename: new Map([[A.name, B.name]]) }],
    ['two renames onto the same name', { rename: new Map([[A.name, 'src/x.ts'], [B.name, 'src/x.ts']]) }],
    ['an add of an existing name', { add: [entry(B.name, 'other')] }],
    ['an add of a name a rename gives', { rename: new Map([[A.name, 'src/x.ts']]), add: [entry('src/x.ts', 'x')] }],
  ] as const satisfies readonly (readonly [string, RewritePlan])[]) {
    it(`throws nameTaken for ${label} and changes nothing`, async () => {
      const h = await openEntries([A, B, C]);
      const before = h.files.get(ARCHIVE);
      await rejectsWith(rewriteArchive(h.ctx, h.archive, plan), 'nameTaken');
      await assertUntouched(h, before);
    });
  }

  it('throws badName for an added entry with a bad name and changes nothing', async () => {
    const h = await openEntries([A, B]);
    const before = h.files.get(ARCHIVE);
    await rejectsWith(rewriteArchive(h.ctx, h.archive, { add: [entry('../x.ts', 'x')] }), 'badName');
    await assertUntouched(h, before);
  });

  it('throws full when the result passes maxEntries and changes nothing', async () => {
    const h = await openEntries([A, B], { tunables: { maxEntries: 2 } });
    const before = h.files.get(ARCHIVE);
    await rejectsWith(rewriteArchive(h.ctx, h.archive, { add: [C] }), 'full');
    await assertUntouched(h, before);
  });

  it('throws full when the result passes maxBytes and changes nothing', async () => {
    const size = buildArchive([A, B, C]).bytes.length;
    const h = await openEntries([A, B], { tunables: { maxBytes: size - 1 } });
    const before = h.files.get(ARCHIVE);
    await rejectsWith(rewriteArchive(h.ctx, h.archive, { add: [C] }), 'full');
    await assertUntouched(h, before);
  });

  it('takes a rename onto a name that the same rewrite drops', async () => {
    const h = await openEntries([A, B, C]);
    await rewriteArchive(h.ctx, h.archive, { drop: [B.name], rename: new Map([[A.name, B.name]]) });
    assert.deepEqual(await contents(h.files), expected([entry(B.name, A.data), C]));
  });
});

describe('archive writer: needsCompaction', () => {
  /** A parsed archive with these sizes. */
  async function sized(fileSize: number, deadBytes: number): Promise<ParsedArchive> {
    const h = await openEntries([A]);
    return { ...h.archive, fileSize, deadBytes };
  }
  const MiB = 1024 * 1024;

  it('is false without dead bytes', async () => {
    assert.equal(needsCompaction(await sized(100 * MiB, 0), tunablesWith()), false);
  });

  it('is false below 25% of the file even past 1 MiB of dead bytes', async () => {
    assert.equal(needsCompaction(await sized(10 * MiB, 2 * MiB), tunablesWith()), false);
  });

  it('is false below 1 MiB of dead bytes even past 25% of the file', async () => {
    assert.equal(needsCompaction(await sized(MiB, 600 * 1024), tunablesWith()), false);
  });

  it('is true past both 25% of the file and 1 MiB of dead bytes', async () => {
    assert.equal(needsCompaction(await sized(10 * MiB, 3 * MiB), tunablesWith()), true);
  });

  it('follows the tunables', async () => {
    const tunables = tunablesWith({ compactDeadRatio: 0.1, compactDeadBytes: 100 });
    assert.equal(needsCompaction(await sized(1000, 200), tunables), true);
    assert.equal(needsCompaction(await sized(1000, 50), tunables), false);
  });
});

describe('archive writer: rewriteArchive interop', function () {
  let dir = '';

  before(function () {
    requireTool(this, 'unzip');
    dir = makeTempDir();
  });

  after(() => {
    if (dir !== '') {
      removeTempDir(dir);
    }
  });

  it('gives an archive that passes unzip -t after a drop, a rename and an add', async () => {
    const h = await openEntries([A, SECRET, B, C], { dead: new Set([B.name]) });
    await rewriteArchive(h.ctx, h.archive, { drop: [SECRET.name], rename: new Map([[C.name, 'docs/c.md']]), add: [D] });
    const bytes = h.files.get(ARCHIVE);
    assert.ok(bytes !== undefined);
    const file = path.join(dir, 'rewrite.zip');
    writeFileSync(file, bytes);
    const run = runTool('unzip', ['-t', file]);
    assert.equal(run.status, 0, `${run.stdout.toString('utf8')}${run.stderr}`);
  });
});
