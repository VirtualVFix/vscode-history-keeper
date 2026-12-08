// The cleanup puts alpha's `.history` back by difference, touching only what a test changed. Whatever a test wrote there,
// the next test must still find the tracked fixture exactly: the same names, folders included, and the same bytes.
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { PROJECT_HISTORY_FOLDER } from '../../../src/model';
import { cleanupStorage, savedVersion, setUpStorage, TRACKED_ALPHA_HISTORY, unique, writeSource, type StorageEnv } from './helpers';

/** Every entry under `dir`, relative with `/`, sorted: folders end in `/`, files carry the SHA-1 of their bytes. */
function treeOf(dir: string): string[] {
  const entries: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      const name = relative(dir, full).split(sep).join('/');
      if (entry.isDirectory()) {
        entries.push(`${name}/`);
        walk(full);
      } else {
        entries.push(`${name} ${createHash('sha1').update(readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return entries.sort();
}

describe('storage: alpha .history back to the tracked fixture after a test', () => {
  let env: StorageEnv;

  beforeEach(async () => {
    env = await setUpStorage();
  });
  // Runs once more after the test's own call, which must leave it nothing to fail on.
  afterEach(cleanupStorage);

  it('leaves alpha .history byte-identical to the tracked fixture after a test wrote, changed and removed files there', async () => {
    const history = join(env.alpha.root, PROJECT_HISTORY_FOLDER);
    const fixture = treeOf(TRACKED_ALPHA_HISTORY);
    assert.deepEqual(treeOf(history), fixture, 'setup: alpha .history did not start as the tracked fixture');
    const source = writeSource(join(env.alpha.root, 'src', `restore-${unique()}.ts`), 'restored by difference\n');
    savedVersion(await env.store.saveVersion(source, { kind: 'save' }));
    writeFileSync(join(history, `stray-${unique()}.txt`), 'a plain file the fixture lacks\n');
    writeFileSync(join(history, 'src', 'main_20261120090000.ts'), 'changed bytes of a fixture version\n');
    rmSync(join(history, 'LICENSE_20261120090000'));
    mkdirSync(join(history, 'made', 'by', 'a test'), { recursive: true });
    writeFileSync(join(history, 'made', 'by', 'notes.txt'), 'in a new folder\n');
    mkdirSync(join(history, 'empty-folder'));
    assert.notDeepEqual(treeOf(history), fixture, 'setup: the writes left alpha .history as the fixture');

    await cleanupStorage();

    assert.deepEqual(treeOf(history), fixture);
  });
});
