// The recheck residuals of the storage writes over the fake disk: a folder that takes a new version's name before its
// rename (HK-05), an independent version and label that arrive at a move's destination after it was listed (HK-06),
// and a cross-volume copy that stops part way, then a retry (HK-28).
import * as assert from 'node:assert/strict';
import type { SaveOutcome } from '../../../src/contracts';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import type { ProjectInfo } from '../../../src/model';
import { FakeFileSystem, type FsCall, type FsOperation } from './fakeFileSystem';
import { assertReadStopsAt, growBeforeRead, GROWN, type Growth } from './growingFiles';
import { NOW_STAMP, harness, savedVersion, sidecarText, utf8 } from './helpers';

const HIST = '/w/alpha/.history';
const DIR = `${HIST}/src`;
const SRC = '/w/alpha/src/main.ts';
const T1 = '20261201090000';
const V_NOW = `${DIR}/main_${NOW_STAMP}.ts`;

/** What a save ended with: its outcome, or the error it rejected with. */
async function settle(promise: Promise<SaveOutcome>): Promise<SaveOutcome | Error> {
  return promise.catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
}

/** The temp files among `paths`. */
function tempFiles(paths: readonly string[]): string[] {
  return paths.filter((filePath) => filePath.endsWith(TEMP_SUFFIX));
}

describe('HistoryCore.saveVersion: a folder that takes the version name before the rename (HK-05)', () => {
  /** Another program makes a folder with a file in it at the new version's path. */
  function folderAtVersionPath(h: ReturnType<typeof harness>): void {
    h.fs.writeOutside(`${V_NOW}/inner/keep.txt`, 'not ours');
  }

  it('HK-05 keeps a folder and its contents that appear at the version path right before the save renames its temp file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('rename', (call) => call.to === V_NOW, () => folderAtVersionPath(h));
    await settle(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(`${V_NOW}/inner/keep.txt`), 'not ours', 'the folder that took the version path was deleted by the save');
    assert.equal(h.fs.isFolder(V_NOW), true);
  });

  it('HK-05 keeps a folder that appears at the version path while the save writes its temp file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('writeFile', (call) => call.path.endsWith(TEMP_SUFFIX), () => folderAtVersionPath(h));
    await settle(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(h.fs.text(`${V_NOW}/inner/keep.txt`), 'not ours', 'the folder that took the version path was deleted by the save');
  });

  it('HK-05 keeps a folder that appears at the version path before the rename of a checkpoint with a sidecar', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('rename', (call) => call.to === V_NOW, () => folderAtVersionPath(h));
    await settle(h.core.saveVersion(SRC, { kind: 'checkpoint', note: 'before refactor', source: 'agent' }));
    assert.equal(h.fs.text(`${V_NOW}/inner/keep.txt`), 'not ours', 'the folder that took the version path was deleted by the save');
  });

  it('HK-05 does not report a save as saved when a folder took the version path, and leaves no temp file', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'v1');
    h.fs.onNext('rename', (call) => call.to === V_NOW, () => folderAtVersionPath(h));
    const result = await settle(h.core.saveVersion(SRC, { kind: 'save' }));
    assert.ok(result instanceof Error || !result.saved, 'the save reported a version saved over a folder that took its path');
    assert.deepEqual(tempFiles(h.fs.filePaths()), []);
  });

  it('HK-05 still replaces the earlier version file when a second save lands in the same second (guard)', async () => {
    const h = harness();
    h.fs.writeOutside(SRC, 'first');
    savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    h.fs.writeOutside(SRC, 'second');
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'save' }));
    assert.equal(outcome.replaced?.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'second');
    assert.deepEqual(h.fs.filePaths(HIST), [V_NOW]);
  });

  it('HK-05 still replaces an earlier checkpoint and its label in the same second (guard)', async () => {
    const h = harness();
    h.fs.writeOutside(V_NOW, 'old checkpoint');
    h.fs.writeOutside(`${V_NOW}.meta.json`, sidecarText({ kind: 'checkpoint', note: 'old' }));
    const outcome = savedVersion(await h.core.saveVersion(SRC, { kind: 'checkpoint', content: utf8('new checkpoint'), note: 'new', force: true }));
    assert.equal(outcome.replaced?.versionPath, V_NOW);
    assert.equal(h.fs.text(V_NOW), 'new checkpoint');
    assert.deepEqual(JSON.parse(h.fs.text(`${V_NOW}.meta.json`) ?? 'null'), { kind: 'checkpoint', note: 'new' });
    assert.deepEqual(tempFiles(h.fs.filePaths()), []);
  });
});

describe('HistoryCore.moveHistory: an independent version and label that arrive after the destination was listed (HK-06)', () => {
  const OURS = sidecarText({ kind: 'checkpoint', note: 'our checkpoint' });
  const THEIRS = sidecarText({ kind: 'checkpoint', note: 'their checkpoint', source: 'agent' });
  const FILE_FROM = `${DIR}/main_${T1}.ts`;
  const FILE_TO = `${DIR}/app_${T1}.ts`;
  const FOLDER_FROM = `${HIST}/src/main_${T1}.ts`;
  const FOLDER_TO = `${HIST}/lib/main_${T1}.ts`;

  /** main.ts has one checkpoint with a label, and is renamed to app.ts, which has no history yet. */
  function fileRename(): ReturnType<typeof harness> {
    const h = harness();
    h.fs.writeOutside(FILE_FROM, 'our payload');
    h.fs.writeOutside(`${FILE_FROM}.meta.json`, OURS);
    h.fs.writeOutside('/w/alpha/src/app.ts', 'renamed source');
    return h;
  }

  /** The folder src, with one labelled checkpoint, moves onto lib, which has history of its own. */
  function folderMerge(): ReturnType<typeof harness> {
    const h = harness();
    h.fs.writeOutside(FOLDER_FROM, 'our payload');
    h.fs.writeOutside(`${FOLDER_FROM}.meta.json`, OURS);
    h.fs.writeOutside(`${HIST}/lib/other_${T1}.ts`, 'already there');
    h.fs.mkdirOutside('/w/alpha/lib');
    return h;
  }

  /** Another window writes a version and its label at `to`. */
  function independentPair(h: ReturnType<typeof harness>, to: string): void {
    h.fs.writeOutside(to, 'their payload');
    h.fs.writeOutside(`${to}.meta.json`, THEIRS);
  }

  /** Whether a call writes, renames or deletes inside the history folder. */
  const changesHistory = (call: FsCall): boolean => [call.path, call.to].some((p) => p !== undefined && p.startsWith(HIST + '/'));

  /** Both pairs are whole: theirs at the new name with its label, ours at the old name, and the clash is in the log. */
  async function assertBothPairsKept(h: ReturnType<typeof harness>, from: string, to: string): Promise<void> {
    assert.equal(h.fs.text(`${to}.meta.json`), THEIRS, 'the label of the version that arrived at the destination was lost or replaced');
    assert.equal(h.fs.text(to), 'their payload');
    const arrived = await h.core.versionAt(to);
    assert.deepEqual([arrived?.kind, arrived?.note, arrived?.source], ['checkpoint', 'their checkpoint', 'agent']);
    assert.equal(h.fs.text(from), 'our payload');
    assert.equal(h.fs.text(`${from}.meta.json`), OURS);
    assert.ok(
      h.log.warnings.some((message) => message.includes(from) && message.includes(to)),
      JSON.stringify(h.log.warnings),
    );
  }

  it('HK-06 keeps a version and label that arrive at the new name before the mover writes its label, and the source pair stays', async () => {
    const h = fileRename();
    h.fs.onNext(['writeFile', 'rename', 'createDirectory', 'deleteFile'], changesHistory, () => independentPair(h, FILE_TO));
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
    await assertBothPairsKept(h, FILE_FROM, FILE_TO);
  });

  it('HK-06 keeps a version and label that arrive at the new name between the label write and the version move, and the source pair stays', async () => {
    const h = fileRename();
    h.fs.onNext('rename', (call) => call.path === FILE_FROM && call.to === FILE_TO, () => independentPair(h, FILE_TO));
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
    await assertBothPairsKept(h, FILE_FROM, FILE_TO);
  });

  it('HK-06 keeps a version and label that arrive inside a merged folder between the label write and the version move', async () => {
    const h = folderMerge();
    h.fs.onNext('rename', (call) => call.path === FOLDER_FROM && call.to === FOLDER_TO, () => independentPair(h, FOLDER_TO));
    await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib').catch(() => undefined);
    await assertBothPairsKept(h, FOLDER_FROM, FOLDER_TO);
  });

  it('HK-06 keeps a label that arrives alone at the new name before the mover writes its own, and leaves the source pair', async () => {
    const h = fileRename();
    h.fs.onNext(['writeFile', 'rename', 'createDirectory', 'deleteFile'], changesHistory, () => h.fs.writeOutside(`${FILE_TO}.meta.json`, THEIRS));
    await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
    assert.equal(h.fs.text(`${FILE_TO}.meta.json`), THEIRS, 'the label that arrived at the destination was overwritten');
    assert.equal(h.fs.text(FILE_FROM), 'our payload');
    assert.equal(h.fs.text(`${FILE_FROM}.meta.json`), OURS);
  });

  describe('a different label that replaces the mover\'s label copy while the mover takes that copy back', () => {
    const LABEL_OPS: readonly FsOperation[] = ['stat', 'readFile', 'writeFile', 'rename', 'delete', 'deleteFile'];
    const DELETE_OPS: readonly FsOperation[] = ['delete', 'deleteFile'];

    /** Whether a call works on the file at `labelPath`, under that name. */
    const onLabel =
      (labelPath: string) =>
      (call: FsCall): boolean =>
        call.path === labelPath || call.to === labelPath;

    /**
     * Whether a call works on `labelPath` or on a temp file in its folder: the rollback's last step deletes its label copy,
     * either under the label's name or under a temp name it moved the copy to first.
     */
    const onLabelOrTemp =
      (labelPath: string) =>
      (call: FsCall): boolean =>
        onLabel(labelPath)(call) || (call.path.startsWith(labelPath.slice(0, labelPath.lastIndexOf('/') + 1)) && call.path.endsWith(TEMP_SUFFIX));

    /** Whether the swap of the label ran. A test whose swap never ran tested nothing. */
    interface Swap {
      ran: boolean;
    }

    /** Another writer puts THEIRS at `labelPath` right before the next call of `ops` that `match` accepts. */
    function armLabelSwap(h: ReturnType<typeof harness>, labelPath: string, ops: readonly FsOperation[], match: (call: FsCall) => boolean, swap: Swap): void {
      h.fs.onNext(ops, match, () => {
        h.fs.writeOutside(labelPath, THEIRS);
        swap.ran = true;
      });
    }

    /** Another window writes a version alone at `to` right before the mover's rename of `from` onto it, then `next` runs. */
    function versionArrivesBeforeMove(h: ReturnType<typeof harness>, from: string, to: string, next: () => void = () => undefined): void {
      h.fs.onNext(
        'rename',
        (call) => call.path === from && call.to === to,
        () => {
          h.fs.writeOutside(to, 'their payload');
          next();
        },
      );
    }

    /** The files anywhere on the disk that hold `text`. */
    function filesHolding(h: ReturnType<typeof harness>, text: string): string[] {
      return h.fs.filePaths().filter((filePath) => h.fs.text(filePath) === text);
    }

    /** The label that replaced ours survives under its name, our pair stays whole, and no copy of our label is left. */
    function assertTheirLabelSurvives(h: ReturnType<typeof harness>, from: string, to: string, swap: Swap): void {
      assert.equal(swap.ran, true, 'the other writer never replaced the label: the rollback did not delete its label copy as expected');
      assert.equal(h.fs.text(`${to}.meta.json`), THEIRS, 'the label another writer put at the destination during the rollback was deleted or replaced');
      assert.equal(h.fs.text(from), 'our payload');
      assert.equal(h.fs.text(`${from}.meta.json`), OURS);
      assert.deepEqual(filesHolding(h, OURS), [`${from}.meta.json`], 'a copy of our label was left behind');
    }

    /** The version that took the new name is intact, and the clash is in the log. */
    function assertArrivedVersionKept(h: ReturnType<typeof harness>, from: string, to: string): void {
      assert.equal(h.fs.text(to), 'their payload');
      assert.ok(
        h.log.warnings.some((message) => message.includes(from) && message.includes(to)),
        JSON.stringify(h.log.warnings),
      );
    }

    it('HK-06 keeps a different label that replaces the mover\'s copy right before the rollback\'s first step on it, after the version name was taken', async () => {
      const h = fileRename();
      const swap: Swap = { ran: false };
      const label = `${FILE_TO}.meta.json`;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => armLabelSwap(h, label, LABEL_OPS, onLabel(label), swap));
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assertTheirLabelSurvives(h, FILE_FROM, FILE_TO, swap);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 keeps a different label that replaces the mover\'s copy after the rollback read it and before it deletes it, after the version name was taken', async () => {
      const h = fileRename();
      const swap: Swap = { ran: false };
      const label = `${FILE_TO}.meta.json`;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => armLabelSwap(h, label, DELETE_OPS, onLabelOrTemp(label), swap));
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assertTheirLabelSurvives(h, FILE_FROM, FILE_TO, swap);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 keeps a different label that replaces the mover\'s copy after the rollback read it and before it deletes it, when the version move fails', async () => {
      const h = fileRename();
      const swap: Swap = { ran: false };
      const label = `${FILE_TO}.meta.json`;
      const versionMove = (call: FsCall): boolean => call.path === FILE_FROM && call.to === FILE_TO;
      // The rename fails, and so does the copy that would stand in for it, so the version move throws.
      h.fs.failNext('rename', versionMove);
      h.fs.onNext('rename', versionMove, () => {
        h.fs.failNext('readFile', (call) => call.path === FILE_FROM);
        armLabelSwap(h, label, DELETE_OPS, onLabelOrTemp(label), swap);
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assertTheirLabelSurvives(h, FILE_FROM, FILE_TO, swap);
      assert.equal(h.fs.isFile(FILE_TO), false, 'no version was at the new name, and none should be');
    });

    it('HK-06 keeps a different label that replaces the mover\'s copy after the rollback read it and before it deletes it, inside a merged folder', async () => {
      const h = folderMerge();
      const swap: Swap = { ran: false };
      const label = `${FOLDER_TO}.meta.json`;
      versionArrivesBeforeMove(h, FOLDER_FROM, FOLDER_TO, () => armLabelSwap(h, label, DELETE_OPS, onLabelOrTemp(label), swap));
      await h.core.moveHistory('/w/alpha/src', '/w/alpha/lib').catch(() => undefined);
      assertTheirLabelSurvives(h, FOLDER_FROM, FOLDER_TO, swap);
      assertArrivedVersionKept(h, FOLDER_FROM, FOLDER_TO);
    });

    /** Whether `filePath` is a temp file in the folder of `labelPath`. */
    const isTempNextTo = (labelPath: string, filePath: string | undefined): boolean =>
      filePath !== undefined && filePath.startsWith(labelPath.slice(0, labelPath.lastIndexOf('/') + 1)) && filePath.endsWith(TEMP_SUFFIX);

    /** Whether a call is the rollback's claim: a rename of `labelPath` to a temp name in its folder. */
    const isClaim =
      (labelPath: string) =>
      (call: FsCall): boolean =>
        call.op === 'rename' && call.path === labelPath && isTempNextTo(labelPath, call.to);

    /** Paths anywhere in `folder` that hold a temp name, as a file or as a folder on the way to one. */
    function tempPathsIn(h: ReturnType<typeof harness>, folder: string): string[] {
      return h.fs.filePaths(folder).filter((filePath) => filePath.includes(TEMP_SUFFIX));
    }

    /** The source pair is whole, at its old name. */
    function assertSourcePairWhole(h: ReturnType<typeof harness>): void {
      assert.equal(h.fs.text(FILE_FROM), 'our payload');
      assert.equal(h.fs.text(`${FILE_FROM}.meta.json`), OURS);
    }

    /** A label a third writer puts at the label name. */
    const THIRD = sidecarText({ kind: 'checkpoint', note: 'third label', source: 'agent' });

    /** Every operation of the port, for an outside change that must hit whatever call comes next. */
    const ANY_OPS: readonly FsOperation[] = [
      'stat',
      'readFile',
      'writeFile',
      'rename',
      'delete',
      'deleteFile',
      'deleteEmptyFolder',
      'readDirectory',
      'createDirectory',
      'realPath',
    ];

    /** Runs between the check of a host-like no-overwrite rename and the rename itself. */
    type RenameGap = (from: string, to: string) => void;

    /**
     * Makes the fake's no-overwrite rename behave like VS Code's disk provider: it checks that the target is free, then
     * renames with replace. `gap` runs between the two, so whatever it puts at the target is replaced and lost. A taken
     * target still goes through the fake's own no-overwrite rename, which logs the call and rejects with EEXIST. Renames
     * with overwrite are unchanged.
     */
    function renameLikeHost(fs: FakeFileSystem, gap: RenameGap): void {
      const fakeRename = fs.rename.bind(fs);
      fs.rename = async (from: string, to: string, overwrite?: boolean): Promise<void> => {
        if (overwrite !== false || fs.isFile(to) || fs.isFolder(to)) {
          return fakeRename(from, to, overwrite);
        }
        gap(from, to);
        return fakeRename(from, to, true);
      };
    }

    /** The one temp file in DIR, which holds exactly `text`: the claimed entry, parked. */
    function parkedFile(h: ReturnType<typeof harness>, text: string): string {
      const parked = tempPathsIn(h, DIR);
      assert.equal(parked.length, 1, `expected the claimed label parked under one temp name: ${JSON.stringify(parked)}`);
      const [parkedPath = ''] = parked;
      assert.equal(h.fs.text(parkedPath), text, 'the parked temp file does not hold the exact bytes of the label the rollback claimed');
      return parkedPath;
    }

    /**
     * The warnings that name both `parkedPath` and `label`. The parked name starts with the label's, so the label must
     * also appear apart from the parked path.
     */
    function parkWarnings(h: ReturnType<typeof harness>, parkedPath: string, label: string): string[] {
      return h.log.warnings.filter((message) => message.includes(parkedPath) && message.split(parkedPath).join('').includes(label));
    }

    /** The renames onto `label` after the rollback's claim of it. Fails when the rollback never claimed the label. */
    function renamesOntoLabelAfterClaim(h: ReturnType<typeof harness>, label: string): FsCall[] {
      const renames = h.fs.callsOf('rename');
      const claimIndex = renames.findIndex(isClaim(label));
      assert.ok(claimIndex >= 0, 'the rollback never claimed its label copy with a rename to a temp name in its folder');
      return renames.slice(claimIndex + 1).filter((call) => call.to === label);
    }

    /** Nothing is at the label name: no file, no folder. */
    function assertNothingAtLabel(h: ReturnType<typeof harness>, label: string): void {
      assert.equal(h.fs.isFile(label) || h.fs.isFolder(label), false, 'an entry the rollback claimed is back at the label name');
    }

    it('HK-06 renames nothing onto the label name after the claim, so a third label that arrives in the gap of the host\'s no-overwrite rename is never overwritten', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      const claim: Swap = { ran: false };
      const third: Swap = { ran: false };
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        // From the version clash on, renames behave like the host's. Installed only now, so the version that took the
        // new name is still there when the version move checks it.
        renameLikeHost(h.fs, (_from, to) => {
          if (claim.ran && !third.ran && to === label) {
            h.fs.writeOutside(label, THIRD);
            third.ran = true;
          }
        });
        // Their label replaces our copy right before the rollback claims the name, so the claim takes theirs.
        h.fs.onNext('rename', isClaim(label), () => {
          h.fs.writeOutside(label, THEIRS);
          claim.ran = true;
        });
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      if (third.ran) {
        // A rename onto the label name ran, and the third label arrived in its gap: the host's rename replaced it.
        assert.equal(h.fs.text(label), THIRD, 'the third label that arrived at the label name in the gap of the host\'s no-overwrite rename lost its bytes');
      } else {
        assertNothingAtLabel(h, label);
      }
      assert.equal(claim.ran, true, 'the rollback never claimed its label copy with a rename to a temp name in its folder');
      const parkedPath = parkedFile(h, THEIRS);
      assert.equal(parkWarnings(h, parkedPath, label).length, 1, JSON.stringify(h.log.warnings));
      assert.deepEqual(renamesOntoLabelAfterClaim(h, label), [], 'a rename targeted the label name after the claim');
      assert.deepEqual(filesHolding(h, OURS), [`${FILE_FROM}.meta.json`], 'a copy of our label was left behind');
      assertSourcePairWhole(h);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 parks a different label it claimed under one temp name with its exact bytes, warns once naming both paths, and renames nothing back onto the label name', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      const swap: Swap = { ran: false };
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => {
          h.fs.writeOutside(label, THEIRS);
          swap.ran = true;
        });
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(swap.ran, true, 'the rollback never claimed its label copy with a rename to a temp name in its folder');
      assertNothingAtLabel(h, label);
      const parkedPath = parkedFile(h, THEIRS);
      assert.equal(parkWarnings(h, parkedPath, label).length, 1, JSON.stringify(h.log.warnings));
      assert.deepEqual(renamesOntoLabelAfterClaim(h, label), [], 'a rename targeted the label name after the claim');
      assert.deepEqual(filesHolding(h, OURS), [`${FILE_FROM}.meta.json`], 'a copy of our label was left behind');
      assertSourcePairWhole(h);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 parks a different label it claimed, and leaves a third label that takes the name right after the claim with its exact bytes', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      const claim: Swap = { ran: false };
      const third: Swap = { ran: false };
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => {
          h.fs.writeOutside(label, THEIRS);
          claim.ran = true;
          // Armed by the claim, so it hits the first call after the claim, whatever that is.
          h.fs.onNext(ANY_OPS, () => true, () => {
            h.fs.writeOutside(label, THIRD);
            third.ran = true;
          });
        });
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(claim.ran, true, 'the rollback never claimed its label copy with a rename to a temp name in its folder');
      assert.equal(third.ran, true, 'setup: the rollback made no call after the claim, so the third label never arrived');
      assert.equal(h.fs.text(label), THIRD, 'the third label at the label name was deleted or replaced');
      const parkedPath = parkedFile(h, THEIRS);
      assert.equal(parkWarnings(h, parkedPath, label).length, 1, JSON.stringify(h.log.warnings));
      assert.deepEqual(filesHolding(h, OURS), [`${FILE_FROM}.meta.json`], 'a copy of our label was left behind');
      assertSourcePairWhole(h);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 parks a different label it claimed under one temp name, and warns, when reading the claimed file fails', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      // Their label has the size of ours, so only reading it tells the two apart.
      const SAME_SIZE = OURS.replace('our checkpoint', 'own checkpoint');
      assert.equal(SAME_SIZE.length, OURS.length, 'setup: the other label must have the size of ours');
      const swap: Swap = { ran: false };
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => {
          h.fs.writeOutside(label, SAME_SIZE);
          swap.ran = true;
          h.fs.failNext('readFileUpTo', (call) => isTempNextTo(label, call.path));
        });
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(swap.ran, true, 'the rollback never claimed its label copy with a rename to a temp name in its folder');
      assert.ok(
        h.fs.callsOf('readFile', 'readFileUpTo').some((call) => isTempNextTo(label, call.path)),
        'setup: the rollback never read the claimed file, so its failure was not tested',
      );
      assertNothingAtLabel(h, label);
      const parkedPath = parkedFile(h, SAME_SIZE);
      assert.equal(parkWarnings(h, parkedPath, label).length, 1, JSON.stringify(h.log.warnings));
      assertSourcePairWhole(h);
      assert.equal(h.fs.text(FILE_TO), 'their payload');
    });

    it('HK-37: reads the claimed label only up to the size of its own copy and one byte more, and parks it when it grew after the stat', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      let growth: Growth | undefined;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        growth = growBeforeRead(h.fs, (filePath) => isTempNextTo(label, filePath));
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      const claimed = growth?.grownPath();
      assert.ok(claimed !== undefined, 'setup: the rollback never read the label it claimed');
      assertReadStopsAt(h.fs, claimed, utf8(OURS).byteLength + 1);
      assert.equal(h.fs.text(claimed), GROWN, 'the claimed label that grew was deleted or cut');
      assert.equal(parkWarnings(h, claimed, label).length, 1, JSON.stringify(h.log.warnings));
      assertNothingAtLabel(h, label);
      assertSourcePairWhole(h);
    });

    it('HK-06 leaves its own label copy under the claimed temp name when deleting it fails, and nothing at the label name', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => h.fs.failNext('deleteFile', (call) => isTempNextTo(label, call.path)));
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(h.fs.isFile(label), false, 'the mover\'s label copy is still at the new name, labelling a version that is not ours');
      const parked = tempPathsIn(h, DIR);
      assert.equal(parked.length, 1, `expected our copy under one temp name: ${JSON.stringify(parked)}`);
      assert.equal(h.fs.text(parked[0] ?? ''), OURS);
      assertSourcePairWhole(h);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 leaves its label copy at the new name, and warns, when the rollback cannot claim it', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => h.fs.failNext('rename', isClaim(label)));
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(h.fs.text(label), OURS, 'the label at the new name was deleted or changed although the rollback could not claim it');
      assert.deepEqual(tempPathsIn(h, DIR), [], 'a temp file was left in the destination folder');
      const claimWarnings = h.log.warnings.filter((message) => message.includes(label) && message.includes('could not take back its label copy'));
      assert.equal(claimWarnings.length, 1, JSON.stringify(h.log.warnings));
      assertSourcePairWhole(h);
      assert.equal(h.fs.text(FILE_TO), 'their payload');
    });

    /** How the rename of main.ts to app.ts settled: resolved, or rejected with its message. */
    async function renameSettles(h: ReturnType<typeof harness>): Promise<string> {
      return h.core.moveHistory(SRC, '/w/alpha/src/app.ts').then(
        () => 'resolved',
        (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    /** How the rename settles when a version alone takes the new name and the rollback runs without a fault. */
    async function usualRollbackSettles(): Promise<string> {
      const h = fileRename();
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO);
      return renameSettles(h);
    }

    /** The warnings about a label copy the rollback could not take back. */
    function claimWarnings(h: ReturnType<typeof harness>): string[] {
      return h.log.warnings.filter((message) => message.includes('could not take back'));
    }

    it('HK-06 warns nothing about its label copy when the rollback cannot claim it and nothing is at the label name any more', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => h.fs.deleteOutside(label));
        h.fs.failNext('rename', isClaim(label));
      });
      const settled = await renameSettles(h);
      assert.equal(settled, await usualRollbackSettles(), 'the failed claim changed how the move settled');
      assert.deepEqual(claimWarnings(h), [], 'a warning names a label copy that is no longer there');
      assert.equal(h.fs.isFile(label), false);
      assert.deepEqual(tempPathsIn(h, DIR), [], 'a temp file was left in the destination folder');
      assertSourcePairWhole(h);
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);
    });

    it('HK-06 warns nothing and deletes nothing when the rollback cannot claim its label copy and cannot list the folder either', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      const listing: Swap = { ran: false };
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => {
          // Armed by the claim, so it hits the listing that follows the failed claim.
          h.fs.onNext('readDirectory', (call) => call.path === DIR, () => {
            listing.ran = true;
          });
          h.fs.failNext('readDirectory', (call) => call.path === DIR);
        });
        h.fs.failNext('rename', isClaim(label));
      });
      const settled = await renameSettles(h);
      assert.equal(listing.ran, true, 'setup: the rollback never listed the folder after the failed claim');
      assert.equal(settled, await usualRollbackSettles(), 'the failed claim and listing changed how the move settled');
      assert.deepEqual(claimWarnings(h), [], JSON.stringify(h.log.warnings));
      assert.equal(h.fs.text(label), OURS, 'the label copy at the new name was deleted or changed although the rollback could not claim it');
      assert.deepEqual(tempPathsIn(h, DIR), [], 'a temp file was left in the destination folder');
      assertSourcePairWhole(h);
      assert.equal(h.fs.text(FILE_TO), 'their payload');
    });

    it('HK-06 warns nothing about its label copy when the rollback cannot claim it and only a name of another case is there, on a case-sensitive disk', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      const otherCase = `${FILE_TO}.META.json`;
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => {
          h.fs.deleteOutside(label);
          h.fs.writeOutside(otherCase, 'another file');
        });
        h.fs.failNext('rename', isClaim(label));
      });
      await renameSettles(h);
      assert.deepEqual(claimWarnings(h), [], 'a warning names a label copy that is no longer there');
      assert.equal(h.fs.text(otherCase), 'another file', 'the file whose name differs only in case was changed');
      assert.equal(h.fs.isFile(label), false);
      assertSourcePairWhole(h);
    });

    it('HK-06 parks a folder that took the label name before the rollback claimed it, with its contents, under one temp name, and warns', async () => {
      const h = fileRename();
      const label = `${FILE_TO}.meta.json`;
      const swap: Swap = { ran: false };
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO, () => {
        h.fs.onNext('rename', isClaim(label), () => {
          h.fs.deleteOutside(label);
          h.fs.writeOutside(`${label}/inner/keep.txt`, 'not ours');
          swap.ran = true;
        });
      });
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(swap.ran, true, 'the rollback never claimed its label copy with a rename to a temp name in its folder');
      assertNothingAtLabel(h, label);
      const parkedFiles = tempPathsIn(h, DIR);
      assert.equal(parkedFiles.length, 1, `expected the folder parked under one temp name with its one file: ${JSON.stringify(parkedFiles)}`);
      const [parkedFile = ''] = parkedFiles;
      const parkedFolder = parkedFile.slice(0, parkedFile.indexOf(TEMP_SUFFIX) + TEMP_SUFFIX.length);
      assert.equal(parkedFile, `${parkedFolder}/inner/keep.txt`, 'the folder was not parked whole under a temp name');
      assert.equal(h.fs.isFolder(parkedFolder), true);
      assert.equal(h.fs.text(parkedFile), 'not ours', 'the file inside the parked folder was lost or changed');
      assert.equal(parkWarnings(h, parkedFolder, label).length, 1, JSON.stringify(h.log.warnings));
      assert.deepEqual(filesHolding(h, OURS), [`${FILE_FROM}.meta.json`], 'a copy of our label was left behind');
      assertSourcePairWhole(h);
    });

    it('HK-06 takes its label copy back when a version alone takes the new name, and a retry leaves the source pair with a warning (guard)', async () => {
      const h = fileRename();
      versionArrivesBeforeMove(h, FILE_FROM, FILE_TO);
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(h.fs.isFile(`${FILE_TO}.meta.json`), false, 'the mover\'s label copy was left at the new name, labelling a version that is not ours');
      assert.deepEqual(filesHolding(h, OURS), [`${FILE_FROM}.meta.json`]);
      assert.deepEqual(tempFiles(h.fs.filePaths(DIR)), [], 'the rollback left a temp file in the destination folder');
      assert.equal(h.fs.text(FILE_FROM), 'our payload');
      assertArrivedVersionKept(h, FILE_FROM, FILE_TO);

      const warningsBefore = h.log.warnings.length;
      await h.core.moveHistory(SRC, '/w/alpha/src/app.ts').catch(() => undefined);
      assert.equal(h.fs.text(FILE_FROM), 'our payload');
      assert.equal(h.fs.text(`${FILE_FROM}.meta.json`), OURS);
      assert.equal(h.fs.text(FILE_TO), 'their payload');
      assert.equal(h.fs.isFile(`${FILE_TO}.meta.json`), false);
      assert.ok(
        h.log.warnings.slice(warningsBefore).some((message) => message.includes(FILE_FROM) && message.includes(FILE_TO)),
        JSON.stringify(h.log.warnings.slice(warningsBefore)),
      );
    });
  });
});

describe('HistoryCore.moveHistory: a cross-volume copy that stops part way, then a retry (HK-28)', () => {
  const LEFT: ProjectInfo = { name: 'alpha', root: '/vol1/alpha' };
  const OTHER: ProjectInfo = { name: 'beta', root: '/vol2/beta' };
  const OLD_SOURCE = '/vol1/alpha/src/main.ts';
  const NEW_SOURCE = '/vol2/beta/src/main.ts';
  const FROM = `/vol1/alpha/.history/src/main_${T1}.ts`;
  const TO = `/vol2/beta/.history/src/main_${T1}.ts`;
  const PAYLOAD = 'the whole payload of the checkpoint, long enough to cut in half';
  const LABEL = sidecarText({ kind: 'checkpoint', note: 'before the agent edit', source: 'agent' });

  /** alpha on one volume has a labelled checkpoint of main.ts, which moved to beta on another volume. */
  function crossVolume(): ReturnType<typeof harness> {
    const h = harness({ projects: [LEFT, OTHER], fs: new FakeFileSystem({ volumes: ['/vol1', '/vol2'] }) });
    h.fs.writeOutside(FROM, PAYLOAD);
    h.fs.writeOutside(`${FROM}.meta.json`, LABEL);
    h.fs.writeOutside(NEW_SOURCE, 'moved source');
    return h;
  }

  /** Whether `data` is the checkpoint's payload, under whatever name it is written. */
  const isPayload = (_filePath: string, data: Uint8Array): boolean => new TextDecoder().decode(data) === PAYLOAD;

  it('HK-28 leaves nothing at the destination when the cross-volume copy of a version stops part way, and the source pair stays', async () => {
    const h = crossVolume();
    h.fs.failWritePartWay(isPayload);
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE).catch(() => undefined);
    assert.deepEqual(h.fs.filePaths('/vol2/beta/.history'), [], 'the failed copy left files at the destination');
    assert.equal(h.fs.text(FROM), PAYLOAD);
    assert.equal(h.fs.text(`${FROM}.meta.json`), LABEL);
  });

  it('HK-28 finishes on retry with the exact payload, kind, note and source at the destination and nothing left at the source', async () => {
    const h = crossVolume();
    h.fs.failWritePartWay(isPayload);
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE).catch(() => undefined);
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE);
    assert.equal(h.fs.text(TO), PAYLOAD, 'the retry did not put the whole payload at the destination');
    const moved = await h.core.versionAt(TO);
    assert.deepEqual([moved?.kind, moved?.note, moved?.source], ['checkpoint', 'before the agent edit', 'agent']);
    assert.equal(h.fs.text(`${TO}.meta.json`), LABEL);
    assert.deepEqual(h.fs.filePaths('/vol1/alpha/.history'), []);
    assert.deepEqual(h.fs.filePaths('/vol2/beta/.history'), [TO, `${TO}.meta.json`]);
  });

  it('HK-28 keeps an independent version that arrives at the destination while the cross-volume copy stops part way', async () => {
    const h = crossVolume();
    h.fs.failWritePartWay(isPayload, () => h.fs.writeOutside(TO, 'independent version'));
    await h.core.moveHistory(OLD_SOURCE, NEW_SOURCE).catch(() => undefined);
    assert.equal(h.fs.text(TO), 'independent version', 'the failed copy replaced the version that arrived at the destination');
    assert.deepEqual(h.fs.filePaths('/vol2/beta/.history'), [TO]);
    assert.equal(h.fs.text(FROM), PAYLOAD);
    assert.equal(h.fs.text(`${FROM}.meta.json`), LABEL);
  });
});
