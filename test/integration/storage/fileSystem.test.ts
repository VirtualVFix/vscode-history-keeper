// The storage port over `workspace.fs` (HK-05): what its deletes refuse and keep, renames with and without overwrite,
// a rename that only changes case, and how a folder listing reports links. Each test works in a fresh temp folder of
// its own, outside the workspace, so nothing here touches history.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import type { HistoryFileSystem } from '../../../src/core/storage/fileSystem';
import { createVscodeFileSystem } from '../../../src/storage/vscodeFileSystem';

describe('storage: the file system adapter', () => {
  let port: HistoryFileSystem;
  let dir: string;

  beforeEach(() => {
    port = createVscodeFileSystem();
    dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'history-keeper-adapter-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** `name` in the test's folder. */
  function at(...names: string[]): string {
    return nodePath.join(dir, ...names);
  }

  /** Writes `text` to `name` in the test's folder, creating folders. */
  function write(name: string, text: string): string {
    const file = at(name);
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  /** A folder `name` holding `inner.txt`. */
  function folderWithFile(name: string): string {
    write(nodePath.join(name, 'inner.txt'), 'inside');
    return at(name);
  }

  /** Makes `name` in the test's folder a symbolic link to `target`, and returns its path. */
  function link(name: string, target: string, type: 'file' | 'dir'): string {
    const linkPath = at(name);
    fs.symlinkSync(target, linkPath, type);
    return linkPath;
  }

  /** Whether an entry is at `path`, the link itself when it is one. */
  function exists(path: string): boolean {
    try {
      fs.lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }

  describe('deleteFile', () => {
    it('rejects at a folder and keeps it with what it holds', async () => {
      const folder = folderWithFile('folder');
      await assert.rejects(port.deleteFile(folder));
      assert.equal(fs.readFileSync(nodePath.join(folder, 'inner.txt'), 'utf8'), 'inside');
    });

    it('rejects at an empty folder and keeps it', async () => {
      const folder = at('empty');
      fs.mkdirSync(folder);
      await assert.rejects(port.deleteFile(folder));
      assert.ok(fs.statSync(folder).isDirectory());
    });

    it('rejects at a link to a folder and keeps the link and the folder', async () => {
      const folder = folderWithFile('target');
      const linkPath = link('folder-link', folder, 'dir');
      await assert.rejects(port.deleteFile(linkPath));
      assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
      assert.equal(fs.readFileSync(nodePath.join(folder, 'inner.txt'), 'utf8'), 'inside');
    });

    it('deletes a file', async () => {
      const file = write('file.txt', 'bytes');
      await port.deleteFile(file);
      assert.equal(exists(file), false);
    });

    it('deletes a link to a file and keeps the file it points to', async () => {
      const file = write('target.txt', 'kept');
      const linkPath = link('file-link.txt', file, 'file');
      await port.deleteFile(linkPath);
      assert.equal(exists(linkPath), false);
      assert.equal(fs.readFileSync(file, 'utf8'), 'kept');
    });

    it('does nothing when nothing is at the path', async () => {
      await port.deleteFile(at('missing.txt'));
      assert.deepEqual(fs.readdirSync(dir), []);
    });
  });

  describe('deleteEmptyFolder', () => {
    it('rejects at a folder that holds a file and keeps both', async () => {
      const folder = folderWithFile('full');
      await assert.rejects(port.deleteEmptyFolder(folder));
      assert.equal(fs.readFileSync(nodePath.join(folder, 'inner.txt'), 'utf8'), 'inside');
    });

    it('rejects at a file and keeps it', async () => {
      const file = write('file.txt', 'kept');
      await assert.rejects(port.deleteEmptyFolder(file));
      assert.equal(fs.readFileSync(file, 'utf8'), 'kept');
    });

    it('rejects at a link to a file and keeps the link and the file', async () => {
      const file = write('target.txt', 'kept');
      const linkPath = link('file-link.txt', file, 'file');
      await assert.rejects(port.deleteEmptyFolder(linkPath));
      assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
      assert.equal(fs.readFileSync(file, 'utf8'), 'kept');
    });

    it('deletes an empty folder', async () => {
      const folder = at('empty');
      fs.mkdirSync(folder);
      await port.deleteEmptyFolder(folder);
      assert.equal(exists(folder), false);
    });

    it('deletes a link to a folder as the link and keeps the folder with what it holds', async () => {
      const folder = folderWithFile('target');
      const linkPath = link('folder-link', folder, 'dir');
      await port.deleteEmptyFolder(linkPath);
      assert.equal(exists(linkPath), false);
      assert.equal(fs.readFileSync(nodePath.join(folder, 'inner.txt'), 'utf8'), 'inside');
    });

    it('does nothing when nothing is at the path', async () => {
      await port.deleteEmptyFolder(at('missing'));
      assert.deepEqual(fs.readdirSync(dir), []);
    });
  });

  describe('rename', () => {
    it('without overwrite rejects onto an existing file and keeps both files', async () => {
      const from = write('from.txt', 'source');
      const to = write('to.txt', 'already there');
      await assert.rejects(port.rename(from, to, false));
      assert.equal(fs.readFileSync(from, 'utf8'), 'source');
      assert.equal(fs.readFileSync(to, 'utf8'), 'already there');
    });

    it('with overwrite replaces an existing file', async () => {
      const from = write('from.txt', 'source');
      const to = write('to.txt', 'already there');
      await port.rename(from, to, true);
      assert.equal(exists(from), false);
      assert.equal(fs.readFileSync(to, 'utf8'), 'source');
    });

    it('without overwrite changes only the case of a name on a case-insensitive disk', async function () {
      const from = write('case.txt', 'same file');
      if (!exists(at('CASE.txt'))) {
        // The disk tells the two names apart: there is no case-only rename to check.
        this.skip();
      }
      await port.rename(from, at('CASE.txt'), false);
      assert.deepEqual(fs.readdirSync(dir), ['CASE.txt']);
      assert.equal(fs.readFileSync(at('CASE.txt'), 'utf8'), 'same file');
    });
  });

  describe('readDirectory', () => {
    it('lists a link to a file as fileLink', async () => {
      link('file-link.txt', write('target.txt', 'bytes'), 'file');
      const entries = new Map(await port.readDirectory(dir));
      assert.equal(entries.get('file-link.txt'), 'fileLink');
      assert.equal(entries.get('target.txt'), 'file');
    });

    it('lists a link to a folder as symlink', async () => {
      link('folder-link', folderWithFile('target'), 'dir');
      const entries = new Map(await port.readDirectory(dir));
      assert.equal(entries.get('folder-link'), 'symlink');
      assert.equal(entries.get('target'), 'directory');
    });

    it('lists a link whose target is missing as symlink', async () => {
      link('dangling', at('nowhere'), 'file');
      const entries = new Map(await port.readDirectory(dir));
      assert.equal(entries.get('dangling'), 'symlink');
    });
  });
});
