// recoverArchive: rebuilds the directory from local headers after a torn write, keeps a damaged copy, keeps dead entries
// dead, drops entries whose CRC fails, and refuses a file that doesn't start with a local header. Torn files are made
// with `crashState` from a hand-made journal, so these tests don't depend on the writer's own appends.
import * as assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../../../src/core/archive/crc32';
import { encodeEntry, type NewEntry } from '../../../src/core/archive/format';
import { damagedPathOf } from '../../../src/core/archive/names';
import { ArchiveError } from '../../../src/core/archive/ports';
import { readArchive } from '../../../src/core/archive/reader';
import { appendEntries, recoverArchive } from '../../../src/core/archive/writer';
import { foreignArchive } from './foreignZip';
import { MemoryArchiveFiles, crashState, type JournalEntry } from './memoryFiles';
import {
  ARCHIVE,
  CAPS,
  DEAD_BYTES,
  FOLDER,
  MTIME,
  assertBytes,
  assertMatchesDisk,
  buildArchive,
  builtRecord,
  changes,
  concat,
  contents,
  entry,
  expected,
  indexOfBytes,
  journalOf,
  kinds,
  namesOf,
  noise,
  rejectsWith,
  repeated,
  spanOf,
  utf8,
  writeHarness,
  type WriteHarness,
} from './writerHelpers';

const A = entry('src/a_20261207100000.ts', repeated('export const a = 1;\n', 20));
const B = entry('src/b_20261207100100.ts', noise(120, 2));
const C = entry('docs/c_20261207100200.md', '# C\n');
const D = entry('src/d_20261207100300.ts', repeated('const d = 4;\n', 15));
const E = entry('src/e_20261207100400.ts', noise(40, 5));

/** The bytes after an append of `added` onto an archive of `base`, cut after `bytes` of the one positional write. */
function tornAppend(base: readonly NewEntry[], added: readonly NewEntry[], bytes: number): Uint8Array {
  const before = buildArchive(base);
  const after = buildArchive([...base, ...added]);
  const journal: JournalEntry[] = [
    { kind: 'write', path: ARCHIVE, ino: 1n, position: before.directoryOffset, data: after.bytes.subarray(before.directoryOffset) },
  ];
  return crashState(base.length === 0 ? new Uint8Array(0) : before.bytes, journal, 1n, bytes);
}

/** A harness on a file holding `bytes`, without reading its directory (it may not parse). */
async function onBytes(bytes: Uint8Array, beforeWrite?: () => Promise<void>): Promise<WriteHarness> {
  const files = new MemoryArchiveFiles();
  files.put(ARCHIVE, bytes);
  return writeHarness(files, beforeWrite === undefined ? {} : { beforeWrite });
}

/** Asserts the bytes don't parse as an archive, so the test really starts from a torn file. */
async function assertBroken(h: WriteHarness): Promise<void> {
  await rejectsWith(readArchive(h.handle, CAPS), 'broken');
}

describe('archive writer: recoverArchive after a torn append', () => {
  const torn = tornAppend([A, B, C], [D], 40);

  it('keeps every old entry and loses only the entry being written', async () => {
    const h = await onBytes(torn);
    await assertBroken(h);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, B.name, C.name]);
    assert.deepEqual(await contents(h.files), expected([A, B, C]));
  });

  it('gives an archive that readArchive parses, as returned', async () => {
    const h = await onBytes(torn);
    const { archive } = await recoverArchive(h.ctx);
    await assertMatchesDisk(h.files, archive);
  });

  it('ends the file right after the new directory', async () => {
    const h = await onBytes(torn);
    const { archive } = await recoverArchive(h.ctx);
    assert.equal(h.files.get(ARCHIVE)?.length, archive.directoryOffset + archive.directorySize + 22);
  });

  it('writes and syncs the damaged copy, then truncates the archive, writes the directory and syncs', async () => {
    const h = await onBytes(torn);
    const { report } = await recoverArchive(h.ctx);
    const journal = h.files.journal;
    const firstTruncate = journal.findIndex((e) => e.path === ARCHIVE && e.kind === 'truncate');
    const copyWrites = journal.flatMap((e, i) => (e.path === report.damagedCopy && e.kind === 'write' ? [i] : []));
    const copySync = journal.findIndex((e) => e.path === report.damagedCopy && e.kind === 'sync');
    assert.ok(copyWrites.length > 0, 'the damaged copy was written');
    assert.ok(firstTruncate >= 0, 'the archive was truncated');
    assert.ok(Math.max(...copyWrites) < copySync, 'the copy is synced after its last write');
    assert.ok(copySync < firstTruncate, "the copy is synced before the archive's first truncate");
    assert.deepEqual(kinds(journalOf(h.files)), ['truncate', 'write', 'sync']);
  });

  it('keeps a copy of the torn bytes at the damaged path', async () => {
    const h = await onBytes(torn);
    const { report } = await recoverArchive(h.ctx);
    assert.ok(
      h.tokens.some((t) => damagedPathOf(ARCHIVE, t) === report.damagedCopy),
      `${report.damagedCopy} is a damaged path of the archive with a context token`,
    );
    assertBytes(h.files.get(report.damagedCopy), torn);
  });

  it('closes the damaged copy it made', async () => {
    const h = await onBytes(torn);
    const open = h.files.openHandles;
    await recoverArchive(h.ctx);
    assert.equal(h.files.openHandles, open);
  });

  it('gives an archive that takes the next append', async () => {
    const h = await onBytes(torn);
    const { archive } = await recoverArchive(h.ctx);
    assert.equal(archive.appendable, true);
    await appendEntries(h.ctx, archive, [E], 'fail');
    assert.deepEqual(await contents(h.files), expected([A, B, C, E]));
  });

  it('keeps a whole new entry whose write got past its data', async () => {
    const whole = buildArchive([A, B, C, D]);
    const cutAfterD = tornAppend([A, B, C], [D], whole.directoryOffset - buildArchive([A, B, C]).directoryOffset + 10);
    const h = await onBytes(cutAfterD);
    await assertBroken(h);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, B.name, C.name, D.name]);
    assert.deepEqual(await contents(h.files), expected([A, B, C, D]));
  });

  it('stops the scan at the first incomplete header and keeps the entries before it', async () => {
    const local = buildArchive([A, B, C], { noDirectory: true });
    const cRecord = builtRecord(local, C.name);
    const h = await onBytes(local.bytes.subarray(0, cRecord.offset + 20));
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, B.name]);
  });

  it('rebuilds an archive that has local entries and no directory at all', async () => {
    const h = await onBytes(buildArchive([A, B, C], { noDirectory: true }).bytes);
    await assertBroken(h);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, B.name, C.name]);
    await assertMatchesDisk(h.files, archive);
  });
});

describe('archive writer: recoverArchive and dead entries', () => {
  it('keeps dead-marked entries dead even though their bytes are intact', async () => {
    const built = buildArchive([A, B, C], { dead: new Set([B.name]) });
    const torn = built.bytes.subarray(0, built.directoryOffset + 10);
    assert.ok(indexOfBytes(torn, B.data) >= 0, 'the dead entry still holds its data');
    const h = await onBytes(torn);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, C.name]);
    assert.ok(archive.records.every((r) => r.name !== B.name), 'no record for the dead entry');
  });

  it('skips a dead first entry by its sizes and keeps the entries after it', async () => {
    const built = buildArchive([A, B, C], { dead: new Set([A.name]) });
    const h = await onBytes(built.bytes.subarray(0, built.directoryOffset + 10));
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [B.name, C.name]);
    assert.deepEqual(await contents(h.files), expected([B, C]));
  });

  it('gives an empty archive when every entry is dead', async () => {
    const built = buildArchive([A, B], { dead: new Set([A.name, B.name]) });
    const h = await onBytes(built.bytes.subarray(0, built.directoryOffset + 3));
    const { archive, report } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), []);
    assert.equal(report.kept, 0);
    await assertMatchesDisk(h.files, archive);
  });

  it('skips an entry whose dead marker was cut after its third byte and keeps the entries after it', async () => {
    // A crash inside the 4-byte marker write leaves `50 4B DE 04`: the rest of the header is ours and intact.
    const built = buildArchive([A, B, C], { dead: new Set([B.name]) });
    const bytes = Uint8Array.from(built.bytes.subarray(0, built.directoryOffset + 10));
    const b = builtRecord(built, B.name);
    bytes.set(Uint8Array.of(0x50, 0x4b, 0xde, 0x04), b.offset);
    const h = await onBytes(bytes);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, C.name]);
  });

  it('leaves the dead marker in place', async () => {
    const built = buildArchive([A, B, C], { dead: new Set([B.name]) });
    const h = await onBytes(built.bytes.subarray(0, built.directoryOffset + 10));
    await recoverArchive(h.ctx);
    const offset = builtRecord(built, B.name).offset;
    assertBytes(h.files.get(ARCHIVE)?.subarray(offset, offset + 4), DEAD_BYTES);
  });
});

describe('archive writer: recoverArchive and damaged entries', () => {
  /** [A, B, C] with one data byte of B flipped and the directory cut. */
  function withBadCrc(): Uint8Array {
    const built = buildArchive([A, B, C]);
    const b = builtRecord(built, B.name);
    const bytes = Uint8Array.from(built.bytes.subarray(0, built.directoryOffset + 10));
    const dataAt = b.offset + spanOf(utf8(B.name).length, 0) + 5;
    bytes[dataAt] = (bytes[dataAt] ?? 0) ^ 0xff;
    return bytes;
  }

  it('drops an entry whose CRC fails and keeps the entries after it', async () => {
    const h = await onBytes(withBadCrc());
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, C.name]);
    assert.deepEqual(await contents(h.files), expected([A, C]));
  });

  it('names the dropped entry in the report', async () => {
    const h = await onBytes(withBadCrc());
    const { report } = await recoverArchive(h.ctx);
    assert.deepEqual([...report.dropped], [B.name]);
    assert.equal(report.kept, 2);
  });

  it('keeps the last of two entries with the same name', async () => {
    const A2 = entry(A.name, repeated('export const a = 2;\n', 20));
    const h = await onBytes(buildArchive([A, B, A2], { noDirectory: true }).bytes);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual([...namesOf(archive)].sort(), [A.name, B.name].sort());
    assert.deepEqual(await contents(h.files), expected([B, A2]));
  });

  it('keeps an earlier entry of a name when the later one fails its CRC', async () => {
    const A2 = entry(A.name, noise(64, 11));
    const local = buildArchive([A, B, A2], { noDirectory: true });
    const bytes = Uint8Array.from(local.bytes);
    bytes[bytes.length - 3] = (bytes[bytes.length - 3] ?? 0) ^ 0xff;
    const h = await onBytes(bytes);
    const { archive } = await recoverArchive(h.ctx);
    assert.deepEqual([...namesOf(archive)].sort(), [A.name, B.name].sort());
    assert.deepEqual(await contents(h.files), expected([A, B]));
  });
});

describe('archive writer: recoverArchive report', () => {
  /** Local entries [A, B, C, D] with no directory, cut `bytesIntoD` bytes into D's local entry. */
  function cutInsideD(bytesIntoD: number): Uint8Array {
    const local = buildArchive([A, B, C, D], { noDirectory: true });
    return local.bytes.subarray(0, builtRecord(local, D.name).offset + bytesIntoD);
  }
  const dName = utf8(D.name).length;

  for (const [label, bytesIntoD] of [
    ['inside its extra field', 30 + dName + 4],
    ['inside its data', 30 + dName + 9 + 3],
  ] as const) {
    it(`names a last entry cut ${label}, after its complete name, in report.dropped`, async () => {
      const h = await onBytes(cutInsideD(bytesIntoD));
      const { archive, report } = await recoverArchive(h.ctx);
      assert.deepEqual(namesOf(archive), [A.name, B.name, C.name]);
      assert.deepEqual([...report.dropped], [D.name]);
    });
  }

  it('leaves a last entry cut inside its name out of report.dropped', async () => {
    const h = await onBytes(cutInsideD(30 + 5));
    const { archive, report } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), [A.name, B.name, C.name]);
    assert.deepEqual([...report.dropped], []);
  });

  it('names the archive, the damaged copy and how many entries it kept', async () => {
    const h = await onBytes(tornAppend([A, B, C], [D], 40));
    const { report } = await recoverArchive(h.ctx);
    assert.equal(report.archivePath, ARCHIVE);
    assert.ok(h.tokens.some((t) => damagedPathOf(ARCHIVE, t) === report.damagedCopy));
    assert.equal(report.kept, 3);
  });
});

describe('archive writer: recoverArchive refuses', () => {
  for (const [label, bytes] of [
    ['text that is not an archive', utf8('This is not a zip file at all, just text.\n')],
    ['bytes before the first entry', concat([utf8('MZ'), buildArchive([A, B], { noDirectory: true }).bytes])],
    ['a central record at offset 0', buildArchive([A]).bytes.subarray(buildArchive([A]).directoryOffset)],
  ] as const) {
    it(`throws broken for ${label} and writes nothing to the archive`, async () => {
      const h = await onBytes(bytes);
      await rejectsWith(recoverArchive(h.ctx), 'broken');
      assert.deepEqual(journalOf(h.files).filter((e) => e.kind !== 'sync'), []);
      assertBytes(h.files.get(ARCHIVE), bytes);
    });
  }

  it('stops when beforeWrite throws and leaves the archive as it was', async () => {
    const torn = tornAppend([A, B, C], [D], 40);
    const lost = new ArchiveError('conflict', ARCHIVE, 'The lock is gone.');
    const h = await onBytes(torn, async () => {
      throw lost;
    });
    await assert.rejects(recoverArchive(h.ctx), (error: unknown) => error === lost);
    assertBytes(h.files.get(ARCHIVE), torn);
  });

  it('writes only the archive and its damaged copy', async () => {
    const h = await onBytes(tornAppend([A, B, C], [D], 40));
    const { report } = await recoverArchive(h.ctx);
    assert.deepEqual(h.files.paths(), [ARCHIVE, report.damagedCopy].sort());
    assert.deepEqual(
      changes(h.files).filter((e) => e.path !== ARCHIVE && e.path !== report.damagedCopy),
      [],
    );
  });
});

describe('archive writer: recoverArchive of a torn first append', () => {
  for (const cut of [1, 2, 3, 10, 29, 45, 70]) {
    it(`gives an empty archive when the first entry of an empty file was cut after ${cut} bytes`, async () => {
      const h = await onBytes(tornAppend([], [A], cut));
      const { archive } = await recoverArchive(h.ctx);
      assert.deepEqual(namesOf(archive), []);
      await assertMatchesDisk(h.files, archive);
    });
  }

  it('gives an empty archive for an empty file', async () => {
    const h = await onBytes(new Uint8Array(0));
    const { archive, report } = await recoverArchive(h.ctx);
    assert.deepEqual(namesOf(archive), []);
    assert.equal(report.kept, 0);
  });
});

/** Asserts recovery changed nothing: no write, truncate or sync on any file, no damaged copy, the archive as it was. */
function assertNothingWritten(h: WriteHarness, bytes: Uint8Array): void {
  assert.deepEqual(h.files.journal, [], 'no write, truncate or sync on any file');
  assert.deepEqual(h.files.paths(), [ARCHIVE], 'no damaged copy');
  assertBytes(h.files.get(ARCHIVE), bytes);
}

/**
 * A local entry whose header keeps its sizes in a zip64 extra field and claims an uncompressed size past 4 GiB, over the
 * read cap, so recovery keeps it without inflating it. A directory record of ours has no room for that size.
 */
function entryClaimingOver4GiB(name: string): Uint8Array {
  const raw = utf8(name);
  const plain = repeated('wide entry\n', 10);
  const data = deflateRawSync(plain);
  const bytes = new Uint8Array(30 + raw.length + 20 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 45, true);
  view.setUint16(6, 0x0800, true);
  view.setUint16(8, 8, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, (46 << 9) | (12 << 5) | 7, true);
  view.setUint32(14, crc32(plain), true);
  view.setUint32(18, 0xffffffff, true);
  view.setUint32(22, 0xffffffff, true);
  view.setUint16(26, raw.length, true);
  view.setUint16(28, 20, true);
  bytes.set(raw, 30);
  const extraAt = 30 + raw.length;
  view.setUint16(extraAt, 0x0001, true);
  view.setUint16(extraAt + 2, 16, true);
  view.setBigUint64(extraAt + 4, 2n ** 32n + 110n, true);
  view.setBigUint64(extraAt + 12, BigInt(data.length), true);
  bytes.set(data, extraAt + 20);
  return bytes;
}

describe('archive writer: recoverArchive decides before it writes', () => {
  it('throws broken and writes nothing when the scan stops at a local header with the data descriptor flag', async () => {
    const local = buildArchive([A, B, C], { noDirectory: true, patches: new Map([[C.name, { flags: 0x0808 }]]) });
    const h = await onBytes(local.bytes);
    await assertBroken(h);
    await rejectsWith(recoverArchive(h.ctx), 'broken');
    assertNothingWritten(h, local.bytes);
  });

  it('throws broken and writes nothing for a torn archive another tool wrote with data descriptors', async () => {
    const whole = foreignArchive([A, B], 'dataDescriptor');
    const torn = whole.subarray(0, whole.length - 10);
    const h = await onBytes(torn);
    await assertBroken(h);
    await rejectsWith(recoverArchive(h.ctx), 'broken');
    assertNothingWritten(h, torn);
  });

  it('throws broken and writes nothing when a kept entry has a size a directory record of ours cannot hold', async () => {
    const bytes = concat([buildArchive([A, B], { noDirectory: true }).bytes, entryClaimingOver4GiB('bin/wide.dat')]);
    const h = await onBytes(bytes);
    await assertBroken(h);
    await rejectsWith(recoverArchive(h.ctx), 'broken');
    assertNothingWritten(h, bytes);
  });

  it('throws broken and writes nothing when it would keep more records than an end record can count', async () => {
    // 65,536 copies of one empty entry: recovery keeps every record of a repeated name, one past the 16-bit count.
    const one = encodeEntry({ name: 'n.txt', data: new Uint8Array(0), mtimeMs: MTIME }, 0).bytes;
    const count = 0x10000;
    const bytes = new Uint8Array(one.length * count);
    for (let i = 0; i < count; i += 1) {
      bytes.set(one, i * one.length);
    }
    const h = await onBytes(bytes);
    await rejectsWith(recoverArchive(h.ctx), 'broken');
    assertNothingWritten(h, bytes);
    // 0.1 s on macOS, but 8-17 s late in a full unit run on Node 22 in Linux, and over 60 s with other test containers
    // sharing the CPU: the cost grows with what ran before it in the process.
  }).timeout(180_000);

  it('syncs the folder after the damaged copy is synced and before the archive is truncated', async () => {
    const h = await onBytes(tornAppend([A, B, C], [D], 40));
    const ops: string[] = [];
    h.files.before = (op, path) => {
      ops.push(`${op} ${path}`);
    };
    const { report } = await recoverArchive(h.ctx);
    const copySync = ops.indexOf(`sync ${report.damagedCopy}`);
    const folderSync = ops.indexOf(`syncFolder ${FOLDER}`);
    const firstTruncate = ops.indexOf(`truncate ${ARCHIVE}`);
    assert.ok(copySync >= 0, 'the damaged copy was synced');
    assert.ok(folderSync >= 0, 'the folder was synced');
    assert.ok(copySync < folderSync, 'the folder is synced after the copy');
    assert.ok(folderSync < firstTruncate, 'the folder is synced before the archive is truncated');
  });

  it('throws conflict and does not truncate when the archive changed size between the scan and the truncate', async () => {
    const torn = tornAppend([A, B, C], [D], 40);
    const h = await onBytes(torn);
    const more = utf8('bytes another writer added');
    let grown = false;
    h.files.before = async (op, path) => {
      // Once the damaged copy is made, the scan is done: another writer grows the archive before the truncate.
      if (op === 'sync' && path.endsWith('.hk-damaged') && !grown) {
        grown = true;
        const other = await h.files.openWrite(ARCHIVE);
        await other.write(torn.length, more);
        await other.close();
      }
    };
    await rejectsWith(recoverArchive(h.ctx), 'conflict');
    assert.ok(grown, 'the other writer got in');
    assert.deepEqual(
      journalOf(h.files).filter((e) => e.kind === 'truncate'),
      [],
      'the archive was not truncated',
    );
    assertBytes(h.files.get(ARCHIVE), concat([torn, more]));
  });

  it('does not truncate or write the archive when beforeWrite fails after the damaged copy is made', async () => {
    const torn = tornAppend([A, B, C], [D], 40);
    const lost = new ArchiveError('conflict', ARCHIVE, 'The lock is gone.');
    let copySynced = false;
    const h = await onBytes(torn, async () => {
      if (copySynced) {
        throw lost;
      }
    });
    h.files.before = (op, path) => {
      if (op === 'sync' && path.endsWith('.hk-damaged')) {
        copySynced = true;
      }
    };
    await assert.rejects(recoverArchive(h.ctx), (error: unknown) => error === lost);
    assert.deepEqual(changes(h.files).filter((e) => e.path === ARCHIVE), [], 'no truncate or write on the archive');
    assertBytes(h.files.get(ARCHIVE), torn);
  });
});
