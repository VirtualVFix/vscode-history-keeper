// HK-38: listing history reads sidecars (labels) only up to 64 KiB and keeps at most 1,000 characters of a note. A larger
// sidecar, plain or archived, gives its version the default label without its bytes being read or inflated, and the rows
// around it list as usual. The stored sidecar is never rewritten or cut. Every input here is synthetic.
import * as assert from 'node:assert/strict';
import type { Version } from '../../../src/model';
import { zipLayout, type ZipItem } from '../archive/lockTestKit';
import { ALPHA, NOW, SECOND, sidecarText, stamp, utf8, type ArchiveHarness } from './helpers';
import { archived, writePlain } from './intakeFakes';

const ROOT = '/w/alpha/.history';
const DIR = `${ROOT}/src`;
const SRC = '/w/alpha/src/main.ts';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;
const META = '.meta.json';

const T1 = '20261201100000';
const T2 = '20261202100000';

/** A plain version of `main.ts`, its sidecar, and the same version as an archive entry. */
const PLAIN = `${DIR}/main_${T1}.ts`;
const PLAIN_SIDECAR = PLAIN + META;
const ENTRY = `src/main_${T1}.ts`;
const ARCHIVED = `${ARCHIVE}/${ENTRY}`;

/** A version of `util.ts` with an ordinary label, next to the one under test. */
const NEIGHBOR = `${DIR}/util_${T2}.ts`;
const NEIGHBOR_ENTRY = `src/util_${T2}.ts`;
const NEIGHBOR_LABEL = sidecarText({ kind: 'checkpoint', note: 'an ordinary label' });

/** The most bytes of a sidecar that are read (the manager's limit). */
const SIDECAR_LIMIT = 64 * 1024;
/** The most characters of a note that are kept and shown (the manager's limit). */
const NOTE_LIMIT = 1000;

/** A sidecar of exactly `size` bytes: a checkpoint label with `note`, padded with spaces, which JSON allows after the value. */
function paddedSidecar(size: number, note = 'a label past the limit'): string {
  const text = JSON.stringify({ kind: 'checkpoint', note });
  assert.ok(utf8(text).byteLength <= size, `setup: the label alone is larger than ${size} bytes`);
  return text + ' '.repeat(size - utf8(text).byteLength);
}

/** The version at `versionPath` as the project listing (`listFiles`) shows it, or undefined when it isn't listed. */
async function listedInProject(h: ArchiveHarness, versionPath: string): Promise<Version | undefined> {
  const files = await h.core.listFiles(ALPHA);
  return files.flatMap((file) => file.versions).find((version) => version.versionPath === versionPath);
}

/** The version at `versionPath` as the Current File listing (`listVersions`) of `main.ts` shows it. */
async function listedForMain(h: ArchiveHarness, versionPath: string): Promise<Version | undefined> {
  return (await h.core.listVersions(SRC)).find((version) => version.versionPath === versionPath);
}

/** Fails unless `version` is listed with the default label: a plain save, no note, no source. */
function assertDefaultLabel(version: Version | undefined): void {
  assert.ok(version !== undefined, 'the version is not listed');
  assert.deepEqual({ kind: version.kind, note: version.note, source: version.source }, { kind: 'save', note: undefined, source: undefined });
}

/** The recorded reads of `archivePath` that start at `offset`: the local header read that comes before an entry's bytes. */
function readsAt(h: ArchiveHarness, archivePath: string, offset: number): number {
  return h.archive.files.readsOf(archivePath).filter((call) => call.position === offset).length;
}

/** Plants December's archive with `main.ts`'s version and its sidecar entry (stored), and returns where the sidecar entry starts. */
function plantWithSidecar(h: ArchiveHarness, sidecar: string): number {
  const items: ZipItem[] = [
    { name: ENTRY, data: 'main, archived' },
    { name: ENTRY + META, data: sidecar },
  ];
  const layout = zipLayout(items);
  h.fs.writeOutside(ARCHIVE, layout.bytes);
  const [, sidecarOffset] = layout.offsets;
  assert.ok(sidecarOffset !== undefined, 'setup: the sidecar entry has no offset');
  return sidecarOffset;
}

/**
 * Writes December's archive through another window's archive layer, which deflates what shrinks: `main.ts`'s version and
 * a sidecar of `sidecarBytes` bytes of padding, stored in far fewer. Returns where the sidecar entry starts.
 */
async function writeDeflatedSidecar(h: ArchiveHarness, sidecarBytes: number): Promise<number> {
  h.fs.mkdirOutside(ROOT);
  await h.archive.otherWindow().update(ARCHIVE, async (writer) => {
    await writer.append(
      [
        { name: ENTRY, data: utf8('main, archived'), mtimeMs: NOW },
        { name: ENTRY + META, data: utf8(paddedSidecar(sidecarBytes)), mtimeMs: NOW },
      ],
      'fail',
    );
  });
  const entry = (await h.archive.directory(ARCHIVE))?.entries.find((candidate) => candidate.name === ENTRY + META);
  assert.ok(entry !== undefined, 'setup: the archive holds no sidecar entry');
  assert.equal(entry.size, sidecarBytes, 'setup: the sidecar entry records another size');
  assert.ok(entry.method === 8 && entry.compressedSize < SIDECAR_LIMIT, 'setup: the sidecar entry is not a small deflated one');
  return entry.offset;
}

describe('HK-38: plain sidecars larger than 64 KiB', () => {
  it('HK-38: lists a plain version whose sidecar is larger than 64 KiB with the default label', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', paddedSidecar(SIDECAR_LIMIT + 1));
    assertDefaultLabel(await listedInProject(h, PLAIN));
  });

  it('HK-38: never reads a plain sidecar larger than 64 KiB while listing the project', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', paddedSidecar(SIDECAR_LIMIT + 1));
    await h.core.listFiles(ALPHA);
    assert.deepEqual(
      h.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === PLAIN_SIDECAR),
      [],
    );
  });

  it('HK-38: lists a plain version whose sidecar is larger than 64 KiB with the default label in the Current File listing', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', paddedSidecar(SIDECAR_LIMIT + 1));
    assertDefaultLabel(await listedForMain(h, PLAIN));
  });

  it('HK-38: still reads a plain sidecar of exactly 64 KiB and shows its label', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', paddedSidecar(SIDECAR_LIMIT, 'right at the limit'));
    const listed = await listedInProject(h, PLAIN);
    assert.equal(listed?.kind, 'checkpoint');
    assert.equal(listed?.note, 'right at the limit');
  });

  it('HK-38: lists the other plain versions with their labels next to an oversized sidecar', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', paddedSidecar(SIDECAR_LIMIT + 1));
    writePlain(h, NEIGHBOR, 'util', NEIGHBOR_LABEL);
    const listed = await listedInProject(h, NEIGHBOR);
    assert.equal(listed?.kind, 'checkpoint');
    assert.equal(listed?.note, 'an ordinary label');
  });

  it('HK-38: leaves a plain sidecar larger than 64 KiB as it is on disk', async () => {
    const h = archived();
    const sidecar = paddedSidecar(SIDECAR_LIMIT + 1);
    writePlain(h, PLAIN, 'main', sidecar);
    await h.core.listFiles(ALPHA);
    assert.equal(h.fs.text(PLAIN_SIDECAR), sidecar);
  });
});

describe('HK-38: archived sidecar entries that record more than 64 KiB', () => {
  it('HK-38: lists an archived version whose sidecar entry records more than 64 KiB with the default label', async () => {
    const h = archived();
    plantWithSidecar(h, paddedSidecar(SIDECAR_LIMIT + 1));
    assertDefaultLabel(await listedInProject(h, ARCHIVED));
  });

  it('HK-38: never reads a stored archived sidecar entry that records more than 64 KiB while listing', async () => {
    const h = archived();
    const offset = plantWithSidecar(h, paddedSidecar(SIDECAR_LIMIT + 1));
    await h.core.listFiles(ALPHA);
    assert.equal(readsAt(h, ARCHIVE, offset), 0, 'the listing read the oversized sidecar entry');
  });

  it('HK-38: lists an archived version whose deflated sidecar entry records 1 MiB with the default label', async () => {
    const h = archived();
    await writeDeflatedSidecar(h, 1024 * 1024);
    assertDefaultLabel(await listedInProject(h, ARCHIVED));
  });

  it('HK-38: never reads or inflates a deflated archived sidecar entry that records 1 MiB while listing', async () => {
    const h = archived();
    const offset = await writeDeflatedSidecar(h, 1024 * 1024);
    h.archive.files.clearCalls();
    await h.core.listFiles(ALPHA);
    assert.equal(readsAt(h, ARCHIVE, offset), 0, 'the listing read the oversized sidecar entry');
  });

  it('HK-38: lists an archived version whose sidecar entry records more than 64 KiB with the default label in the Current File listing', async () => {
    const h = archived();
    plantWithSidecar(h, paddedSidecar(SIDECAR_LIMIT + 1));
    assertDefaultLabel(await listedForMain(h, ARCHIVED));
  });

  it("HK-38: lists an oversized archived sidecar with the default label in a workspace that isn't trusted", async () => {
    const h = archived({}, { mayWriteArchives: () => false });
    const offset = plantWithSidecar(h, paddedSidecar(SIDECAR_LIMIT + 1));
    assertDefaultLabel(await listedInProject(h, ARCHIVED));
    assert.equal(readsAt(h, ARCHIVE, offset), 0, 'the listing read the oversized sidecar entry');
  });

  it('HK-38: still reads an archived sidecar entry of exactly 64 KiB and shows its label', async () => {
    const h = archived();
    plantWithSidecar(h, paddedSidecar(SIDECAR_LIMIT, 'right at the limit'));
    const listed = await listedInProject(h, ARCHIVED);
    assert.equal(listed?.kind, 'checkpoint');
    assert.equal(listed?.note, 'right at the limit');
  });

  it('HK-38: lists the other archived versions with their labels next to an oversized sidecar entry', async () => {
    const h = archived();
    h.fs.writeOutside(
      ARCHIVE,
      zipLayout([
        { name: ENTRY, data: 'main, archived' },
        { name: ENTRY + META, data: paddedSidecar(SIDECAR_LIMIT + 1) },
        { name: NEIGHBOR_ENTRY, data: 'util, archived' },
        { name: NEIGHBOR_ENTRY + META, data: NEIGHBOR_LABEL },
      ]).bytes,
    );
    const listed = await listedInProject(h, `${ARCHIVE}/${NEIGHBOR_ENTRY}`);
    assert.equal(listed?.kind, 'checkpoint');
    assert.equal(listed?.note, 'an ordinary label');
  });
});

describe('HK-38: notes longer than 1,000 characters', () => {
  /** A note of 4,999 characters (the sidecar trims its trailing space), well under 64 KiB as a sidecar. */
  const LONG_NOTE = 'long note '.repeat(500).trim();

  /** Fails unless `note` is a capped form of `original`: at most 1,000 characters, and the same note as far as it goes. */
  function assertCapped(note: string | undefined, original: string): void {
    assert.ok(note !== undefined && note.length > 0, 'the note is gone');
    assert.ok(note.length <= NOTE_LIMIT, `the note has ${note.length} characters`);
    assert.ok(original.startsWith(note.slice(0, NOTE_LIMIT / 2)), 'the note shown is not the start of the stored one');
  }

  it('HK-38: shows a plain note longer than 1,000 characters capped at 1,000', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', sidecarText({ kind: 'checkpoint', note: LONG_NOTE }));
    assertCapped((await listedInProject(h, PLAIN))?.note, LONG_NOTE);
  });

  it('HK-38: shows an archived note longer than 1,000 characters capped at 1,000', async () => {
    const h = archived();
    plantWithSidecar(h, sidecarText({ kind: 'checkpoint', note: LONG_NOTE }));
    assertCapped((await listedInProject(h, ARCHIVED))?.note, LONG_NOTE);
  });

  it('HK-38: shows a long note in the Current File listing capped at 1,000 characters', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', sidecarText({ kind: 'checkpoint', note: LONG_NOTE }));
    assertCapped((await listedForMain(h, PLAIN))?.note, LONG_NOTE);
  });

  it('HK-38: shows a note of exactly 1,000 characters whole', async () => {
    const h = archived();
    const note = 'x'.repeat(NOTE_LIMIT);
    writePlain(h, PLAIN, 'main', sidecarText({ kind: 'checkpoint', note }));
    assert.equal((await listedInProject(h, PLAIN))?.note, note);
  });

  it('HK-38: caps a long note of emoji without splitting a character in two', async () => {
    const h = archived();
    // One ASCII letter first, so a cut at 1,000 UTF-16 code units would fall inside an emoji.
    const note = 'a' + '\u{1F600}'.repeat(1500);
    writePlain(h, PLAIN, 'main', sidecarText({ kind: 'checkpoint', note }));
    const shown = (await listedInProject(h, PLAIN))?.note ?? '';
    assert.ok(shown.length > 0, 'the note is gone');
    assert.ok([...shown].length <= NOTE_LIMIT, `the note has ${[...shown].length} characters`);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(shown), false, 'the note ends in half a character');
  });

  it('HK-38: leaves a plain sidecar with a long note unchanged on disk after listing', async () => {
    const h = archived();
    const sidecar = sidecarText({ kind: 'checkpoint', note: LONG_NOTE });
    writePlain(h, PLAIN, 'main', sidecar);
    await h.core.listFiles(ALPHA);
    await h.core.listVersions(SRC);
    assert.equal(h.fs.text(PLAIN_SIDECAR), sidecar);
  });

  it('HK-38: leaves an archived sidecar with a long note unchanged in its archive after listing', async () => {
    const h = archived();
    const sidecar = sidecarText({ kind: 'checkpoint', note: LONG_NOTE });
    plantWithSidecar(h, sidecar);
    await h.core.listFiles(ALPHA);
    await h.core.listVersions(SRC);
    assert.equal(await h.archive.text(ARCHIVE, ENTRY + META), sidecar);
  });
});

describe('HK-38: archived sidecar entries that record a small size but store a lot', () => {
  /** The most bytes a sidecar entry may store: twice the bytes of a sidecar that is read (the manager's bound). */
  const STORED_LIMIT = 2 * SIDECAR_LIMIT;
  /** The size the forged record claims. */
  const CLAIMED_SIZE = 10;

  /**
   * Plants December's archive with `main.ts`'s version and a sidecar entry that stores `stored` bytes while its directory
   * record claims `CLAIMED_SIZE`, as a project-supplied archive can. Returns where the sidecar entry starts.
   */
  function plantForged(h: ArchiveHarness, entry: string, stored: number): number {
    const layout = zipLayout([
      { name: entry, data: 'main, archived' },
      { name: entry + META, data: paddedSidecar(stored) },
    ]);
    const bytes = new Uint8Array(layout.bytes);
    // The second central record follows the first (46 bytes and the name); its uncompressed size is at offset 24.
    const secondRecord = layout.directoryOffset + 46 + utf8(entry).byteLength;
    new DataView(bytes.buffer).setUint32(secondRecord + 24, CLAIMED_SIZE, true);
    h.fs.writeOutside(ARCHIVE, bytes);
    const [, sidecarOffset] = layout.offsets;
    assert.ok(sidecarOffset !== undefined, 'setup: the sidecar entry has no offset');
    return sidecarOffset;
  }

  it('HK-38: lists the version with the default label and never reads a sidecar entry that stores more than twice 64 KiB', async () => {
    const h = archived();
    const offset = plantForged(h, ENTRY, STORED_LIMIT + 1);
    assertDefaultLabel(await listedInProject(h, ARCHIVED));
    assert.equal(readsAt(h, ARCHIVE, offset), 0, 'the listing read the sidecar entry');
  });

  it('HK-38: gives versionAt the default label and never reads a sidecar entry that stores more than twice 64 KiB', async () => {
    const h = archived();
    const offset = plantForged(h, ENTRY, STORED_LIMIT + 1);
    assertDefaultLabel(await h.core.versionAt(ARCHIVED));
    assert.equal(readsAt(h, ARCHIVE, offset), 0, 'versionAt read the sidecar entry');
  });

  it('HK-38: a held save never reads a same-second sidecar entry that stores more than twice 64 KiB, and takes it for a plain version', async () => {
    const h = archived({ settings: { mergeWindow: 5 } });
    const heldEntry = `src/main_${stamp(2026, 12, 4, 12, 0, 2)}.ts`;
    h.now = NOW;
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('first'), time: NOW });
    h.now = NOW + 2 * SECOND + 400;
    await h.core.saveVersion(SRC, { kind: 'save', content: utf8('held'), time: NOW + 2 * SECOND + 400 });
    const offset = plantForged(h, heldEntry, STORED_LIMIT + 1);
    h.archive.files.clearCalls();
    await h.core.flushHeld();
    assert.equal(readsAt(h, ARCHIVE, offset), 0, 'the locked check read the sidecar entry');
  });

  it('HK-38: still reads a sidecar entry that stores exactly twice 64 KiB while it records a small size', async () => {
    const h = archived();
    const offset = plantForged(h, ENTRY, STORED_LIMIT);
    await listedInProject(h, ARCHIVED);
    assert.ok(readsAt(h, ARCHIVE, offset) > 0, 'the listing did not look at the sidecar entry');
  });
});

describe('HK-38: the sweep of agent checkpoints and the size of a plain sidecar', () => {
  /** An agent checkpoint label of exactly `size` bytes, padded with spaces, which JSON allows after the value. */
  function agentSidecar(size: number): string {
    const text = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });
    assert.ok(utf8(text).byteLength <= size, `setup: the label alone is larger than ${size} bytes`);
    return text + ' '.repeat(size - utf8(text).byteLength);
  }

  /** A quiet agent checkpoint of `main.ts` whose sidecar has `size` bytes; a minute old, so the sweep may take it. */
  function seeded(size: number): ArchiveHarness {
    const h = archived();
    writePlain(h, PLAIN, 'main, agent', agentSidecar(size), NOW - 60_000);
    return h;
  }

  it('HK-38: never reads an agent sidecar larger than 64 KiB while the sweep looks at it', async () => {
    const h = seeded(SIDECAR_LIMIT + 1);
    await h.core.sweep();
    assert.deepEqual(
      h.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === PLAIN_SIDECAR),
      [],
    );
  });

  it('HK-38: leaves a pair with an agent sidecar larger than 64 KiB plain, as not an agent label', async () => {
    const h = seeded(SIDECAR_LIMIT + 1);
    await h.core.sweep();
    assert.deepEqual([h.fs.isFile(PLAIN), h.fs.isFile(PLAIN_SIDECAR), h.fs.isFile(ARCHIVE)], [true, true, false]);
  });

  it('HK-38: still reads an agent sidecar of exactly 64 KiB and sweeps its pair into the archive', async () => {
    const h = seeded(SIDECAR_LIMIT);
    await h.core.sweep();
    assert.notDeepEqual(
      h.fs.callsOf('readFile', 'readFileUpTo').filter((call) => call.path === PLAIN_SIDECAR),
      [],
      'setup: the sidecar was not read',
    );
    assert.deepEqual([h.fs.isFile(PLAIN), h.fs.isFile(PLAIN_SIDECAR), h.fs.isFile(ARCHIVE)], [false, false, true]);
  });
});

describe('HK-38: a plain sidecar that grows past 64 KiB after its size was looked at', () => {
  /** A label that fits, as the stat before the read sees it. */
  const SMALL = sidecarText({ kind: 'checkpoint', note: 'small when looked at', source: 'agent' });
  /** What the sidecar holds by the time it is read: a valid label, 1 KiB past the limit. */
  const GROWN = paddedSidecar(SIDECAR_LIMIT + 1024, 'grew past the limit');

  /** Makes the sidecar grow to `GROWN` right before its next read, whole or bounded. Returns whether that read came. */
  function growBeforeRead(h: ArchiveHarness): { readonly ran: () => boolean } {
    let ran = false;
    h.fs.onNext(
      ['readFile', 'readFileUpTo'],
      (call) => call.path === PLAIN_SIDECAR,
      () => {
        ran = true;
        h.fs.writeOutside(PLAIN_SIDECAR, GROWN);
      },
    );
    return { ran: () => ran };
  }

  /** Fails unless the sidecar was never read whole, and every bounded read of it asked for and gave at most 64 KiB and one byte. */
  function assertReadUpToLimit(h: ArchiveHarness): void {
    assert.deepEqual(
      h.fs.callsOf('readFile').filter((call) => call.path === PLAIN_SIDECAR),
      [],
      'the sidecar was read whole',
    );
    const reads = h.fs.boundedReadsOf(PLAIN_SIDECAR);
    assert.ok(reads.length > 0, 'the sidecar was never read with a bound');
    for (const read of reads) {
      assert.ok(read.limit <= SIDECAR_LIMIT + 1, `a read asked for ${read.limit} bytes`);
      assert.ok(read.returned <= SIDECAR_LIMIT + 1, `a read gave ${read.returned} bytes`);
    }
  }

  it('HK-38: reads at most 64 KiB and one byte of it while listing the project, and gives the version the default label', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', SMALL);
    const hook = growBeforeRead(h);
    const listed = await listedInProject(h, PLAIN);
    assert.equal(hook.ran(), true, 'setup: the sidecar was never read');
    assertReadUpToLimit(h);
    assertDefaultLabel(listed);
  });

  it('HK-38: reads at most 64 KiB and one byte of it in the Current File listing, and gives the version the default label', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main', SMALL);
    const hook = growBeforeRead(h);
    const listed = await listedForMain(h, PLAIN);
    assert.equal(hook.ran(), true, 'setup: the sidecar was never read');
    assertReadUpToLimit(h);
    assertDefaultLabel(listed);
  });

  it('HK-38: reads at most 64 KiB and one byte of it while the sweep looks for agent labels, and leaves the pair plain', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main, agent', SMALL, NOW - 60_000);
    const hook = growBeforeRead(h);
    await h.core.sweep();
    assert.equal(hook.ran(), true, 'setup: the sidecar was never read');
    assertReadUpToLimit(h);
    assert.deepEqual([h.fs.isFile(PLAIN), h.fs.text(PLAIN_SIDECAR), h.fs.isFile(ARCHIVE)], [true, GROWN, false]);
  });

  it('HK-38: reads at most 64 KiB and one byte of a plain twin\'s sidecar when its archived row is deleted, and keeps the twin', async () => {
    const h = archived();
    writePlain(h, PLAIN, 'main, archived', SMALL);
    h.archive.plant(ARCHIVE, [
      { name: ENTRY, data: 'main, archived' },
      { name: ENTRY + META, data: SMALL },
    ]);
    const row = await listedForMain(h, ARCHIVED);
    assert.ok(row !== undefined, 'setup: the archived row is not listed');
    h.fs.clearCalls();
    const hook = growBeforeRead(h);
    await h.core.deleteVersions([row]);
    assert.equal(hook.ran(), true, 'setup: the delete never read the twin\'s sidecar');
    assertReadUpToLimit(h);
    assert.equal(h.fs.text(PLAIN), 'main, archived');
    assert.equal(h.fs.text(PLAIN_SIDECAR), GROWN);
  });
});
