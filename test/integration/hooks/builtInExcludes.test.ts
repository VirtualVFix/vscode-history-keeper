// The built-in excludes, in the window with folders: generated folders and files the built-in list names get no history
// from saves, with `historyKeeper.exclude` at its default `[]` and with the user's own patterns, which add to the list
// instead of replacing it. An entry that starts with `!` takes matching files back, but doesn't lift the dot rule.
// Each test works in a fresh folder of its own and checks a plain file next to the file under test, so a test can't
// pass because nothing works.
import * as assert from 'node:assert/strict';
import * as nodePath from 'node:path';
import { Uri } from 'vscode';
import { userSetting } from '../commands/helpers';
import { Cleanup, closeAllEditors, editAndSave, hooksFixture, projectPath, versionsOf, versionText, type HooksFixture } from './helpers';
import { freshFolder } from './outsideWatch';
import { kindsOf, only, uniqueName } from './scenario';

describe('built-in excludes', function () {
  // A save of a control file and of the file under test.
  this.timeout(40000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  /** This test's own folder under `alpha/hooks/`, removed on clean-up. */
  let folder: string;

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async function () {
    await closeAllEditors();
    await userSetting(cleanup, 'mergeWindow', 0);
    await userSetting(cleanup, 'enabled', 'always');
    // Changes on disk stay out: only the saves of each test keep versions.
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    const name = uniqueName((this.currentTest?.title ?? 'test').replace(/[^a-z]+/gi, '-').slice(0, 24), '');
    folder = freshFolder(cleanup, projectPath('alpha', 'hooks'), name);
  });

  afterEach(async () => {
    try {
      await fixture.hooks.idle();
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /** A file at `relative` in this test's folder, holding `text`, removed with its history on clean-up. */
  function fileAt(relative: string, text: string): string {
    const path = Uri.file(nodePath.join(folder, ...relative.split('/'))).fsPath;
    cleanup.writeFile(fixture.store, path, text);
    return path;
  }

  /** Saves into a plain file next to the file under test and checks it got a save version: the hooks work here. */
  async function controlSave(): Promise<void> {
    const control = fileAt('control.txt', 'control\n');
    await editAndSave(fixture.hooks, control, 'control saved\n');
    const kinds = kindsOf(await versionsOf(fixture.store, control));
    assert.ok(kinds.includes('save'), `setup not reached: the save of the control file kept no version (${kinds.join(', ')})`);
  }

  /** Saves `text` into the file at `relative` and returns the kinds of its versions. */
  async function kindsAfterSave(relative: string, before: string, text: string): Promise<string[]> {
    const path = fileAt(relative, before);
    await editAndSave(fixture.hooks, path, text);
    return kindsOf(await versionsOf(fixture.store, path));
  }

  describe('with exclude at its default', () => {
    for (const [relative, group] of [
      ['build/x.js', 'build/'],
      ['bin/run.sh', 'bin/'],
      ['vendor/m.go', 'vendor/'],
    ] as const) {
      it(`keeps no version of a saved ${relative}, which the built-in list keeps out by ${group}`, async () => {
        await controlSave();

        assert.deepEqual(await kindsAfterSave(relative, 'before\n', 'after\n'), []);
      });
    }
  });

  describe("with the user's own exclude patterns", () => {
    it('keeps no version of a saved build/x.js when exclude lists only a pattern of its own', async () => {
      await userSetting(cleanup, 'exclude', ['**/*.scratch']);
      await controlSave();

      assert.deepEqual(await kindsAfterSave('build/x.js', 'before\n', 'after\n'), []);
    });

    it("keeps no version of a saved file that the user's own exclude pattern matches, next to the built-in list", async () => {
      await userSetting(cleanup, 'exclude', ['**/*.scratch']);
      await controlSave();

      assert.deepEqual(await kindsAfterSave('notes.scratch', 'before\n', 'after\n'), []);
    });
  });

  describe('a ! entry in exclude', () => {
    it('keeps a save version of a saved build/x.js once exclude takes build/ back with !**/build/**', async () => {
      await userSetting(cleanup, 'exclude', ['!**/build/**']);
      // A take-back takes nothing else out: the plain file next to build/ still gets history.
      await controlSave();
      const path = fileAt('build/x.js', 'before\n');

      await editAndSave(fixture.hooks, path, 'after\n');

      const save = only((await versionsOf(fixture.store, path)).filter((version) => version.kind === 'save'), 'save version of build/x.js');
      assert.equal(await versionText(fixture.store, save), 'after\n');
    });

    it('keeps no version of a saved bin/run.sh when exclude takes back only build/', async () => {
      await userSetting(cleanup, 'exclude', ['!**/build/**']);
      await controlSave();

      assert.deepEqual(await kindsAfterSave('bin/run.sh', 'before\n', 'after\n'), []);
    });

    it("keeps no version of a saved .env that a !**/.env entry names: a take-back doesn't lift the dot rule", async () => {
      await userSetting(cleanup, 'exclude', ['!**/.env']);
      await controlSave();

      assert.deepEqual(await kindsAfterSave('.env', 'KEY=before\n', 'KEY=after\n'), []);
    });
  });
});
