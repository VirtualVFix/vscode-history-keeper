// HistoryCore over real folders with real symbolic links, through the Node adapter (whose rename deletes an existing
// target first, as the VS Code adapter's does).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HistoryCore } from '../../../src/core/storage/historyCore';
import type { ProjectInfo } from '../../../src/model';
import { RecordingLog } from './fakeFileSystem';
import { defaultStoreSettings } from './helpers';
import { NodeFileSystem } from './nodeFileSystem';

describe('HistoryCore on real folders with symbolic links', function () {
  let tempDir = '';

  beforeEach(function () {
    if (process.platform === 'win32') {
      // Creating a symbolic link needs a privilege there.
      this.skip();
    }
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-keeper-links-')));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function coreFor(project: ProjectInfo, settings: () => { storageFolder: string }): HistoryCore {
    return new HistoryCore({
      fs: new NodeFileSystem(),
      projects: () => [project],
      settings: () => ({ ...defaultStoreSettings(), mergeWindow: 0, storageMode: 'folder', ...settings() }),
      home: tempDir,
      fallbackFolder: path.join(tempDir, 'global'),
      log: new RecordingLog(),
      notify: () => undefined,
    });
  }

  it('keeps every version when the storage folder switches to a link to itself', async () => {
    const project: ProjectInfo = { name: 'proj', root: path.join(tempDir, 'proj') };
    fs.mkdirSync(project.root);
    fs.writeFileSync(path.join(project.root, 'a.ts'), 'one');
    fs.mkdirSync(path.join(tempDir, 'real'));
    fs.symlinkSync(path.join(tempDir, 'real'), path.join(tempDir, 'link'));
    let folder = path.join(tempDir, 'real');
    const core = coreFor(project, () => ({ storageFolder: folder }));
    await core.saveVersion(path.join(project.root, 'a.ts'), { kind: 'checkpoint', note: 'n' });
    folder = path.join(tempDir, 'link');
    await core.applyStorageSettings(true);
    assert.equal(core.target.folder, folder);
    assert.equal((await core.listVersions(path.join(project.root, 'a.ts'))).length, 1);
    assert.ok(fs.readdirSync(path.join(tempDir, 'real'), { recursive: true }).length > 0, 'the history is still in the storage folder');
  });

  it('lists no phantom files and ends for two links back to the root', async () => {
    const project: ProjectInfo = { name: 'proj', root: path.join(tempDir, 'proj') };
    const core = coreFor(project, () => ({ storageFolder: path.join(tempDir, 'store') }));
    fs.mkdirSync(project.root);
    fs.writeFileSync(path.join(project.root, 'a.ts'), 'one');
    await core.saveVersion(path.join(project.root, 'a.ts'), { kind: 'save' });
    const root = core.storageRoots()[0] ?? '';
    for (const name of ['x', 'y']) {
      fs.mkdirSync(path.join(root, name));
      fs.symlinkSync(root, path.join(root, name, 'back'));
    }
    assert.deepEqual((await core.listFiles(project)).map((file) => file.sourcePath), [path.join(project.root, 'a.ts')]);
    assert.equal(await core.purge(), 0);
  });

  it('reports a link to a folder as a symlink and a link to a file as a fileLink', async () => {
    fs.mkdirSync(path.join(tempDir, 'dir'));
    fs.writeFileSync(path.join(tempDir, 'file'), 'f');
    fs.symlinkSync(path.join(tempDir, 'dir'), path.join(tempDir, 'to-dir'));
    fs.symlinkSync(path.join(tempDir, 'file'), path.join(tempDir, 'to-file'));
    assert.deepEqual(
      (await new NodeFileSystem().readDirectory(tempDir)).filter(([name]) => name.startsWith('to-')),
      [
        ['to-dir', 'symlink'],
        ['to-file', 'fileLink'],
      ],
    );
  });

  describe('which delete takes what (L2)', () => {
    /** A file, a link to it, a folder with a file, a link to that folder, and an empty folder, all in `tempDir`. */
    function seedEntries(): void {
      fs.writeFileSync(path.join(tempDir, 'file'), 'f');
      fs.symlinkSync(path.join(tempDir, 'file'), path.join(tempDir, 'to-file'));
      fs.mkdirSync(path.join(tempDir, 'full'));
      fs.writeFileSync(path.join(tempDir, 'full', 'inner'), 'i');
      fs.symlinkSync(path.join(tempDir, 'full'), path.join(tempDir, 'to-full'));
      fs.mkdirSync(path.join(tempDir, 'empty'));
    }

    /** Whether something, a dangling link included, is at `name` in `tempDir`. */
    function exists(name: string): boolean {
      try {
        fs.lstatSync(path.join(tempDir, name));
        return true;
      } catch {
        return false;
      }
    }

    it('deleteFile deletes a file', async () => {
      seedEntries();
      await new NodeFileSystem().deleteFile(path.join(tempDir, 'file'));
      assert.equal(exists('file'), false);
    });

    it('deleteFile deletes a link to a file and keeps the file', async () => {
      seedEntries();
      await new NodeFileSystem().deleteFile(path.join(tempDir, 'to-file'));
      assert.equal(exists('to-file'), false);
      assert.equal(fs.readFileSync(path.join(tempDir, 'file'), 'utf8'), 'f');
    });

    it('deleteFile rejects at a link to a folder and keeps the link and the folder', async () => {
      seedEntries();
      await assert.rejects(new NodeFileSystem().deleteFile(path.join(tempDir, 'to-full')));
      assert.equal(fs.lstatSync(path.join(tempDir, 'to-full')).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(tempDir, 'full', 'inner'), 'utf8'), 'i');
    });

    it('deleteFile rejects at an empty folder and keeps it', async () => {
      seedEntries();
      await assert.rejects(new NodeFileSystem().deleteFile(path.join(tempDir, 'empty')));
      assert.equal(fs.statSync(path.join(tempDir, 'empty')).isDirectory(), true);
    });

    it('deleteFile rejects at a folder that holds a file and keeps it', async () => {
      seedEntries();
      await assert.rejects(new NodeFileSystem().deleteFile(path.join(tempDir, 'full')));
      assert.equal(fs.readFileSync(path.join(tempDir, 'full', 'inner'), 'utf8'), 'i');
    });

    it('deleteEmptyFolder deletes an empty folder', async () => {
      seedEntries();
      await new NodeFileSystem().deleteEmptyFolder(path.join(tempDir, 'empty'));
      assert.equal(exists('empty'), false);
    });

    it('deleteEmptyFolder deletes a link to a folder as the link and keeps the folder with what it holds', async () => {
      seedEntries();
      await new NodeFileSystem().deleteEmptyFolder(path.join(tempDir, 'to-full'));
      assert.equal(exists('to-full'), false);
      assert.equal(fs.readFileSync(path.join(tempDir, 'full', 'inner'), 'utf8'), 'i');
    });

    it('deleteEmptyFolder rejects at a file and keeps it', async () => {
      seedEntries();
      await assert.rejects(new NodeFileSystem().deleteEmptyFolder(path.join(tempDir, 'file')));
      assert.equal(fs.readFileSync(path.join(tempDir, 'file'), 'utf8'), 'f');
    });

    it('deleteEmptyFolder rejects at a link to a file and keeps the link and the file', async () => {
      seedEntries();
      await assert.rejects(new NodeFileSystem().deleteEmptyFolder(path.join(tempDir, 'to-file')));
      assert.equal(fs.lstatSync(path.join(tempDir, 'to-file')).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(tempDir, 'file'), 'utf8'), 'f');
    });

    it('deleteEmptyFolder rejects at a folder that holds a file and keeps it', async () => {
      seedEntries();
      await assert.rejects(new NodeFileSystem().deleteEmptyFolder(path.join(tempDir, 'full')));
      assert.equal(fs.readFileSync(path.join(tempDir, 'full', 'inner'), 'utf8'), 'i');
    });
  });

  it('reports a link whose target is missing as a symlink, and stat finds nothing there', async () => {
    fs.symlinkSync(path.join(tempDir, 'nowhere'), path.join(tempDir, 'dead'));
    const adapter = new NodeFileSystem();
    assert.equal(await adapter.stat(path.join(tempDir, 'dead')), undefined);
    assert.deepEqual(await adapter.readDirectory(tempDir), [['dead', 'symlink']]);
  });

  describe('a storage root that is a link', () => {
    function seedLinkedRoot(project: ProjectInfo, link: string): string {
      const real = path.join(tempDir, 'shared', 'hist');
      fs.mkdirSync(path.join(real, 'src'), { recursive: true });
      fs.writeFileSync(path.join(real, 'src', 'main_20261201090000.ts'), 'one');
      fs.writeFileSync(path.join(real, 'src', 'main_20261201090000.ts.meta.json'), '{"kind":"checkpoint","note":"n"}\n');
      fs.mkdirSync(project.root);
      fs.writeFileSync(path.join(project.root, 'main.ts'), 'now');
      fs.symlinkSync(link, path.join(project.root, '.history'));
      return real;
    }

    for (const label of ['relative', 'absolute'] as const) {
      it(`moves the versions of a ${label} link to the new root and leaves the folder it pointed to`, async () => {
        const project: ProjectInfo = { name: 'proj', root: path.join(tempDir, 'proj') };
        const target = label === 'relative' ? path.join('..', 'shared', 'hist') : path.join(tempDir, 'shared', 'hist');
        const real = seedLinkedRoot(project, target);
        const store = path.join(tempDir, 'store');
        let mode: 'project' | 'folder' = 'project';
        const core = new HistoryCore({
          fs: new NodeFileSystem(),
          projects: () => [project],
          settings: () => ({ ...defaultStoreSettings(), mergeWindow: 0, storageMode: mode, storageFolder: store }),
          home: tempDir,
          fallbackFolder: path.join(tempDir, 'global'),
          log: new RecordingLog(),
          notify: () => undefined,
        });
        const source = path.join(project.root, 'src', 'main.ts');
        assert.equal((await core.listVersions(source)).length, 1);
        mode = 'folder';
        await core.applyStorageSettings(true);
        const versions = await core.listVersions(source);
        assert.equal(versions.length, 1);
        assert.equal(versions[0]?.note, 'n');
        assert.ok(versions[0]?.versionPath.startsWith(store), 'the version sits under the new root');
        assert.equal(fs.lstatSync(core.storageRoots()[0] ?? '').isSymbolicLink(), false, 'the new root is a folder, not the link');
        assert.equal(fs.existsSync(path.join(project.root, '.history')), false, 'the link is gone');
        assert.ok(fs.statSync(real).isDirectory(), 'the folder the link pointed to is still there');
        assert.deepEqual(fs.readdirSync(real), []);
      });
    }
  });
});
