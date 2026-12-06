// The two questions: "Move existing history?" when the storage settings change, and "Keep .history out of git and
// search?" the first time a project gets its `.history`.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { commands, ConfigurationTarget, Uri, window, workspace } from 'vscode';
import { COMMANDS, CONFIG_SECTION } from '../../../src/constants';
import type { HooksUi } from '../../../src/hooks/ui';
import { Cleanup, closeAllEditors, editAndSave, folderRoot, hooksFixture, sleep, versionsOf, waitFor, type HooksFixture } from './helpers';
import { type AskCall, hooksFile, recordAsk, settle, uniqueName } from './scenario';

describe('storage switch question', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await cleanup.run();
  });

  /**
   * Stubs the store so the settings look changed (or not) and records `applyStorageSettings`, stubs `ui.ask` with
   * `answer`, then changes `historyKeeper.<key>`. Clean-up puts the setting back first and waits out the switch's
   * quiet time while the stubs are still in place, so no real question shows.
   */
  async function changeStorage(
    changed: boolean,
    answer: string | undefined,
    key = 'storage.folder',
    value: unknown = nodePath.join(os.tmpdir(), uniqueName('history-keeper-switch', '')),
  ): Promise<{ asked: AskCall[]; applied: boolean[] }> {
    const { store, hooks } = fixture;
    const applied: boolean[] = [];
    cleanup.store(store, 'storageSettingsChanged', () => changed);
    cleanup.store(store, 'applyStorageSettings', async (move: boolean) => {
      applied.push(move);
      return { left: [] };
    });
    const asked = recordAsk(cleanup, hooks, answer);
    cleanup.defer(() => settle(hooks, 1500));
    // `storage.folder` is machine-scoped, so it lives in the user settings.
    await cleanup.setting(key, value, key === 'storage.folder' ? ConfigurationTarget.Global : ConfigurationTarget.Workspace);
    return { asked, applied };
  }

  it('asks a modal "Move existing history?" with Move and Keep Both when storage.folder changes', async () => {
    const { asked } = await changeStorage(true, undefined);

    await waitFor(() => asked.length > 0, 'the storage switch question', 5000);

    const call = asked[0];
    assert.ok(call);
    assert.match(call.message, /Move existing history/);
    assert.equal(call.modal, true);
    assert.deepEqual(call.actions, ['Move', 'Keep Both']);
  });

  it('asks the storage switch question when storage.mode changes', async () => {
    const { asked } = await changeStorage(true, 'Keep Both', 'storage.mode', 'folder');

    await waitFor(() => asked.length > 0, 'the storage switch question', 5000);

    assert.match(asked[0]?.message ?? '', /Move existing history/);
  });

  it('moves the history when the answer is Move', async () => {
    const { applied } = await changeStorage(true, 'Move');

    await waitFor(() => applied.length > 0, 'applyStorageSettings', 5000);

    assert.deepEqual(applied, [true]);
  });

  it('keeps both when the answer is Keep Both', async () => {
    const { applied } = await changeStorage(true, 'Keep Both');

    await waitFor(() => applied.length > 0, 'applyStorageSettings', 5000);

    assert.deepEqual(applied, [false]);
  });

  it('keeps both when the question is dismissed', async () => {
    const { applied } = await changeStorage(true, undefined);

    await waitFor(() => applied.length > 0, 'applyStorageSettings', 5000);

    assert.deepEqual(applied, [false]);
  });

  it('asks nothing and applies nothing when the store says the storage settings still match', async () => {
    const { hooks } = fixture;
    const { asked, applied } = await changeStorage(false, 'Move');

    await settle(hooks, 2000);

    assert.equal(asked.length, 0, 'asked the storage switch question');
    assert.equal(applied.length, 0, 'applied the storage settings');
  });

  /** A `ui.ask` stub whose questions stay open until the test answers them. */
  interface HeldQuestions {
    /** Every question asked, oldest first. */
    readonly asked: AskCall[];
    /** The most questions open at the same time. */
    mostOpen(): number;
    /** Answers the oldest open question. */
    answer(action: string | undefined): void;
    /** Answers every open question with a dismissal and lets later ones through at once. */
    release(): void;
  }

  /**
   * Replaces `ui.ask` with questions that stay open until answered. `idle()` waits for open questions, so clean-up
   * releases them first; the test should release them in a `finally` too.
   */
  function holdQuestions(): HeldQuestions {
    const asked: AskCall[] = [];
    const open: ((action: string | undefined) => void)[] = [];
    let most = 0;
    let holding = true;
    const ask: HooksUi['ask'] = <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
      asked.push({ message, modal, detail, actions: [...actions] });
      if (!holding) {
        return Promise.resolve(undefined);
      }
      return new Promise<T | undefined>((resolve) => {
        open.push((action) => resolve(actions.find((candidate) => candidate === action)));
        most = Math.max(most, open.length);
      });
    };
    cleanup.ui(fixture.hooks, 'ask', ask);
    const release = (): void => {
      holding = false;
      for (const answer of open.splice(0)) {
        answer(undefined);
      }
    };
    cleanup.defer(release);
    return {
      asked,
      mostOpen: () => most,
      answer: (action) => open.shift()?.(action),
      release,
    };
  }

  /** The user-level `historyKeeper.storage.folder`. */
  function storageFolderSetting(): unknown {
    return workspace.getConfiguration(CONFIG_SECTION).inspect('storage.folder')?.globalValue;
  }

  it('asks one storage switch question at a time when the setting changes again while the first is open', async () => {
    const { store, hooks } = fixture;
    cleanup.store(store, 'storageSettingsChanged', () => true);
    cleanup.store(store, 'applyStorageSettings', async () => ({ left: [] }));
    const held = holdQuestions();
    cleanup.defer(() => settle(hooks, 1500));
    await cleanup.setting('storage.folder', nodePath.join(os.tmpdir(), uniqueName('history-keeper-switch', '')), ConfigurationTarget.Global);

    try {
      await waitFor(() => held.asked.length === 1, 'the first storage switch question', 5000);
      await workspace
        .getConfiguration(CONFIG_SECTION)
        .update('storage.folder', nodePath.join(os.tmpdir(), uniqueName('history-keeper-switch', '')), ConfigurationTarget.Global);
      // Past the second change's quiet time: its question must wait for the first answer.
      await sleep(2000);
      assert.equal(held.asked.length, 1, 'a second question came while the first was open');

      held.answer('Keep Both');
      await waitFor(() => held.asked.length === 2, 'the second storage switch question', 5000);

      assert.equal(held.mostOpen(), 1);
    } finally {
      held.release();
    }
  });

  it('moves nothing when the storage setting is put back before the question is answered', async () => {
    const { store, hooks } = fixture;
    const original = storageFolderSetting();
    cleanup.store(store, 'storageSettingsChanged', () => storageFolderSetting() !== original);
    const applied: boolean[] = [];
    cleanup.store(store, 'applyStorageSettings', async (move: boolean) => {
      applied.push(move);
      return { left: [] };
    });
    const held = holdQuestions();
    cleanup.defer(() => settle(hooks, 1500));
    await cleanup.setting('storage.folder', nodePath.join(os.tmpdir(), uniqueName('history-keeper-switch', '')), ConfigurationTarget.Global);

    try {
      await waitFor(() => held.asked.length === 1, 'the storage switch question', 5000);
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.folder', original, ConfigurationTarget.Global);

      held.answer('Move');
      await settle(hooks, 1500);

      assert.deepEqual(applied, []);
    } finally {
      held.release();
    }
  });
});

describe('ignore question', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  const betaHistory = (): string => nodePath.join(folderRoot('beta'), '.history');

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async () => {
    // beta has no `.history` in the fixture. The real store may have made one in an earlier test. It must be gone
    // before the reset, which notes the projects without one: only those get the question.
    fs.rmSync(betaHistory(), { recursive: true, force: true });
    await fixture.hooks.resetIgnoreQuestion();
    // Only saves ask the question here unless a test turns changes on disk on, so they stay out.
    await cleanup.setting('captureExternalChanges', 'off');
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
    fs.rmSync(betaHistory(), { recursive: true, force: true });
    // Stop watching beta, so a later test that gives it a version doesn't raise the real question and hang `idle()`.
    fixture.hooks.stopIgnoreQuestion();
  });

  /** Writes a new file in `<folder>/hooks` with Node and saves an edit of it in VS Code. */
  async function saveNewFile(folder: string): Promise<void> {
    const { store, hooks } = fixture;
    const file = hooksFile(folder, 'ignore', '.txt');
    cleanup.writeFile(store, file, 'on disk\n');
    await editAndSave(hooks, file, 'saved\n');
  }

  /** Puts beta's `search.exclude`, `files.watcherExclude` and `.gitignore` back on clean-up. */
  function restoreBetaIgnores(): void {
    const betaUri = Uri.file(folderRoot('beta'));
    for (const [section, key] of [
      ['search', 'exclude'],
      ['files', 'watcherExclude'],
    ] as const) {
      const old = workspace.getConfiguration(section, betaUri).inspect(key)?.workspaceFolderValue;
      cleanup.defer(() => workspace.getConfiguration(section, betaUri).update(key, old, ConfigurationTarget.WorkspaceFolder));
    }
    cleanup.defer(() => fs.rmSync(nodePath.join(folderRoot('beta'), '.gitignore'), { force: true }));
  }

  /** The folder-level value of `<section>.<key>` in beta, as an object of glob to flag. */
  function betaFolderValue(section: string, key: string): Record<string, unknown> {
    const value = workspace.getConfiguration(section, Uri.file(folderRoot('beta'))).inspect(key)?.workspaceFolderValue;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  }

  it('asks "Keep .history out of git and search" in beta, not modal, with Yes, Not Now and Never for This Project', async () => {
    const asked = recordAsk(cleanup, fixture.hooks, undefined);

    await saveNewFile('beta');
    await waitFor(() => asked.length > 0, 'the ignore question', 5000);

    const call = asked[0];
    assert.ok(call);
    assert.match(call.message, /Keep \.history out of git and search/);
    assert.match(call.message, /beta/);
    assert.equal(call.modal, false);
    assert.deepEqual(call.actions, ['Yes', 'Not Now', 'Never for This Project']);
  });

  it('adds .history/ to beta/.gitignore when the answer is Yes', async () => {
    restoreBetaIgnores();
    recordAsk(cleanup, fixture.hooks, 'Yes');
    const gitignore = nodePath.join(folderRoot('beta'), '.gitignore');

    await saveNewFile('beta');

    await waitFor(
      () => fs.existsSync(gitignore) && fs.readFileSync(gitignore, 'utf8').split(/\r?\n/).includes('.history/'),
      'a .history/ line in beta/.gitignore',
      5000,
    );
  });

  it('excludes .history from search and the file watcher in beta when the answer is Yes', async () => {
    restoreBetaIgnores();
    recordAsk(cleanup, fixture.hooks, 'Yes');

    await saveNewFile('beta');

    await waitFor(() => betaFolderValue('search', 'exclude')['**/.history/**'] === true, "'**/.history/**' in beta's search.exclude", 5000);
    await waitFor(
      () => betaFolderValue('files', 'watcherExclude')['**/.history/**'] === true,
      "'**/.history/**' in beta's files.watcherExclude",
      5000,
    );
  });

  it('does not ask again after Not Now', async () => {
    const asked = recordAsk(cleanup, fixture.hooks, 'Not Now');
    await saveNewFile('beta');
    await waitFor(() => asked.length > 0, 'the first ignore question', 5000);
    fs.rmSync(betaHistory(), { recursive: true, force: true });
    // Watch beta again with the answer kept, so only the answer can keep the second question away.
    fixture.hooks.watchIgnoreQuestion();

    await saveNewFile('beta');
    await settle(fixture.hooks, 500);

    assert.equal(asked.length, 1);
  });

  it('does not ask again after Never for This Project', async () => {
    const asked = recordAsk(cleanup, fixture.hooks, 'Never for This Project');
    await saveNewFile('beta');
    await waitFor(() => asked.length > 0, 'the first ignore question', 5000);
    fs.rmSync(betaHistory(), { recursive: true, force: true });
    // Watch beta again with the answer kept, so only the answer can keep the second question away.
    fixture.hooks.watchIgnoreQuestion();

    await saveNewFile('beta');
    await settle(fixture.hooks, 500);

    assert.equal(asked.length, 1);
  });

  it('never asks with suggestIgnore off', async () => {
    await cleanup.setting('suggestIgnore', false);
    const asked = recordAsk(cleanup, fixture.hooks, undefined);

    await saveNewFile('beta');
    await settle(fixture.hooks, 500);

    assert.equal(asked.length, 0);
  });

  it('does not ask for alpha, which already has a .history', async () => {
    const asked = recordAsk(cleanup, fixture.hooks, undefined);

    await saveNewFile('alpha');
    await settle(fixture.hooks, 500);

    assert.equal(asked.length, 0);
  });

  it('asks once when a file written on disk gives beta its first version', async () => {
    const { store, hooks } = fixture;
    await cleanup.setting('captureExternalChanges', 'all');
    const asked = recordAsk(cleanup, hooks, undefined);
    const file = hooksFile('beta', 'ignore-disk', '.txt');

    cleanup.writeFile(store, file, 'written by another program\n');
    await waitFor(async () => (await versionsOf(store, file)).some((version) => version.kind === 'disk'), 'a disk version of the new file');
    await waitFor(() => asked.length > 0, 'the ignore question', 5000);
    await settle(hooks, 500);

    assert.equal(asked.length, 1);
    assert.match(asked[0]?.message ?? '', /Keep \.history out of git and search in beta/);
  });

  it('asks once when Save Checkpoint gives beta its first version', async () => {
    const { store, hooks } = fixture;
    const asked = recordAsk(cleanup, hooks, undefined);
    cleanup.ui(hooks, 'input', () => Promise.resolve(''));
    // The checkpoint's "Saved a checkpoint" message stays out of the window.
    cleanup.ui(hooks, 'info', () => undefined);
    const file = hooksFile('beta', 'ignore-checkpoint', '.txt');
    cleanup.writeFile(store, file, 'checkpoint text\n');
    await window.showTextDocument(Uri.file(file));

    await commands.executeCommand(COMMANDS.saveCheckpoint);
    await hooks.idle();
    await waitFor(() => asked.length > 0, 'the ignore question', 5000);
    await settle(hooks, 500);

    assert.equal(asked.length, 1);
    assert.match(asked[0]?.message ?? '', /Keep \.history out of git and search in beta/);
  });
});
