// The storage count walks every root of every owner through the read-only census port: files with history, plain
// versions and versions in zips, the size on disk, the oldest and newest version. It stops when cancelled and never
// holds the event loop.
import * as assert from 'node:assert/strict';
import { countHistory, type CensusResult } from '../../../src/core/metrics/census';
import { parseTimestamp } from '../../../src/core/storage/names';
import { FakeCensusTree } from './fakeCensusPort';

const APP = '/work/app/.history';
const EXTERNAL = '/store/_external';

const T0 = '20250102030405';
const T1 = '20261001120000';
const T2 = '20261101083000';
const T3 = '20261205174510';

function timeOf(timestamp: string): number {
  const time = parseTimestamp(timestamp);
  assert.ok(time !== undefined, `bad timestamp ${timestamp}`);
  return time;
}

/** Counts `tree` to the end and fails when the count gives no result. */
async function counted(tree: FakeCensusTree): Promise<CensusResult> {
  const result = await countHistory(tree.port(), { cancel: { cancelled: false } });
  assert.ok(result, 'the count gave no result');
  return result;
}

function ownerOf(result: CensusResult, name: string): CensusResult['owners'][number] {
  const owner = result.owners.find((candidate) => candidate.name === name);
  assert.ok(owner, `no owner ${name} in ${result.owners.map((candidate) => candidate.name).join(', ')}`);
  return owner;
}

describe('countHistory', () => {
  it('lists every owner in the order the port gives them, with nothing counted where no root exists', async () => {
    const result = await counted(new FakeCensusTree().owner('app', APP).owner('_external', EXTERNAL));
    assert.deepEqual(
      result.owners.map((owner) => owner.name),
      ['app', '_external'],
    );
    for (const counts of [...result.owners, result.total]) {
      assert.equal(counts.files, 0);
      assert.equal(counts.versions, 0);
      assert.equal(counts.plainVersions, 0);
      assert.equal(counts.zippedVersions, 0);
      assert.equal(counts.bytes, 0);
      assert.equal(counts.oldest, undefined);
      assert.equal(counts.newest, undefined);
    }
    assert.equal(result.zipsNeedingRepair, 0);
  });

  it('counts files with history and versions per owner, a project and _external', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .owner('_external', EXTERNAL)
      .file(`${APP}/src/a_${T1}.ts`)
      .file(`${APP}/src/a_${T2}.ts`)
      .file(`${APP}/b_${T1}.txt`)
      .file(`${EXTERNAL}/home/me/x_${T3}.md`);
    const result = await counted(tree);
    assert.deepEqual([ownerOf(result, 'app').files, ownerOf(result, 'app').versions], [2, 3]);
    assert.deepEqual([ownerOf(result, '_external').files, ownerOf(result, '_external').versions], [1, 1]);
    assert.deepEqual([result.total.files, result.total.versions, result.total.plainVersions], [3, 4, 4]);
  });

  it('tells files apart by folder, name and extension', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T1}.ts`)
      .file(`${APP}/lib/a_${T1}.ts`)
      .file(`${APP}/src/a_${T1}.js`)
      .file(`${APP}/src/a_${T2}.js`);
    const result = await counted(tree);
    assert.equal(result.total.files, 3);
    assert.equal(result.total.versions, 4);
  });

  it('counts versions of files with non-ASCII names, dot files and files without an extension', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/docs/résumé_${T1}.md`)
      .file(`${APP}/docs/résumé_${T2}.md`)
      .file(`${APP}/日本語_${T1}.txt`)
      .file(`${APP}/.env_${T1}`)
      .file(`${APP}/Makefile_${T1}`);
    const result = await counted(tree);
    assert.equal(result.total.files, 4);
    assert.equal(result.total.versions, 5);
  });

  it('does not count sidecars, temp files or other files as versions', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T1}.ts`)
      .file(`${APP}/src/a_${T1}.ts.meta.json`)
      .file(`${APP}/src/a_${T2}.ts.x1y2.hk-tmp`)
      .file(`${APP}/project.json`)
      .file(`${APP}/src/notes.txt`)
      .file(`${APP}/src/a_2026100112000.ts`);
    const result = await counted(tree);
    assert.equal(result.total.versions, 1);
    assert.equal(result.total.files, 1);
  });

  it('sums the size of every file in the roots, sidecars, zips and other files included', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .owner('_external', EXTERNAL)
      .file(`${APP}/src/a_${T1}.ts`, 100)
      .file(`${APP}/src/a_${T1}.ts.meta.json`, 20)
      .file(`${APP}/project.json`, 30)
      .file(`${APP}/notes.txt`, 5)
      .archive(APP, 'history-2026-11.zip', [`src/a_${T2}.ts`], 1000)
      .file(`${EXTERNAL}/home/x_${T3}.md`, 7);
    const result = await counted(tree);
    assert.equal(ownerOf(result, 'app').bytes, 1155);
    assert.equal(ownerOf(result, '_external').bytes, 7);
    assert.equal(result.total.bytes, 1162);
  });

  it('counts the versions in zips apart from plain versions', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T3}.ts`)
      .archive(APP, 'history-2026-10.zip', [`src/b_${T1}.ts`, `src/c_${T1}.ts`])
      .archive(APP, 'history-2026-11.zip', [`src/b_${T2}.ts`]);
    const result = await counted(tree);
    assert.equal(result.total.plainVersions, 1);
    assert.equal(result.total.zippedVersions, 3);
    assert.equal(result.total.versions, 4);
    assert.equal(result.total.files, 3);
  });

  it('counts a file with both plain and zipped versions once', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T2}.ts`)
      .file(`${APP}/b_${T2}.txt`)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T1}.ts`, `b_${T1}.txt`]);
    const result = await counted(tree);
    assert.equal(result.total.files, 2);
    assert.equal(result.total.versions, 4);
    assert.deepEqual([result.total.plainVersions, result.total.zippedVersions], [2, 2]);
  });

  it('does not count the sidecar entries of a zip as versions', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T1}.ts`, `src/a_${T1}.ts.meta.json`, `src/orphan_${T0}.ts.meta.json`]);
    const result = await counted(tree);
    assert.equal(result.total.zippedVersions, 1);
    assert.equal(result.total.files, 1);
  });

  it('counts a file once when two roots of one owner both hold it, as during a storage move', async () => {
    const moved = '/store/app-1a2b3c4d';
    const tree = new FakeCensusTree()
      .owner('app', APP, moved)
      .file(`${APP}/src/a_${T1}.ts`)
      .file(`${moved}/src/a_${T2}.ts`)
      .file(`${moved}/src/only-here_${T2}.ts`);
    const result = await counted(tree);
    assert.equal(ownerOf(result, 'app').files, 2);
    assert.equal(ownerOf(result, 'app').versions, 3);
  });

  it('gives the oldest and newest version time per owner and in total, plain and zipped alike', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .owner('_external', EXTERNAL)
      .file(`${APP}/src/a_${T2}.ts`)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T1}.ts`])
      .file(`${EXTERNAL}/home/x_${T3}.md`);
    const result = await counted(tree);
    assert.deepEqual([ownerOf(result, 'app').oldest, ownerOf(result, 'app').newest], [timeOf(T1), timeOf(T2)]);
    assert.deepEqual([ownerOf(result, '_external').oldest, ownerOf(result, '_external').newest], [timeOf(T3), timeOf(T3)]);
    assert.deepEqual([result.total.oldest, result.total.newest], [timeOf(T1), timeOf(T3)]);
  });

  it('counts zips that need repair on their own line and none of their entries', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .owner('_external', EXTERNAL)
      .brokenArchive(APP, 'history-2026-09.zip', 500)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T1}.ts`], 300)
      .brokenArchive(EXTERNAL, 'history-2026-11.zip', 200);
    const result = await counted(tree);
    assert.equal(result.zipsNeedingRepair, 2);
    assert.equal(result.total.zippedVersions, 1);
    assert.equal(result.total.files, 1);
    assert.equal(result.total.bytes, 1000, 'a zip that needs repair is still a file on disk');
  });

  it('does not walk into links to folders or count links to files', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T1}.ts`)
      .link(`${APP}/loop`, 'symlink')
      .link(`${APP}/src/linked_${T2}.ts`, 'fileLink');
    const result = await counted(tree);
    assert.equal(result.total.versions, 1);
    assert.ok(!tree.pathsOf('readDirectory').some((folder) => folder.startsWith(`${APP}/loop`)), tree.pathsOf('readDirectory').join('\n'));
  });

  it('counts no size for a file gone between its listing and its stat', async () => {
    const tree = new FakeCensusTree().owner('app', APP).file(`${APP}/src/a_${T1}.ts`, 40).vanished(`${APP}/src/gone_${T1}.ts`);
    const result = await counted(tree);
    assert.equal(result.total.bytes, 40);
  });

  it('touches nothing on the port but owners, readDirectory, stat and archiveIndexes', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T1}.ts`)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T0}.ts`]);
    const touched = new Set<string>();
    const port = new Proxy(tree.port(), {
      get(target, key, receiver): unknown {
        touched.add(String(key));
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const result = await countHistory(port, { cancel: { cancelled: false } });
    assert.equal(result?.total.versions, 2);
    const allowed = ['owners', 'readDirectory', 'stat', 'archiveIndexes'];
    assert.deepEqual(
      [...touched].filter((key) => !allowed.includes(key)),
      [],
    );
  });

  it('reads nothing and gives no result when cancelled before it starts', async () => {
    const tree = new FakeCensusTree().owner('app', APP).file(`${APP}/src/a_${T1}.ts`).archive(APP, 'history-2026-10.zip', [`src/a_${T0}.ts`]);
    const result = await countHistory(tree.port(), { cancel: { cancelled: true } });
    assert.equal(result, undefined);
    assert.deepEqual(
      tree.calls.filter((call) => call.op !== 'owners'),
      [],
    );
  });

  it('stops walking when cancelled mid-walk: no folder listed and no file stat-ed after that', async () => {
    const tree = new FakeCensusTree().owner('app', APP).owner('_external', EXTERNAL);
    for (const folder of ['a', 'b', 'c', 'd']) {
      for (let i = 0; i < 5; i++) {
        tree.file(`${APP}/${folder}/f${i}_${T1}.ts`);
      }
    }
    tree.file(`${EXTERNAL}/home/x_${T3}.md`);
    const cancel = { cancelled: false };
    let cancelledAt = -1;
    let listings = 0;
    tree.beforeCall = (call) => {
      if (call.op === 'readDirectory' && ++listings === 3) {
        cancel.cancelled = true;
        cancelledAt = tree.calls.length;
      }
    };
    const result = await countHistory(tree.port(), { cancel });
    assert.equal(result, undefined);
    assert.ok(cancelledAt >= 0, 'the walk listed fewer than three folders');
    const after = tree.calls.slice(cancelledAt + 1).filter((call) => call.op !== 'owners');
    assert.deepEqual(after, [], 'calls after the cancel');
  });

  it('stops reading zips when cancelled between two of them', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .archive(APP, 'history-2026-09.zip', [`a_${T0}.ts`])
      .archive(APP, 'history-2026-10.zip', [`a_${T1}.ts`])
      .archive(APP, 'history-2026-11.zip', [`a_${T2}.ts`]);
    const cancel = { cancelled: false };
    let cancelledAt = -1;
    tree.beforeCall = (call) => {
      if (call.op === 'archive' && call.path.endsWith('history-2026-10.zip')) {
        cancel.cancelled = true;
        cancelledAt = tree.calls.length;
      }
    };
    const result = await countHistory(tree.port(), { cancel });
    assert.equal(result, undefined);
    assert.ok(cancelledAt >= 0, 'the count never reached the second zip');
    assert.ok(!tree.pathsOf('archive').some((archive) => archive.endsWith('history-2026-11.zip')), 'the third zip was read');
    const after = tree.calls.slice(cancelledAt + 1).filter((call) => call.op !== 'owners');
    assert.deepEqual(after, [], 'calls after the cancel');
  });

  it('keeps at most 32 stats in flight', async () => {
    const tree = new FakeCensusTree().owner('app', APP);
    for (let i = 0; i < 100; i++) {
      tree.file(`${APP}/src/f${i}_${T1}.ts`);
    }
    tree.slowStats = true;
    const result = await counted(tree);
    assert.equal(result.total.versions, 100);
    assert.ok(tree.maxInFlight <= 32, `${tree.maxInFlight} stats in flight at once`);
  });

  it('lets other work run while it counts', async () => {
    const tree = new FakeCensusTree().owner('app', APP);
    for (let folder = 0; folder < 30; folder++) {
      for (let i = 0; i < 100; i++) {
        tree.file(`${APP}/d${folder}/f${i}_${T1}.ts`);
      }
    }
    let otherWorkRan = false;
    setImmediate(() => {
      otherWorkRan = true;
    });
    const result = await countHistory(tree.port(), { cancel: { cancelled: false } });
    assert.equal(result?.total.versions, 3000);
    assert.ok(otherWorkRan, 'the count ran to the end without giving the event loop a turn');
  });

  it('reports running totals while it counts', async () => {
    const tree = new FakeCensusTree().owner('app', APP).owner('_external', EXTERNAL);
    for (let i = 0; i < 40; i++) {
      tree.file(`${APP}/src/f${i}_${T1}.ts`, 10);
    }
    for (let i = 0; i < 10; i++) {
      tree.file(`${EXTERNAL}/home/g${i}_${T2}.ts`, 10);
    }
    const progress: CensusResult[] = [];
    const result = await countHistory(tree.port(), { cancel: { cancelled: false }, progressMs: 0, onProgress: (running) => progress.push(running) });
    assert.ok(result, 'the count gave no result');
    assert.ok(progress.length > 0, 'no progress was reported');
    assert.ok(
      progress.some((running) => running.total.bytes < result.total.bytes),
      `every progress report already had the final size: ${progress.map((running) => running.total.bytes).join(', ')}`,
    );
    for (let i = 1; i < progress.length; i++) {
      const [before, now] = [progress[i - 1], progress[i]];
      assert.ok(before && now && now.total.bytes >= before.total.bytes && now.total.versions >= before.total.versions, `progress went back at report ${i}`);
    }
    for (const running of progress) {
      assert.ok(running.total.versions <= result.total.versions && running.total.bytes <= result.total.bytes, 'a progress report went past the final totals');
    }
  });
});

// A count that meets a folder or a file it can't read goes on and says so in `foldersUnreadable`; only what still
// throws (the archive listing, the owners) fails the whole count, which the page then shows as failed.
describe('countHistory: what it can not read', () => {
  it('reports no unreadable folder when every folder was read', async () => {
    const result = await counted(new FakeCensusTree().owner('app', APP).file(`${APP}/src/a_${T1}.ts`));
    assert.equal(result.foldersUnreadable, 0);
  });

  it("skips a folder it can't list, counts it under foldersUnreadable and counts the rest", async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/a/x_${T1}.ts`, 10)
      .unreadableFolder(`${APP}/locked`)
      .file(`${APP}/locked/hidden_${T1}.ts`, 1000)
      .file(`${APP}/z/y_${T2}.ts`, 10);
    const result = await counted(tree);
    assert.equal(result.foldersUnreadable, 1);
    assert.equal(result.total.versions, 2);
    assert.equal(result.total.files, 2);
    assert.equal(result.total.bytes, 20);
  });

  it("goes on with the other owners after a storage root it can't list", async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .owner('_external', EXTERNAL)
      .unreadableFolder(APP)
      .file(`${APP}/src/a_${T1}.ts`)
      .file(`${EXTERNAL}/home/x_${T3}.md`, 7);
    const result = await counted(tree);
    assert.equal(result.foldersUnreadable, 1);
    assert.equal(ownerOf(result, 'app').versions, 0);
    assert.equal(ownerOf(result, '_external').versions, 1);
    assert.equal(ownerOf(result, '_external').bytes, 7);
  });

  it("counts every folder it can't list once, across owners", async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .owner('_external', EXTERNAL)
      .unreadableFolder(`${APP}/one`)
      .unreadableFolder(`${APP}/two/deeper`)
      .file(`${APP}/two/b_${T1}.ts`)
      .unreadableFolder(`${EXTERNAL}/home`);
    const result = await counted(tree);
    assert.equal(result.foldersUnreadable, 3);
    assert.equal(result.total.versions, 1);
  });

  it('counts a folder whose listing fails with any error, not only a denied one', async () => {
    const tree = new FakeCensusTree().owner('app', APP).unreadableFolder(`${APP}/io`, 'EIO').unreadableFolder(`${APP}/busy`, 'EBUSY').file(`${APP}/a_${T1}.ts`);
    const result = await counted(tree);
    assert.equal(result.foldersUnreadable, 2);
    assert.equal(result.total.versions, 1);
  });

  it('reads the zips of a root after a folder in it could not be listed', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .unreadableFolder(`${APP}/locked`)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T1}.ts`, `src/b_${T1}.ts`]);
    const result = await counted(tree);
    assert.equal(result.foldersUnreadable, 1);
    assert.equal(result.total.zippedVersions, 2);
  });

  it('shows the unreadable folders in the running totals too', async () => {
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .unreadableFolder(`${APP}/locked`)
      .file(`${APP}/a/x_${T1}.ts`)
      .file(`${APP}/z/y_${T1}.ts`)
      .archive(APP, 'history-2026-10.zip', [`src/a_${T0}.ts`]);
    const progress: CensusResult[] = [];
    const result = await countHistory(tree.port(), { cancel: { cancelled: false }, progressMs: 0, onProgress: (running) => progress.push(running) });
    assert.equal(result?.foldersUnreadable, 1);
    assert.ok(
      progress.some((running) => running.foldersUnreadable === 1),
      `no progress report had the unreadable folder: ${progress.map((running) => running.foldersUnreadable).join(', ')}`,
    );
  });

  it('counts a version whose stat fails, without its size, and goes on', async () => {
    // The file is there (its folder listed it), so it is a version; only its size is unknown. It is no folder, so the
    // unreadable folders stay at 0.
    const tree = new FakeCensusTree()
      .owner('app', APP)
      .file(`${APP}/src/a_${T1}.ts`, 40)
      .unstatableFile(`${APP}/src/b_${T2}.ts`, 50)
      .file(`${APP}/src/c_${T3}.ts`, 2);
    const result = await counted(tree);
    assert.equal(result.total.versions, 3);
    assert.equal(result.total.plainVersions, 3);
    assert.equal(result.total.files, 3);
    assert.equal(result.total.bytes, 42);
    assert.equal(result.total.newest, timeOf(T3));
    assert.equal(result.foldersUnreadable, 0);
  });

  it('adds no size and no version for another file whose stat fails', async () => {
    const tree = new FakeCensusTree().owner('app', APP).file(`${APP}/src/a_${T1}.ts`, 40).unstatableFile(`${APP}/src/a_${T1}.ts.meta.json`, 30, 'EIO');
    const result = await counted(tree);
    assert.equal(result.total.versions, 1);
    assert.equal(result.total.bytes, 40);
  });

  it('rejects when the zips of a root can not be listed, so the page can show the count failed', async () => {
    const tree = new FakeCensusTree().owner('app', APP).file(`${APP}/src/a_${T1}.ts`).archive(APP, 'history-2026-10.zip', [`src/a_${T0}.ts`]).failingArchives(APP);
    await assert.rejects(countHistory(tree.port(), { cancel: { cancelled: false } }), /EIO/);
  });
});
