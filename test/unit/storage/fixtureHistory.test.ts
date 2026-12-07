// HistoryCore in project mode over a temp copy of the fixture `alpha`, whose `.history` holds versions in the `.history` format.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HistoryChange } from '../../../src/contracts';
import { HistoryCore } from '../../../src/core/storage/historyCore';
import type { ProjectInfo } from '../../../src/model';
import { RecordingLog } from './fakeFileSystem';
import { defaultStoreSettings, localTime } from './helpers';
import { NodeFileSystem } from './nodeFileSystem';

/** The tracked fixture, from `out/test/unit/storage` back to the repo root. */
const FIXTURE = path.resolve(__dirname, '../../../../test/fixtures/workspace/alpha');
const OLD = '20261120090000';
const NEW = '20261121100000';

/** Every file under `root`, relative path to content, so a test can tell whether anything changed. */
function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        result[path.relative(root, full)] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  walk(root);
  return result;
}

describe('HistoryCore on the fixture .history', () => {
  let tempDir = '';
  let root = '';
  let project: ProjectInfo = { name: 'alpha', root: '' };
  let fixtureBefore: Record<string, string> = {};

  before(() => {
    fixtureBefore = snapshot(FIXTURE);
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-keeper-unit-'));
    root = path.join(tempDir, 'alpha');
    fs.cpSync(FIXTURE, root, { recursive: true });
    project = { name: 'alpha', root };
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  after(() => {
    assert.deepEqual(snapshot(FIXTURE), fixtureBefore, 'the tracked fixture changed');
  });

  /** A core in project mode over the temp copy, keeping every version (the fixture dates are old). */
  function core(changes: HistoryChange[] = []): HistoryCore {
    return new HistoryCore({
      fs: new NodeFileSystem(),
      path,
      projects: () => [project],
      settings: () => ({ ...defaultStoreSettings(), mergeWindow: 0, storageMode: 'project', daysLimit: 0 }),
      home: os.homedir(),
      fallbackFolder: path.join(tempDir, 'global-storage', 'history'),
      now: () => localTime(2026, 12, 4, 12, 0, 0),
      log: new RecordingLog(),
      notify: (change) => changes.push(change),
    });
  }

  const src = (relative: string): string => path.join(root, relative);

  it('lists every file with history, 8 versions over 7 files', async () => {
    const files = await core().listFiles(project);
    assert.deepEqual(
      files.map((f) => path.relative(root, f.sourcePath)).sort(),
      ['.env.local', '.gitignore', 'LICENSE', 'notes.v2.md', path.join('src', 'jest.config.js'), path.join('src', 'main.ts'), path.join('src', 'old.ts')].sort(),
    );
    assert.equal(
      files.reduce((sum, f) => sum + f.versions.length, 0),
      8,
    );
  });

  it('puts src/main.ts first, since it changed last', async () => {
    const files = await core().listFiles(project);
    assert.equal(files[0]?.sourcePath, src('src/main.ts'));
  });

  it('marks src/old.ts as deleted and the others as present', async () => {
    const files = await core().listFiles(project);
    for (const file of files) {
      assert.equal(file.deleted, file.sourcePath === src('src/old.ts'), file.sourcePath);
    }
  });

  it('does not take README.txt or README.md for versions', async () => {
    const files = await core().listFiles(project);
    const versionNames = files.flatMap((f) => f.versions.map((v) => path.basename(v.versionPath)));
    assert.ok(!versionNames.includes('README.txt'));
    assert.ok(!versionNames.includes('README.md'));
    assert.ok(!files.some((f) => path.basename(f.sourcePath).startsWith('README')));
  });

  it('lists the two versions of src/main.ts newest first', async () => {
    const versions = await core().listVersions(src('src/main.ts'));
    assert.deepEqual(
      versions.map((v) => v.timestamp),
      [NEW, OLD],
    );
    assert.equal(versions[0]?.time, localTime(2026, 11, 21, 10, 0, 0));
    assert.equal(versions[0]?.kind, 'save');
  });

  for (const [relative, versionName] of [
    ['.env.local', `.env_${OLD}.local`],
    ['.gitignore', `.gitignore_${OLD}`],
    ['LICENSE', `LICENSE_${OLD}`],
    ['notes.v2.md', `notes.v2_${OLD}.md`],
    ['src/jest.config.js', `jest.config_${OLD}.js`],
  ] as const) {
    it(`finds ${versionName} for ${relative}`, async () => {
      const versions = await core().listVersions(src(relative));
      assert.deepEqual(
        versions.map((v) => path.basename(v.versionPath)),
        [versionName],
      );
    });
  }

  it('maps a fixture version path back to its source', async () => {
    const found = await core().versionAt(path.join(root, '.history', 'src', `main_${OLD}.ts`));
    assert.equal(found?.sourcePath, src('src/main.ts'));
  });

  it('reads the bytes of a fixture version', async () => {
    const versions = await core().listVersions(src('src/main.ts'));
    const oldest = versions[1];
    assert.ok(oldest);
    assert.equal(new TextDecoder().decode(await core().readVersion(oldest)), 'export function main(): number {\n  return 1;\n}\n');
  });

  it('changes nothing on disk while listing', async () => {
    const before = snapshot(root);
    const history = core();
    await history.listFiles(project);
    await history.listVersions(src('src/main.ts'));
    await history.versionAt(path.join(root, '.history', 'LICENSE_' + OLD));
    assert.deepEqual(snapshot(root), before);
  });

  it('saves a new version next to the fixture ones and keeps the old ones with daysLimit 0', async () => {
    const changes: HistoryChange[] = [];
    const history = core(changes);
    const outcome = await history.saveVersion(src('src/main.ts'), { kind: 'save' });
    assert.ok(outcome.saved);
    assert.equal(outcome.purged, 0);
    assert.equal(outcome.version.versionPath, path.join(root, '.history', 'src', 'main_20261204120000.ts'));
    assert.deepEqual(
      (await history.listVersions(src('src/main.ts'))).map((v) => v.timestamp),
      ['20261204120000', NEW, OLD],
    );
    assert.deepEqual(
      fs.readdirSync(path.join(root, '.history', 'src')).filter((name) => name.endsWith('.hk-tmp')),
      [],
    );
    assert.deepEqual(changes, [{ sourcePaths: [src('src/main.ts')] }]);
  });
});
