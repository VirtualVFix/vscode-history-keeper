// The fixture's `alpha/.history`, with versions in the `.history` format, reads as it is and stays unchanged.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { cleanupStorage, holdsTrackedAlphaHistory, setUpStorage, trackedAlphaHistoryFiles, TRACKED_ALPHA_HISTORY, type StorageEnv } from './helpers';

/** The fixture's versions, as paths relative to alpha's `.history`, with the source each belongs to (relative to alpha). */
const FIXTURE_VERSIONS: readonly { readonly version: string; readonly source: string }[] = [
  { version: '.env_20261120090000.local', source: '.env.local' },
  { version: '.gitignore_20261120090000', source: '.gitignore' },
  { version: 'LICENSE_20261120090000', source: 'LICENSE' },
  { version: 'notes.v2_20261120090000.md', source: 'notes.v2.md' },
  { version: 'src/jest.config_20261120090000.js', source: 'src/jest.config.js' },
  { version: 'src/main_20261120090000.ts', source: 'src/main.ts' },
  { version: 'src/main_20261121100000.ts', source: 'src/main.ts' },
  { version: 'src/old_20261120090000.ts', source: 'src/old.ts' },
];

describe('storage: the fixture history in the `.history` format', () => {
  let env: StorageEnv;
  const inAlpha = (relativePath: string): string => join(env.alpha.root, ...relativePath.split('/'));
  const inHistory = (relativePath: string): string => join(env.alpha.root, PROJECT_HISTORY_FOLDER, ...relativePath.split('/'));

  beforeEach(async () => {
    env = await setUpStorage();
  });
  afterEach(cleanupStorage);

  it('lists every fixture version under its source file', async () => {
    const files = await env.store.listFiles(env.alpha);
    const listed = files.flatMap((file) => file.versions.map((version) => ({ version: version.versionPath, source: version.sourcePath })));
    for (const expected of FIXTURE_VERSIONS) {
      assert.ok(
        listed.some((entry) => entry.version === inHistory(expected.version) && entry.source === inAlpha(expected.source)),
        `${expected.version} is not listed under ${expected.source}`,
      );
    }
  });

  it('groups the fixture versions into one entry per source file', async () => {
    const files = await env.store.listFiles(env.alpha);
    const sources = files.map((file) => file.sourcePath).sort();
    const expected = [...new Set(FIXTURE_VERSIONS.map((entry) => inAlpha(entry.source)))].sort();
    assert.deepEqual(sources, expected);
  });

  it('marks src/old.ts, whose source is gone, as deleted and no other fixture file', async () => {
    const files = await env.store.listFiles(env.alpha);
    assert.ok(files.length > 0, 'listFiles returned nothing');
    for (const file of files) {
      assert.equal(file.deleted, file.sourcePath === inAlpha('src/old.ts'), `deleted is wrong for ${file.sourcePath}`);
    }
  });

  it('gives each listed file the alpha project', async () => {
    const files = await env.store.listFiles(env.alpha);
    assert.ok(files.length > 0, 'listFiles returned nothing');
    for (const file of files) {
      assert.deepEqual({ ...file.project }, { ...env.alpha }, `wrong project for ${file.sourcePath}`);
    }
  });

  it('lists src/main.ts, the newest change, first', async () => {
    const files = await env.store.listFiles(env.alpha);
    assert.equal(files[0]?.sourcePath, inAlpha('src/main.ts'));
  });

  it('does not list README.txt or README.md, which are no version names', async () => {
    const files = await env.store.listFiles(env.alpha);
    const versionPaths = files.flatMap((file) => file.versions.map((version) => version.versionPath));
    assert.ok(versionPaths.length > 0, 'listFiles returned nothing');
    assert.ok(!versionPaths.includes(inHistory('src/README.txt')), 'src/README.txt is listed');
    assert.ok(!versionPaths.includes(inHistory('README.md')), 'README.md is listed');
    assert.ok(!files.some((file) => file.sourcePath.includes('README')), 'a README is listed as a source');
  });

  it('lists the two versions of src/main.ts newest first with their timestamps and times', async () => {
    const versions = await env.store.listVersions(inAlpha('src/main.ts'));
    assert.deepEqual(
      versions.map((version) => ({ versionPath: version.versionPath, timestamp: version.timestamp, time: version.time })),
      [
        { versionPath: inHistory('src/main_20261121100000.ts'), timestamp: '20261121100000', time: new Date(2026, 10, 21, 10, 0, 0).getTime() },
        { versionPath: inHistory('src/main_20261120090000.ts'), timestamp: '20261120090000', time: new Date(2026, 10, 20, 9, 0, 0).getTime() },
      ],
    );
  });

  it('reads fixture versions without a sidecar as save versions of src/main.ts', async () => {
    const versions = await env.store.listVersions(inAlpha('src/main.ts'));
    assert.equal(versions.length, 2);
    for (const version of versions) {
      assert.equal(version.kind, 'save');
      assert.equal(version.sourcePath, inAlpha('src/main.ts'));
      assert.equal(version.note, undefined);
      assert.equal(version.source, undefined);
    }
  });

  it('lists the version of the dotfile .env.local, whose extension is .local', async () => {
    const versions = await env.store.listVersions(inAlpha('.env.local'));
    assert.deepEqual(
      versions.map((version) => version.versionPath),
      [inHistory('.env_20261120090000.local')],
    );
  });

  it('reads a fixture version with the bytes on disk', async () => {
    const versions = await env.store.listVersions(inAlpha('src/main.ts'));
    const older = versions.find((version) => version.timestamp === '20261120090000');
    assert.ok(older, 'the older version of src/main.ts is not listed');
    const bytes = await env.store.readVersion(older);
    assert.ok(Buffer.from(bytes).equals(readFileSync(join(TRACKED_ALPHA_HISTORY, 'src', 'main_20261120090000.ts'))));
  });

  it('maps a fixture version path back to its source file', async () => {
    const version = await env.store.versionAt(inHistory('src/main_20261120090000.ts'));
    assert.ok(version, 'versionAt found no version');
    assert.equal(version.sourcePath, inAlpha('src/main.ts'));
    assert.equal(version.timestamp, '20261120090000');
    assert.equal(version.kind, 'save');
  });

  it('maps a version of a file without extension and one with several dots back to their sources', async () => {
    const license = await env.store.versionAt(inHistory('LICENSE_20261120090000'));
    const notes = await env.store.versionAt(inHistory('notes.v2_20261120090000.md'));
    assert.equal(license?.sourcePath, inAlpha('LICENSE'));
    assert.equal(notes?.sourcePath, inAlpha('notes.v2.md'));
  });

  it('maps the version of a deleted source back to its old path', async () => {
    const version = await env.store.versionAt(inHistory('src/old_20261120090000.ts'));
    assert.equal(version?.sourcePath, inAlpha('src/old.ts'));
  });

  it('gives no version for README.txt, which is no version name', async () => {
    assert.equal(await env.store.versionAt(inHistory('src/README.txt')), undefined);
  });

  it('leaves every fixture history file on disk unchanged after reading it', async () => {
    await env.store.listFiles(env.alpha);
    for (const version of await env.store.listVersions(inAlpha('src/main.ts'))) {
      await env.store.readVersion(version);
    }
    await env.store.versionAt(inHistory('src/main_20261120090000.ts'));
    assert.ok(trackedAlphaHistoryFiles().length >= 10, 'the tracked fixture history looks incomplete');
    assert.ok(holdsTrackedAlphaHistory(join(env.alpha.root, PROJECT_HISTORY_FOLDER)), 'a fixture history file changed');
    assert.ok(!existsSync(inHistory('src/main_20261120090000.ts.meta.json')), 'reading wrote a sidecar');
  });
});
