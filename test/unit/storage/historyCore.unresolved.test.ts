// HistoryCore on real folders with links inside a storage root that can't be resolved (HK-08): a dangling link whose
// target lies outside the root, and a link loop. Where such a link leads is unknown until something is created there, so
// a save must make no change at or under it, and log the refusal once. A plain new path stays writable, and a root that
// is a link stays a configured alias. Every link and file here lives in the test's own temp folder: the "outside"
// folder is a sibling of the project inside it.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HistoryCore, type StoreSettings } from '../../../src/core/storage/historyCore';
import type { ProjectInfo } from '../../../src/model';
import { RecordingLog } from './fakeFileSystem';
import { NOW, NOW_STAMP, SECOND, defaultStoreSettings, savedVersion } from './helpers';
import { NodeFileSystem } from './nodeFileSystem';
import { mutationsAtOrUnder, recordingFileSystem, type RecordedCall } from './recordingFileSystem';

describe('HistoryCore: links in a storage root that cannot be resolved (HK-08)', function () {
  let tempDir = '';
  let project: ProjectInfo = { name: 'proj', root: '' };
  /** The project's storage root in project mode. */
  let hist = '';
  /** A source file whose version folder is `<hist>/src`. */
  let source = '';
  /** A source file whose version folder is `<hist>/src/deep`. */
  let deepSource = '';
  /** A folder of the test outside every storage root, with one unrelated file in it. */
  let outside = '';

  beforeEach(function () {
    if (process.platform === 'win32') {
      // Creating a symbolic link needs a privilege there.
      this.skip();
    }
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-keeper-unresolved-')));
    project = { name: 'proj', root: path.join(tempDir, 'proj') };
    hist = path.join(project.root, '.history');
    source = path.join(project.root, 'src', 'main.ts');
    deepSource = path.join(project.root, 'src', 'deep', 'main.ts');
    outside = path.join(tempDir, 'outside');
    fs.mkdirSync(path.dirname(deepSource), { recursive: true });
    fs.writeFileSync(source, 'text');
    fs.writeFileSync(deepSource, 'deep text');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'unrelated.txt'), 'not history');
  });

  afterEach(() => {
    if (tempDir !== '') {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  interface Setup {
    readonly core: HistoryCore;
    readonly calls: RecordedCall[];
    readonly log: RecordingLog;
    /** What the core's clock returns. */
    now: number;
  }

  /** A core over the Node adapter wrapped in a recording port, with the clock at `NOW`. */
  function setup(settings: Partial<StoreSettings> = {}): Setup {
    const recording = recordingFileSystem(new NodeFileSystem());
    const log = new RecordingLog();
    const state = { now: NOW };
    const core = new HistoryCore({
      fs: recording.fs,
      projects: () => [project],
      settings: () => ({ ...defaultStoreSettings(), mergeWindow: 0, storageMode: 'project', ...settings }),
      home: tempDir,
      fallbackFolder: path.join(tempDir, 'global'),
      now: () => state.now,
      log,
      notify: () => undefined,
    });
    return Object.assign(state, { core, calls: recording.calls, log });
  }

  /** Every name under the outside folder, sorted. */
  function outsideEntries(): string[] {
    return fs
      .readdirSync(outside, { recursive: true })
      .map((name) => String(name))
      .sort();
  }

  /** The warnings that name `somePath`. */
  function warningsAbout(log: RecordingLog, somePath: string): string[] {
    return log.warnings.filter((message) => message.includes(somePath));
  }

  /** The version name of `main.ts` at `stamp`. */
  function mainAt(stamp: string): string {
    return `main_${stamp}.ts`;
  }

  describe('a dangling link at the sidecar path of a checkpoint', () => {
    /** `<hist>/src/main_<NOW_STAMP>.ts.meta.json`, a link to `<outside>/label.json`, which doesn't exist. */
    function seedDanglingSidecar(): string {
      const sidecar = path.join(hist, 'src', `${mainAt(NOW_STAMP)}.meta.json`);
      fs.mkdirSync(path.dirname(sidecar), { recursive: true });
      fs.symlinkSync(path.join(outside, 'label.json'), sidecar);
      return sidecar;
    }

    it('HK-08: a checkpoint makes no mutating call at a sidecar path that is a dangling link out of the root', async () => {
      const link = seedDanglingSidecar();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'checkpoint', note: 'mine' }).catch(() => undefined);
      assert.deepEqual(mutationsAtOrUnder(s.calls, link), []);
    });

    it('HK-08: a checkpoint creates nothing in the outside folder a dangling sidecar link points to', async () => {
      seedDanglingSidecar();
      const before = outsideEntries();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'checkpoint', note: 'mine' }).catch(() => undefined);
      assert.deepEqual(outsideEntries(), before);
    });

    it('HK-08: logs the refusal of a dangling sidecar link once over two checkpoints in the same second', async () => {
      const link = seedDanglingSidecar();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'checkpoint', note: 'mine' }).catch(() => undefined);
      assert.equal(warningsAbout(s.log, link).length, 1, `after the first checkpoint: ${JSON.stringify(s.log.warnings)}`);
      fs.writeFileSync(source, 'newer text');
      await s.core.saveVersion(source, { kind: 'checkpoint', note: 'mine again' }).catch(() => undefined);
      assert.equal(warningsAbout(s.log, link).length, 1, `after the second checkpoint: ${JSON.stringify(s.log.warnings)}`);
    });
  });

  describe('a version folder that is a dangling link out of the root', () => {
    /** `<hist>/src`, a link to `<outside>/data`, which doesn't exist. */
    function seedDanglingVersionFolder(): string {
      const link = path.join(hist, 'src');
      fs.mkdirSync(hist);
      fs.symlinkSync(path.join(outside, 'data'), link);
      return link;
    }

    it('HK-08: a save makes no mutating call at or under a version folder that is a dangling link', async () => {
      const link = seedDanglingVersionFolder();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.deepEqual(mutationsAtOrUnder(s.calls, link), []);
    });

    it('HK-08: a save creates nothing in the outside folder a dangling version folder link points to', async () => {
      seedDanglingVersionFolder();
      const before = outsideEntries();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.deepEqual(outsideEntries(), before);
    });

    it('HK-08: logs the refusal of a dangling version folder link once over two saves', async () => {
      const link = seedDanglingVersionFolder();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.equal(warningsAbout(s.log, link).length, 1, `after the first save: ${JSON.stringify(s.log.warnings)}`);
      s.now = NOW + 5 * SECOND;
      fs.writeFileSync(source, 'newer text');
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.equal(warningsAbout(s.log, link).length, 1, `after the second save: ${JSON.stringify(s.log.warnings)}`);
    });
  });

  describe('a parent of the version folder that is a dangling link out of the root', () => {
    it('HK-08: a save makes no mutating call at or under a parent of its version folder that is a dangling link', async () => {
      const link = path.join(hist, 'src');
      fs.mkdirSync(hist);
      fs.symlinkSync(path.join(outside, 'data'), link);
      const s = setup();
      await s.core.saveVersion(deepSource, { kind: 'save' }).catch(() => undefined);
      assert.deepEqual(mutationsAtOrUnder(s.calls, link), []);
    });
  });

  describe('a version folder that is a link loop', () => {
    /** `<hist>/src` links to `<hist>/loop-b`, which links back to `<hist>/src`. */
    function seedLoop(): { readonly a: string; readonly b: string } {
      const a = path.join(hist, 'src');
      const b = path.join(hist, 'loop-b');
      fs.mkdirSync(hist);
      fs.symlinkSync(b, a);
      fs.symlinkSync(a, b);
      return { a, b };
    }

    // Holds today only because the adapter's listing and stat reject inside a loop before the core writes; it keeps
    // holding when the guard refuses the loop itself.
    it('HK-08: a save makes no mutating call at or under a version folder that is a link loop', async () => {
      const { a, b } = seedLoop();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.deepEqual([...mutationsAtOrUnder(s.calls, a), ...mutationsAtOrUnder(s.calls, b)], []);
    });

    it('HK-08: logs the refusal of a version folder that is a link loop once over two saves', async () => {
      const { a } = seedLoop();
      const s = setup();
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.equal(warningsAbout(s.log, a).length, 1, `after the first save: ${JSON.stringify(s.log.warnings)}`);
      s.now = NOW + 5 * SECOND;
      fs.writeFileSync(source, 'newer text');
      await s.core.saveVersion(source, { kind: 'save' }).catch(() => undefined);
      assert.equal(warningsAbout(s.log, a).length, 1, `after the second save: ${JSON.stringify(s.log.warnings)}`);
    });
  });

  describe('paths that stay writable', () => {
    it('HK-08: a first save into a fresh version folder writes the version where expected', async () => {
      const s = setup();
      savedVersion(await s.core.saveVersion(deepSource, { kind: 'save' }));
      assert.equal(fs.readFileSync(path.join(hist, 'src', 'deep', mainAt(NOW_STAMP)), 'utf8'), 'deep text');
    });

    it('HK-08: a first checkpoint with a note into a fresh version folder writes its sidecar', async () => {
      const s = setup();
      savedVersion(await s.core.saveVersion(deepSource, { kind: 'checkpoint', note: 'mine' }));
      const sidecar = fs.readFileSync(path.join(hist, 'src', 'deep', `${mainAt(NOW_STAMP)}.meta.json`), 'utf8');
      assert.equal((JSON.parse(sidecar) as { note?: unknown }).note, 'mine');
    });

    it('HK-08: a first save into a fresh version folder logs no refusal', async () => {
      const s = setup();
      await s.core.saveVersion(deepSource, { kind: 'checkpoint', note: 'mine' });
      assert.deepEqual(s.log.warnings, []);
    });

    it('HK-08: saves through a .history root that is a link to a folder outside the project', async () => {
      const shared = path.join(tempDir, 'shared', 'hist');
      fs.mkdirSync(shared, { recursive: true });
      fs.symlinkSync(shared, hist);
      const s = setup();
      savedVersion(await s.core.saveVersion(source, { kind: 'checkpoint', note: 'mine' }));
      assert.equal(fs.readFileSync(path.join(shared, 'src', mainAt(NOW_STAMP)), 'utf8'), 'text');
      assert.ok(fs.existsSync(path.join(shared, 'src', `${mainAt(NOW_STAMP)}.meta.json`)), 'the sidecar is in the linked folder');
      assert.deepEqual(s.log.warnings, []);
    });

    it('HK-08: saves through a storage folder that is a link, in folder mode', async () => {
      const real = path.join(tempDir, 'mnt', 'store');
      const link = path.join(tempDir, 'store-link');
      fs.mkdirSync(real, { recursive: true });
      fs.symlinkSync(real, link);
      const s = setup({ storageMode: 'folder', storageFolder: link });
      savedVersion(await s.core.saveVersion(source, { kind: 'save' }));
      const rootName = path.basename(s.core.storageRoots()[0] ?? '');
      assert.equal(fs.readFileSync(path.join(real, rootName, 'src', mainAt(NOW_STAMP)), 'utf8'), 'text');
      assert.deepEqual(s.log.warnings, []);
    });
  });
});
