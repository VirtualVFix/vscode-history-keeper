// How the store finds out whether the volume of a storage root folds case (HK-61): only proof that the case-swapped
// spelling reaches the same entry makes it fold. Two distinct folders whose names differ only by case, with the same type
// and mtime, are two folders on a disk that keeps case apart, and the archived histories under them stay apart in a
// listing, a delete and a purge.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { EntryStat } from '../../../src/core/storage/fileSystem';
import { VolumeCache } from '../../../src/core/storage/volume';
import { FakeFileSystem } from './fakeFileSystem';
import { ALPHA, harness, pathsOf, type ArchiveHarness } from './helpers';

const ROOT = '/w/alpha/.history';
/** The root's name with the case of each letter swapped: a folder of its own on a disk that keeps case apart. */
const SWAPPED_ROOT = '/w/alpha/.HISTORY';
const PROJECT = '/w/alpha';
const SWAPPED_PROJECT = '/w/ALPHA';
const ARCHIVE = `${ROOT}/history-2026-12.zip`;

const T1 = '20261201100000';
const T2 = '20261202100000';

/** One folder mtime, the same on two distinct folders. */
const SAME_MTIME = 1_765_000_000_000;

/** The source path of the archived history under `Src/`, and of the one under `src/`. */
const UPPER = '/w/alpha/Src/a.ts';
const LOWER = '/w/alpha/src/a.ts';
const UPPER_ENTRY = `Src/a_${T1}.ts`;
const LOWER_ENTRY = `src/a_${T2}.ts`;

/** `cafe` plus a combining accent (NFD, as macOS stores it) and the precomposed spelling (NFC, as a path from the host arrives). */
const CAFE_NFD = 'café';
const CAFE_NFC = 'café';

/** A folder named with a dotless i: lower-casing the case swap of `ıd` (`ID`) gives `id`, which is not `ıd`. */
const DOTLESS = '/w/ıd';

/**
 * The fake disk with folder mtimes a test sets: the plain fake stamps every folder 0, so a test can't tell "the same
 * mtime" from "no mtime" with it. A folder without a stamp keeps the fake's own answer. Every other call is the fake's.
 */
class StampedFolders extends FakeFileSystem {
  private readonly stamps = new Map<string, number>();

  /** Makes `folderPath` (as spelled here) stat with `mtime`. The folder must exist for the stamp to show. */
  stampFolder(folderPath: string, mtime: number): void {
    this.stamps.set(folderPath, mtime);
  }

  override async stat(filePath: string): Promise<EntryStat | undefined> {
    const found = await super.stat(filePath);
    const mtime = this.stamps.get(filePath);
    return found?.type === 'directory' && mtime !== undefined ? { ...found, mtime } : found;
  }
}

/**
 * A case-insensitive disk that also folds Unicode normalization, as macOS does: it keeps a name as it was created (here in
 * NFD) and answers a stat of the NFC spelling. The plain fake compares code points, so it can't tell the two spellings.
 */
class NormalizingDisk extends FakeFileSystem {
  constructor() {
    super({ caseInsensitive: true });
  }

  override async stat(filePath: string): Promise<EntryStat | undefined> {
    return super.stat(filePath.normalize('NFD'));
  }
}

/** Whether the probe of `fs` says the volume of `storageRoot` folds case. */
async function foldsCase(fs: FakeFileSystem, storageRoot = ROOT): Promise<boolean> {
  const cache = new VolumeCache({ fs, path: path.posix, platform: 'linux' });
  return (await cache.rulesOf(storageRoot)).foldsCase;
}

/** A disk that keeps case apart, with the root and a distinct folder of the swapped spelling next to it, both stamped `SAME_MTIME`. */
function distinctTwinOfRoot(): StampedFolders {
  const fs = new StampedFolders();
  fs.writeOutside(`${ROOT}/src/main_${T1}.ts`, 'in the root');
  fs.writeOutside(`${SWAPPED_ROOT}/notes.txt`, 'another folder');
  fs.stampFolder(ROOT, SAME_MTIME);
  fs.stampFolder(SWAPPED_ROOT, SAME_MTIME);
  return fs;
}

describe('VolumeCache: the case probe', () => {
  it('HK-61: says a volume keeps case apart when the swapped spelling of the root is a distinct folder with the same type and mtime', async () => {
    assert.equal(await foldsCase(distinctTwinOfRoot()), false);
  });

  it('HK-61: says a volume keeps case apart when the root is not made yet and the swapped spelling of the folder above is a distinct folder with the same mtime', async () => {
    const fs = new StampedFolders();
    fs.writeOutside(`${PROJECT}/src/a.ts`, 'source');
    fs.writeOutside(`${SWAPPED_PROJECT}/b.ts`, 'another project');
    fs.stampFolder(PROJECT, SAME_MTIME);
    fs.stampFolder(SWAPPED_PROJECT, SAME_MTIME);
    assert.equal(await foldsCase(fs), false);
  });

  it('HK-61: says a volume keeps case apart when nothing is at the swapped spelling of the root (control)', async () => {
    const fs = new StampedFolders();
    fs.writeOutside(`${ROOT}/src/main_${T1}.ts`, 'in the root');
    fs.stampFolder(ROOT, SAME_MTIME);
    assert.equal(await foldsCase(fs), false);
  });

  it('HK-61: says a volume keeps case apart when the swapped spelling of the root is a distinct folder with another mtime (control)', async () => {
    const fs = distinctTwinOfRoot();
    fs.stampFolder(SWAPPED_ROOT, SAME_MTIME + 1000);
    assert.equal(await foldsCase(fs), false);
  });

  it('HK-61: says a volume folds case when the swapped spelling of the root reaches the root itself (guard)', async () => {
    const fs = new FakeFileSystem({ caseInsensitive: true });
    fs.writeOutside(`${ROOT}/src/main_${T1}.ts`, 'in the root');
    assert.equal(await foldsCase(fs), true);
  });

  it('HK-61: says a volume folds case when the root is not made yet and the swapped spelling of the folder above reaches that folder (guard)', async () => {
    const fs = new FakeFileSystem({ caseInsensitive: true });
    fs.writeOutside(`${PROJECT}/src/a.ts`, 'source');
    assert.equal(await foldsCase(fs), true);
  });

  it('HK-61: says a volume folds case when the folder is stored in another case than the probed spelling (guard)', async () => {
    const fs = new FakeFileSystem({ caseInsensitive: true });
    fs.writeOutside(`/w/alpha/.History/src/main_${T1}.ts`, 'in the root');
    assert.equal(await foldsCase(fs), true);
  });

  it('HK-61: says a volume keeps case apart when two distinct folders have names that are no case swap of each other, like a dotless i and I', async () => {
    // Matching by the lower-cased name alone sees one entry (`ıd`) and takes it for a folder both spellings reach.
    const fs = new StampedFolders();
    fs.writeOutside(`${DOTLESS}/notes.txt`, 'one folder');
    fs.writeOutside('/w/ID/notes.txt', 'another folder');
    fs.stampFolder(DOTLESS, SAME_MTIME);
    fs.stampFolder('/w/ID', SAME_MTIME);
    assert.equal(await foldsCase(fs, `${DOTLESS}/.history`), false);
  });

  it('HK-61: says a volume folds case when the folder is stored in NFD and the probed spelling is NFC (guard)', async () => {
    // The two names are told apart only by their code points: an editor that normalizes the file would make the test vacuous.
    assert.equal(CAFE_NFD, CAFE_NFD.normalize('NFD'), 'setup: the NFD name is decomposed');
    assert.equal(CAFE_NFC, CAFE_NFC.normalize('NFC'), 'setup: the NFC name is precomposed');
    assert.notEqual(CAFE_NFD, CAFE_NFC, 'setup: the two spellings differ');
    const fs = new NormalizingDisk();
    fs.writeOutside(`/w/${CAFE_NFD}/src/a.ts`, 'source');
    assert.equal(await foldsCase(fs, `/w/${CAFE_NFC}/.history`), true);
  });

  it('HK-61: says a volume keeps case apart when the swapped spelling is gone between the stat and the listing', async () => {
    const fs = distinctTwinOfRoot();
    fs.onNext(
      'readDirectory',
      (call) => call.path === '/w/alpha',
      () => fs.deleteOutside(SWAPPED_ROOT),
    );
    assert.equal(await foldsCase(fs), false);
  });
});

describe('HistoryCore archives: two histories whose folders differ only by case, on a probed volume (HK-61)', () => {
  /**
   * December's archive with a version of `Src/a.ts` (T1) and one of `src/a.ts` (T2), on a probed volume: `fs` decides
   * whether the two folders are one.
   */
  function twoSpellings(fs: FakeFileSystem, settings: { daysLimit?: number; maxVersionsPerFile?: number } = {}): ArchiveHarness {
    const h = harness({ fs, settings, archive: { volumeOf: 'probe' } });
    h.archive.plant(ARCHIVE, [
      { name: UPPER_ENTRY, data: 'upper' },
      { name: LOWER_ENTRY, data: 'lower' },
    ]);
    return h;
  }

  /** A disk that keeps case apart, with a distinct `.HISTORY` folder next to the root and the same mtime on both. */
  function caseSensitiveWithTwin(): StampedFolders {
    const fs = new StampedFolders();
    fs.writeOutside(`${SWAPPED_ROOT}/notes.txt`, 'another folder');
    fs.stampFolder(ROOT, SAME_MTIME);
    fs.stampFolder(SWAPPED_ROOT, SAME_MTIME);
    return fs;
  }

  it('HK-61: lists Src/a.ts and src/a.ts as two files when a distinct folder of the swapped root spelling has the same mtime', async () => {
    const h = twoSpellings(caseSensitiveWithTwin());
    const sources = (await h.core.listFiles(ALPHA)).map((file) => file.sourcePath);
    assert.deepEqual([...sources].sort(), [UPPER, LOWER].sort());
  });

  it('HK-61: lists only the src/ entry for src/a.ts when a distinct folder of the swapped root spelling has the same mtime', async () => {
    const h = twoSpellings(caseSensitiveWithTwin());
    assert.deepEqual(pathsOf(await h.core.listVersions(LOWER)), [`${ARCHIVE}/${LOWER_ENTRY}`]);
  });

  it('HK-61: keeps the Src/ entry and its bytes when Delete File History deletes src/a.ts, with a distinct same-mtime folder of the swapped root spelling', async () => {
    const h = twoSpellings(caseSensitiveWithTwin());
    await h.core.deleteFileHistory(LOWER);
    assert.deepEqual(await h.archive.names(ARCHIVE), [UPPER_ENTRY]);
    assert.equal(await h.archive.text(ARCHIVE, UPPER_ENTRY), 'upper');
  });

  it('HK-61: keeps the newest version of each of Src/a.ts and src/a.ts in a purge with maxVersionsPerFile 1, with a distinct same-mtime folder of the swapped root spelling', async () => {
    const h = twoSpellings(caseSensitiveWithTwin(), { daysLimit: 0, maxVersionsPerFile: 1 });
    await h.core.purge();
    assert.deepEqual((await h.archive.names(ARCHIVE))?.sort(), [UPPER_ENTRY, LOWER_ENTRY].sort());
  });

  it('HK-61: still lists Src/a.ts and src/a.ts as one file on a disk that ignores case (guard)', async () => {
    const h = twoSpellings(new FakeFileSystem({ caseInsensitive: true }));
    const files = await h.core.listFiles(ALPHA);
    assert.equal(files.length, 1, JSON.stringify(files.map((file) => file.sourcePath)));
    assert.deepEqual(pathsOf(files[0]?.versions ?? []), [`${ARCHIVE}/${LOWER_ENTRY}`, `${ARCHIVE}/${UPPER_ENTRY}`]);
  });
});
