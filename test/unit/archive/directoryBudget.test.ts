// HK-36: the writer must never publish an archive its own reader rejects. Long, valid entry names can push the central
// directory past `readMaxDirectoryBytes` while the entry count and the file size stay far under the writer's limits.
// With a small injected budget: an append that would pass it throws `full` before the file changes, every part a run of
// appends publishes cold-opens with all its entries, and a rewrite (adding or renaming) or a recovery that can't fit
// keeps the original file.
import * as assert from 'node:assert/strict';
import { Archives } from '../../../src/core/archive/archives';
import { CENTRAL_HEADER_LENGTH, LOCAL_EXTRA_LENGTH } from '../../../src/core/archive/format';
import type { NewEntry } from '../../../src/core/archive/format';
import { ArchiveError } from '../../../src/core/archive/ports';
import type { ArchiveTunables } from '../../../src/core/archive/ports';
import { RecordingLog, SMALL_TUNABLES, archiveError } from './lockTestKit';
import { FakeClock, FakeHost, MemoryArchiveFiles } from './memoryFiles';
import { FOLDER, buildArchive, capsOf, entry, entryBytes, namesOf, reread, utf8 } from './writerHelpers';

const PART_1 = `${FOLDER}/history-2026-12.zip`;
const PART_2 = `${FOLDER}/history-2026-12.2.zip`;
const PART_3 = `${FOLDER}/history-2026-12.3.zip`;

/** Every entry name in these tests has this many UTF-8 bytes. */
const NAME_BYTES = 100;
/** One directory record of ours for such a name: fixed header, name, our extended timestamp. */
const RECORD_BYTES = CENTRAL_HEADER_LENGTH + NAME_BYTES + LOCAL_EXTRA_LENGTH;
/** The injected directory budget: exactly three records fit, a fourth passes it. */
const BUDGET = 3 * RECORD_BYTES;

/** The tunables of every test: the lock timings of the kit, the small budget, the writer's own limits left at their defaults. */
const TUNABLES: ArchiveTunables = { ...SMALL_TUNABLES, readMaxDirectoryBytes: BUDGET };

/** A valid entry name of exactly `NAME_BYTES` UTF-8 bytes, numbered `i`. */
function longName(i: number): string {
  const name = `src/${'x'.repeat(NAME_BYTES - 10)}_${String(i).padStart(2, '0')}.ts`;
  assert.equal(utf8(name).length, NAME_BYTES, 'setup: the name has its byte length');
  return name;
}

/** A valid entry name of exactly `NAME_BYTES` UTF-8 bytes made of two-byte characters, so it has far fewer characters. */
function wideName(i: number): string {
  const name = `src/${'é'.repeat((NAME_BYTES - 10) / 2)}_${String(i).padStart(2, '0')}.ts`;
  assert.equal(utf8(name).length, NAME_BYTES, 'setup: the name has its byte length');
  return name;
}

function longEntry(i: number): NewEntry {
  return entry(longName(i), `version ${i}`);
}

interface Setup {
  readonly files: MemoryArchiveFiles;
  readonly archives: Archives;
}

/** An `Archives` with the small budget on a fresh port, with `entries` already in PART_1 (built without the writer). */
function setup(entries: readonly NewEntry[] = [], options: { noDirectory?: boolean } = {}): Setup {
  const clock = new FakeClock();
  const files = new MemoryArchiveFiles(clock);
  if (entries.length > 0) {
    files.put(PART_1, buildArchive(entries, options).bytes);
  }
  const archives = new Archives({ files, host: new FakeHost(clock), log: new RecordingLog(), tunables: TUNABLES });
  return { files, archives };
}

/** Asserts the file at `path` still has exactly `expected`, compared as hex for a readable diff. */
function assertUnchanged(files: MemoryArchiveFiles, path: string, expected: Uint8Array | undefined): void {
  assert.ok(expected !== undefined, 'setup: the file existed');
  const now = files.get(path);
  assert.ok(now !== undefined, `${path} is missing`);
  assert.equal(Buffer.from(now).toString('hex'), Buffer.from(expected).toString('hex'), `${path} changed`);
}

/** Opens the archive at `path` cold, with the reader and the small budget, and gives each entry's name and text. */
async function coldContents(files: MemoryArchiveFiles, path: string): Promise<Record<string, string>> {
  const caps = capsOf(TUNABLES);
  const archive = await reread(files, path, caps);
  const handle = await files.openRead(path);
  assert.ok(handle !== undefined, `${path} is missing`);
  try {
    const out: Record<string, string> = {};
    for (const [name, bytes] of await entryBytes(handle, archive, caps)) {
      assert.ok(bytes !== undefined, `entry ${name} of ${path} is unreadable`);
      out[name] = new TextDecoder().decode(bytes);
    }
    return out;
  } finally {
    await handle.close();
  }
}

/** Name to text of entries, the form `coldContents` gives. */
function textsOf(entries: readonly NewEntry[]): Record<string, string> {
  return Object.fromEntries(entries.map((e) => [e.name, new TextDecoder().decode(e.data)]));
}

describe('Archives: the central directory stays within the read budget (HK-36)', () => {
  describe('append', () => {
    it('HK-36: an append whose directory would pass the budget throws full', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      await assert.rejects(
        s.archives.update(PART_1, (w) => w.append([longEntry(3)], 'fail')),
        archiveError('full'),
      );
    });

    it('HK-36: an append refused over the budget leaves the archive with exactly its old bytes', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      const before = s.files.get(PART_1);
      await s.archives.update(PART_1, (w) => w.append([longEntry(3)], 'fail')).catch((error: unknown) => {
        assert.ok(error instanceof ArchiveError, `expected an ArchiveError, got ${String(error)}`);
      });
      assertUnchanged(s.files, PART_1, before);
    });

    it('HK-36: an append of several items that together pass the budget writes none of them', async () => {
      const s = setup([longEntry(0), longEntry(1)]);
      const before = s.files.get(PART_1);
      await assert.rejects(
        s.archives.update(PART_1, (w) => w.append([longEntry(2), longEntry(3)], 'fail')),
        archiveError('full'),
      );
      assertUnchanged(s.files, PART_1, before);
    });

    it('HK-36: the budget counts name bytes, not characters: an append of two-byte-character names past it throws full', async () => {
      const s = setup([entry(wideName(0), 'zero'), entry(wideName(1), 'one'), entry(wideName(2), 'two')]);
      await assert.rejects(
        s.archives.update(PART_1, (w) => w.append([entry(wideName(3), 'three')], 'fail')),
        archiveError('full'),
      );
    });

    it('HK-36: an append whose directory lands exactly on the budget is written and cold-opens with every entry', async () => {
      const s = setup([longEntry(0), longEntry(1)]);
      await s.archives.update(PART_1, (w) => w.append([longEntry(2)], 'fail'));
      assert.deepEqual(await coldContents(s.files, PART_1), textsOf([longEntry(0), longEntry(1), longEntry(2)]));
    });

    it('HK-36: every part a run of appends publishes, moving on at full as a save does, cold-opens with all its entries', async () => {
      const s = setup();
      const parts = [PART_1, PART_2, PART_3];
      let part = 0;
      for (let i = 0; i < 7; i++) {
        for (;;) {
          const target = parts[part];
          assert.ok(target !== undefined, `entry ${i} found no part with room`);
          try {
            await s.archives.update(target, (w) => w.append([longEntry(i)], 'fail'));
            break;
          } catch (error) {
            if (!(error instanceof ArchiveError) || error.kind !== 'full') {
              throw error;
            }
            part += 1;
          }
        }
      }
      const published: Record<string, Record<string, string>> = {};
      for (const path of parts.filter((p) => s.files.has(p))) {
        published[path] = await coldContents(s.files, path);
      }
      assert.deepEqual(published, {
        [PART_1]: textsOf([longEntry(0), longEntry(1), longEntry(2)]),
        [PART_2]: textsOf([longEntry(3), longEntry(4), longEntry(5)]),
        [PART_3]: textsOf([longEntry(6)]),
      });
    });
  });

  describe('rewrite', () => {
    it('HK-36: a rewrite that adds entries past the budget throws full', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      await assert.rejects(
        s.archives.update(PART_1, (w) => w.rewrite({ add: [longEntry(3)] })),
        archiveError('full'),
      );
    });

    it('HK-36: a rewrite that adds entries past the budget keeps the original file', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      const before = s.files.get(PART_1);
      await s.archives.update(PART_1, (w) => w.rewrite({ add: [longEntry(3)] })).catch((error: unknown) => {
        assert.ok(error instanceof ArchiveError, `expected an ArchiveError, got ${String(error)}`);
      });
      assertUnchanged(s.files, PART_1, before);
    });

    it('HK-36: a rewrite that renames an entry to a longer name past the budget throws full', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      const longer = `${longName(2)}x`;
      await assert.rejects(
        s.archives.update(PART_1, (w) => w.rewrite({ rename: new Map([[longName(2), longer]]) })),
        archiveError('full'),
      );
    });

    it('HK-36: a rewrite that renames an entry to a longer name past the budget keeps the original file', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      const before = s.files.get(PART_1);
      const longer = `${longName(2)}x`;
      await s.archives.update(PART_1, (w) => w.rewrite({ rename: new Map([[longName(2), longer]]) })).catch((error: unknown) => {
        assert.ok(error instanceof ArchiveError, `expected an ArchiveError, got ${String(error)}`);
      });
      assertUnchanged(s.files, PART_1, before);
    });

    it('HK-36: a rename rewrite that stays within the budget cold-opens with every entry under its new name', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)]);
      // Same byte length, so the directory keeps its size: exactly on the budget.
      const renamed = longName(2).replace('_02.ts', '_09.ts');
      await s.archives.update(PART_1, (w) => w.rewrite({ rename: new Map([[longName(2), renamed]]) }));
      assert.deepEqual(await coldContents(s.files, PART_1), {
        ...textsOf([longEntry(0), longEntry(1)]),
        [renamed]: 'version 2',
      });
    });
  });

  describe('recovery', () => {
    it('HK-36: a recovery whose rebuilt directory would pass the budget keeps the torn file as it was', async () => {
      // Four whole local entries and no directory, as a torn append leaves them: a rebuilt directory would hold four records.
      const s = setup([longEntry(0), longEntry(1), longEntry(2), longEntry(3)], { noDirectory: true });
      const before = s.files.get(PART_1);
      await s.archives.recover(PART_1).catch((error: unknown) => {
        assert.ok(error instanceof ArchiveError, `expected an ArchiveError, got ${String(error)}`);
      });
      assertUnchanged(s.files, PART_1, before);
    });

    it('HK-36: a recovery whose rebuilt directory fits the budget cold-opens with every entry', async () => {
      const s = setup([longEntry(0), longEntry(1), longEntry(2)], { noDirectory: true });
      await s.archives.recover(PART_1);
      assert.deepEqual(namesOf(await reread(s.files, PART_1, capsOf(TUNABLES))), [longName(0), longName(1), longName(2)]);
    });
  });
});
