// The archive port on `node:fs` (`NodeArchiveFiles`) and the Node host (`nodeArchiveHost`), on real files in a temp
// folder: links refused at the leaf, exclusive create, link that never overwrites, stamps, inodes kept across a rename.
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeArchiveFiles, nodeArchiveHost } from '../../../src/storage/archiveFiles';
import { archiveError, textOf, utf8 } from './lockTestKit';
import { makeTempDir, removeTempDir } from './zipTools';

/** The compiled port, for a child process that loads it. */
const COMPILED_PORT = path.resolve(__dirname, '../../../src/storage/archiveFiles.js');

describe('NodeArchiveFiles', () => {
  let dir = '';
  const files = new NodeArchiveFiles();

  beforeEach(() => {
    dir = makeTempDir('hk-node-files-');
  });

  afterEach(() => {
    removeTempDir(dir);
  });

  function at(name: string): string {
    return path.join(dir, name);
  }

  function skipLinksOnWindows(context: Mocha.Context): void {
    if (process.platform === 'win32') {
      // Creating a symbolic link needs a privilege there.
      context.skip();
    }
  }

  describe('opening', () => {
    it('returns undefined from openRead for a missing file', async () => {
      assert.equal(await files.openRead(at('missing.zip')), undefined);
    });

    it('opens an existing file for reading', async () => {
      fs.writeFileSync(at('a.zip'), 'hello');
      const handle = await files.openRead(at('a.zip'));
      assert.ok(handle !== undefined);
      assert.equal(handle.path, at('a.zip'));
      assert.equal(textOf(await handle.read(0, 100)), 'hello');
      await handle.close();
    });

    it('refuses a symbolic link in openRead with io', async function () {
      skipLinksOnWindows(this);
      fs.writeFileSync(at('target.zip'), 'target');
      fs.symlinkSync(at('target.zip'), at('link.zip'));
      await assert.rejects(files.openRead(at('link.zip')), archiveError('io'));
    });

    it('refuses a symbolic link in openWrite with io and leaves the target alone', async function () {
      skipLinksOnWindows(this);
      fs.writeFileSync(at('target.zip'), 'target');
      fs.symlinkSync(at('target.zip'), at('link.zip'));
      await assert.rejects(files.openWrite(at('link.zip')), archiveError('io'));
      assert.equal(fs.readFileSync(at('target.zip'), 'utf8'), 'target');
    });

    it('refuses a link to a missing file in openWrite and creates nothing', async function () {
      skipLinksOnWindows(this);
      fs.symlinkSync(at('nowhere.zip'), at('dangling.zip'));
      await assert.rejects(files.openWrite(at('dangling.zip')), archiveError('io'));
      assert.equal(fs.existsSync(at('nowhere.zip')), false);
    });

    it('creates an empty file in openWrite when nothing is there', async () => {
      const handle = await files.openWrite(at('new.zip'));
      await handle.close();
      assert.equal(fs.readFileSync(at('new.zip')).length, 0);
    });

    it('keeps the bytes of an existing file in openWrite', async () => {
      fs.writeFileSync(at('a.zip'), 'kept');
      const handle = await files.openWrite(at('a.zip'));
      await handle.close();
      assert.equal(fs.readFileSync(at('a.zip'), 'utf8'), 'kept');
    });

    it('rejects with io and the Node error as cause when the folder is missing', async () => {
      await assert.rejects(files.openWrite(at('no-folder/a.zip')), (error: unknown) => {
        archiveError('io')(error);
        assert.ok(error instanceof Error);
        assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, 'ENOENT');
        return true;
      });
    });
  });

  describe('createExclusive', () => {
    it('creates a file with the given bytes and opens it for writing', async () => {
      const handle = await files.createExclusive(at('lock'), utf8('owner'));
      await handle.write(5, utf8('!'));
      await handle.close();
      assert.equal(fs.readFileSync(at('lock'), 'utf8'), 'owner!');
    });

    it('rejects with exists for a taken name and leaves the file as it was', async () => {
      fs.writeFileSync(at('lock'), 'first');
      await assert.rejects(files.createExclusive(at('lock'), utf8('second')), archiveError('exists'));
      assert.equal(fs.readFileSync(at('lock'), 'utf8'), 'first');
    });

    it('rejects with exists for a symbolic link at the name, even a dangling one', async function () {
      skipLinksOnWindows(this);
      fs.symlinkSync(at('nowhere'), at('lock'));
      await assert.rejects(files.createExclusive(at('lock'), utf8('x')), archiveError('exists'));
      assert.equal(fs.existsSync(at('nowhere')), false);
    });
  });

  describe('names', () => {
    it('gives a file a second name with link', async () => {
      fs.writeFileSync(at('a'), 'shared');
      await files.link(at('a'), at('b'));
      assert.equal(fs.statSync(at('a')).ino, fs.statSync(at('b')).ino);
    });

    it('never overwrites in link: exists, and both files stay as they were', async () => {
      fs.writeFileSync(at('a'), 'one');
      fs.writeFileSync(at('b'), 'two');
      await assert.rejects(files.link(at('a'), at('b')), archiveError('exists'));
      assert.equal(fs.readFileSync(at('a'), 'utf8'), 'one');
      assert.equal(fs.readFileSync(at('b'), 'utf8'), 'two');
    });

    it('replaces the target in rename', async () => {
      fs.writeFileSync(at('from'), 'new');
      fs.writeFileSync(at('to'), 'old');
      await files.rename(at('from'), at('to'));
      assert.equal(fs.readFileSync(at('to'), 'utf8'), 'new');
      assert.equal(fs.existsSync(at('from')), false);
    });

    it('deletes a file in unlink and does not mind a missing one', async () => {
      fs.writeFileSync(at('a'), 'x');
      await files.unlink(at('a'));
      assert.equal(fs.existsSync(at('a')), false);
      await files.unlink(at('a'));
    });

    it('lists the names in a folder, and nothing for a missing folder', async () => {
      fs.writeFileSync(at('a.zip'), 'x');
      fs.writeFileSync(at('b.zip.hk-lock'), 'x');
      assert.deepEqual([...(await files.list(dir))].sort(), ['a.zip', 'b.zip.hk-lock']);
      assert.deepEqual([...(await files.list(at('missing')))], []);
    });

    it('flushes a folder with syncFolder without throwing', async () => {
      await files.syncFolder(dir);
    });
  });

  describe('stamps and small reads', () => {
    it('gives bigint dev and ino from lstat, the size and the mtime', async () => {
      fs.writeFileSync(at('a.zip'), 'twelve bytes');
      const stamp = await files.stamp(at('a.zip'));
      const real = fs.lstatSync(at('a.zip'), { bigint: true });
      assert.ok(stamp !== undefined);
      assert.equal(typeof stamp.dev, 'bigint');
      assert.equal(typeof stamp.ino, 'bigint');
      assert.equal(stamp.dev, real.dev);
      assert.equal(stamp.ino, real.ino);
      assert.equal(stamp.size, 12);
      assert.ok(Math.abs(stamp.mtimeMs - fs.lstatSync(at('a.zip')).mtimeMs) < 1);
    });

    it('returns undefined from stamp for a missing file', async () => {
      assert.equal(await files.stamp(at('missing')), undefined);
    });

    it('stamps a symbolic link itself, not its target', async function () {
      skipLinksOnWindows(this);
      fs.writeFileSync(at('target.zip'), 'a much longer target file');
      fs.symlinkSync(at('target.zip'), at('link.zip'));
      const stamp = await files.stamp(at('link.zip'));
      assert.ok(stamp !== undefined);
      assert.equal(stamp.ino, fs.lstatSync(at('link.zip'), { bigint: true }).ino);
      assert.notEqual(stamp.ino, fs.statSync(at('target.zip'), { bigint: true }).ino);
    });

    it('reads a whole small file, the first bytes of a larger one, and undefined for a missing one', async () => {
      fs.writeFileSync(at('lock'), '0123456789');
      assert.equal(textOf(await files.readSmall(at('lock'), 100)), '0123456789');
      assert.equal(textOf(await files.readSmall(at('lock'), 4)), '0123');
      assert.equal(await files.readSmall(at('missing'), 100), undefined);
    });

    it('sets the mtime with touch', async () => {
      fs.writeFileSync(at('lock'), 'x');
      const time = Date.UTC(2026, 0, 2, 3, 4, 5);
      await files.touch(at('lock'), time);
      assert.ok(Math.abs(fs.statSync(at('lock')).mtimeMs - time) < 1);
    });
  });

  describe('handles', () => {
    it('reads short only at the end of the file', async () => {
      fs.writeFileSync(at('a'), '0123456789');
      const handle = await files.openRead(at('a'));
      assert.ok(handle !== undefined);
      assert.equal(textOf(await handle.read(2, 3)), '234');
      assert.equal(textOf(await handle.read(5, 100)), '56789');
      assert.equal((await handle.read(20, 4)).length, 0);
      await handle.close();
    });

    it('writes at a position, grows the file, truncates and syncs', async () => {
      const handle = await files.openWrite(at('a'));
      await handle.write(0, utf8('hello'));
      await handle.write(8, utf8('!'));
      assert.equal((await handle.stamp()).size, 9);
      await handle.truncate(5);
      await handle.sync();
      await handle.close();
      assert.equal(fs.readFileSync(at('a'), 'utf8'), 'hello');
    });

    it('stamps the open file like lstat of its path', async () => {
      fs.writeFileSync(at('a'), 'bytes');
      const handle = await files.openWrite(at('a'));
      const stamp = await handle.stamp();
      await handle.close();
      const real = fs.lstatSync(at('a'), { bigint: true });
      assert.equal(stamp.dev, real.dev);
      assert.equal(stamp.ino, real.ino);
      assert.equal(stamp.size, 5);
    });

    it('keeps its inode when another file is renamed over its path', async () => {
      fs.writeFileSync(at('archive.zip'), 'old file');
      const handle = await files.openWrite(at('archive.zip'));
      fs.writeFileSync(at('other.zip'), 'new file');
      fs.renameSync(at('other.zip'), at('archive.zip'));
      const held = await handle.stamp();
      const atPath = await files.stamp(at('archive.zip'));
      assert.ok(atPath !== undefined);
      assert.notEqual(held.ino, atPath.ino);
      await handle.write(0, utf8('OLD'));
      await handle.close();
      assert.equal(fs.readFileSync(at('archive.zip'), 'utf8'), 'new file', 'the write went to the old inode');
    });
  });
});

describe('nodeArchiveHost', () => {
  const host = nodeArchiveHost();

  it('names this process and this machine', () => {
    assert.equal(host.pid, process.pid);
    assert.equal(host.host, os.hostname());
  });

  it('sees this process alive', () => {
    assert.equal(host.isAlive(process.pid), true);
  });

  it('sees the PID of a finished child as not alive', () => {
    const child = spawnSync(process.execPath, ['-e', ''], { timeout: 10000 });
    assert.equal(child.status, 0);
    assert.equal(host.isAlive(child.pid), false);
  });

  it('makes tokens of 16 lowercase hex characters, a new one each time', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const token = host.token();
      assert.match(token, /^[0-9a-f]{16}$/);
      tokens.add(token);
    }
    assert.equal(tokens.size, 20);
  });

  it('tells the time and sleeps', async () => {
    const before = Date.now();
    assert.ok(Math.abs(host.now() - before) < 1000);
    await host.sleep(20);
    assert.ok(Date.now() - before >= 15);
  });

  it('ticks with every() until the timer is disposed', async () => {
    let ticks = 0;
    const timer = host.every(10, () => {
      ticks += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    timer.dispose();
    const atDispose = ticks;
    assert.ok(atDispose >= 1, 'it ticked');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(ticks, atDispose, 'no tick after dispose');
  });

  it('never keeps a process alive with an every() timer', function () {
    this.timeout(15000);
    // The child watches this process and has a hard limit, both unref'd, so it never outlives the run.
    const source = [
      `const guard = ${process.pid};`,
      "setInterval(() => { try { process.kill(guard, 0); } catch (e) { if (e.code === 'ESRCH') process.exit(4); } }, 500).unref();",
      'setTimeout(() => process.exit(3), 9000).unref();',
      `require(${JSON.stringify(COMPILED_PORT)}).nodeArchiveHost().every(60000, () => {});`,
    ].join('\n');
    const child = spawnSync(process.execPath, ['-e', source], { timeout: 12000 });
    assert.equal(child.error, undefined, 'the child ended before the time limit');
    assert.equal(child.status, 0, `exit ${String(child.status)} (3: the timer kept it alive): ${child.stderr?.toString() ?? ''}`);
  });
});
