// HK-39: Yes to the ignore question edits `.gitignore` only when it is a regular file of the project. A `.gitignore` that
// is a link (to a file outside the project, inside it, or to nothing) or a folder is left alone: nothing is written
// through it, an error is logged, and the project is not recorded as answered, so the protection is not claimed. A
// regular `.gitignore` still gets `.history/`. Most tests drive a question built here over a state of their own, as
// activation builds one, and call its `ask` for beta, which has no `.gitignore` in the fixture; the last one goes
// through the question that beta's first version brings.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { ConfigurationTarget, Uri, workspace, type Memento } from 'vscode';
import { STATE_KEYS } from '../../../src/constants';
import type { Log } from '../../../src/contracts';
import { ExpectedWrites } from '../../../src/core/rules/expectedWrites';
import { IgnoreQuestion } from '../../../src/hooks/ignoreQuestion';
import type { ProjectInfo } from '../../../src/model';
import { readSettings } from '../../../src/shared/settings';
import { tempFolder } from '../commands/helpers';
import { Cleanup, closeAllEditors, editAndSave, folderRoot, hooksFixture, waitFor, type HooksFixture } from './helpers';
import { hooksFile, recordAsk, uniqueName } from './scenario';

/** What the file outside the project holds before the question. */
const REFERENT_TEXT = 'not this project\n';

/** A workspace state in memory. */
class MemoryState implements Memento {
  private readonly values = new Map<string, unknown>();

  keys(): readonly string[] {
    return [...this.values.keys()];
  }

  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.values.has(key) ? (this.values.get(key) as T) : defaultValue;
  }

  update(key: string, value: unknown): Thenable<void> {
    if (value === undefined) {
      this.values.delete(key);
    } else {
      this.values.set(key, value);
    }
    return Promise.resolve();
  }
}

/** One line a question logged, with its level. */
interface LogLine {
  readonly level: keyof Log;
  readonly message: string;
}

describe('ignore question: a .gitignore that is no regular file of the project', function () {
  this.timeout(20000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  const betaGitignore = (): string => nodePath.join(folderRoot('beta'), '.gitignore');

  before(async () => {
    fixture = await hooksFixture();
  });

  beforeEach(async () => {
    // beta has no `.gitignore` in the fixture; one left by an earlier run would stand in the way of the link.
    fs.rmSync(betaGitignore(), { recursive: true, force: true });
    await cleanup.setting('captureExternalChanges', 'off');
    restoreBetaIgnores();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await cleanup.run();
  });

  /** Puts beta's `search.exclude` and `files.watcherExclude` back on clean-up, and removes beta's `.gitignore` whatever it is then. */
  function restoreBetaIgnores(): void {
    const betaUri = Uri.file(folderRoot('beta'));
    for (const [section, key] of [
      ['search', 'exclude'],
      ['files', 'watcherExclude'],
    ] as const) {
      const old = workspace.getConfiguration(section, betaUri).inspect(key)?.workspaceFolderValue;
      cleanup.defer(() => workspace.getConfiguration(section, betaUri).update(key, old, ConfigurationTarget.WorkspaceFolder));
    }
    // `rmSync` removes a link itself, never what it points to.
    cleanup.defer(() => fs.rmSync(betaGitignore(), { recursive: true, force: true }));
  }

  /** beta as the store knows it. */
  function betaProject(): ProjectInfo {
    const project = fixture.store.projects().find((candidate) => candidate.root === folderRoot('beta'));
    assert.ok(project, 'setup: the store has no project beta');
    return project;
  }

  /** A file outside the project holding `REFERENT_TEXT`, in a temp folder that clean-up deletes. */
  function referentOutside(): string {
    const referent = nodePath.join(tempFolder(cleanup, 'ignore-link'), 'shared.gitignore');
    fs.writeFileSync(referent, REFERENT_TEXT);
    return referent;
  }

  /** Makes beta's `.gitignore` a symbolic link to `target`. */
  function linkGitignoreTo(target: string): void {
    fs.symlinkSync(target, betaGitignore(), 'file');
    assert.ok(fs.lstatSync(betaGitignore()).isSymbolicLink(), 'setup: beta/.gitignore is not a link');
  }

  /**
   * A question built over `state` with a UI that answers `answer` and a log that records its lines, as activation builds
   * one. Its `ask` for beta runs at once: the test calls it, no change of the store is needed.
   */
  function standInQuestion(answer: string | undefined): { question: IgnoreQuestion; state: MemoryState; logged: LogLine[]; asked: string[] } {
    const state = new MemoryState();
    const logged: LogLine[] = [];
    const asked: string[] = [];
    const record =
      (level: keyof Log) =>
      (message: string): void => {
        logged.push({ level, message });
      };
    const log: Log = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
    const quiet = (): void => undefined;
    const ui = {
      ...fixture.hooks.ui,
      ask: <T extends string>(message: string, _modal: boolean, _detail: string | undefined, actions: readonly T[]) => {
        asked.push(message);
        return Promise.resolve(actions.find((action) => action === answer));
      },
      info: quiet,
      warn: quiet,
      error: quiet,
    };
    const question = new IgnoreQuestion({
      store: fixture.store,
      ui,
      log,
      state,
      expectedWrites: new ExpectedWrites(),
      track: <T>(work: Promise<T>) => work,
      inTest: true,
    });
    cleanup.defer(() => question.dispose());
    return { question, state, logged, asked };
  }

  /** Asks the stand-in question for beta, with the ignore question allowed, and checks that it was asked. */
  async function askForBeta(standIn: { question: IgnoreQuestion; asked: string[] }): Promise<void> {
    assert.equal(fixture.store.target.mode, 'project', 'setup: the store is not in project mode, so no ignore question comes');
    await standIn.question.ask(betaProject(), { ...readSettings(), suggestIgnore: true });
    assert.equal(standIn.asked.length, 1, 'setup: the question was not asked');
  }

  /** The project roots `state` records as answered Yes or asked. */
  function recordedAsked(state: MemoryState): unknown {
    return state.get(STATE_KEYS.ignoreQuestionAsked);
  }

  it('HK-39: leaves the file outside the project that a linked .gitignore points to unchanged when the answer is Yes', async () => {
    const referent = referentOutside();
    linkGitignoreTo(referent);
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    assert.equal(fs.readFileSync(referent, 'utf8'), REFERENT_TEXT);
  });

  it('HK-39: keeps a linked .gitignore a link to the same file when the answer is Yes', async () => {
    const referent = referentOutside();
    linkGitignoreTo(referent);
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    const stat = fs.lstatSync(betaGitignore());
    assert.ok(stat.isSymbolicLink(), 'beta/.gitignore is no longer a link');
    assert.equal(fs.readlinkSync(betaGitignore()), referent);
  });

  it('HK-39: logs an error naming .gitignore and the project when .gitignore is a link and the answer is Yes', async () => {
    linkGitignoreTo(referentOutside());
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    const errors = standIn.logged.filter((line) => line.level === 'error').map((line) => line.message);
    assert.ok(
      errors.some((message) => message.includes('.gitignore') && message.includes('beta')),
      `no error names .gitignore in beta: ${JSON.stringify(standIn.logged)}`,
    );
  });

  it('HK-39: does not record the project as answered when its linked .gitignore was left alone', async () => {
    linkGitignoreTo(referentOutside());
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    const recorded = recordedAsked(standIn.state);
    assert.ok(
      !(Array.isArray(recorded) && recorded.includes(folderRoot('beta'))),
      `beta is recorded in ${STATE_KEYS.ignoreQuestionAsked}: ${JSON.stringify(recorded)}`,
    );
  });

  it('HK-39: leaves the file unchanged when .gitignore is a link to a file inside the project', async () => {
    const target = nodePath.join(folderRoot('beta'), 'hooks', uniqueName('ignore-target', '.txt'));
    fs.writeFileSync(target, REFERENT_TEXT);
    cleanup.defer(() => fs.rmSync(target, { force: true }));
    linkGitignoreTo(target);
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    assert.equal(fs.readFileSync(target, 'utf8'), REFERENT_TEXT);
    assert.ok(fs.lstatSync(betaGitignore()).isSymbolicLink(), 'beta/.gitignore is no longer a link');
  });

  it('HK-39: creates no file where a .gitignore link that points to nothing leads when the answer is Yes', async () => {
    const missing = nodePath.join(tempFolder(cleanup, 'ignore-dangling'), 'missing.gitignore');
    linkGitignoreTo(missing);
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    assert.equal(fs.existsSync(missing), false, `a file was created at ${missing}`);
    assert.ok(fs.lstatSync(betaGitignore()).isSymbolicLink(), 'beta/.gitignore is no longer a link');
    const recorded = recordedAsked(standIn.state);
    assert.ok(
      !(Array.isArray(recorded) && recorded.includes(folderRoot('beta'))),
      `beta is recorded in ${STATE_KEYS.ignoreQuestionAsked}: ${JSON.stringify(recorded)}`,
    );
  });

  it('HK-39: does not record the project as answered when .gitignore is a folder', async () => {
    fs.mkdirSync(betaGitignore());
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    assert.ok(fs.lstatSync(betaGitignore()).isDirectory(), 'beta/.gitignore is no longer a folder');
    assert.deepEqual(fs.readdirSync(betaGitignore()), [], 'something was written into the folder');
    const recorded = recordedAsked(standIn.state);
    assert.ok(
      !(Array.isArray(recorded) && recorded.includes(folderRoot('beta'))),
      `beta is recorded in ${STATE_KEYS.ignoreQuestionAsked}: ${JSON.stringify(recorded)}`,
    );
  });

  it('HK-39: adds .history/ to a regular .gitignore, keeps its lines and records the project as answered when the answer is Yes', async () => {
    fs.writeFileSync(betaGitignore(), 'node_modules/\n');
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    const lines = fs.readFileSync(betaGitignore(), 'utf8').split(/\r?\n/);
    assert.ok(lines.includes('node_modules/'), `the line node_modules/ is gone: ${JSON.stringify(lines)}`);
    assert.ok(lines.includes('.history/'), `no .history/ line: ${JSON.stringify(lines)}`);
    assert.ok(!fs.lstatSync(betaGitignore()).isSymbolicLink(), 'beta/.gitignore became a link');
    assert.deepEqual(recordedAsked(standIn.state), [folderRoot('beta')]);
    assert.deepEqual(
      standIn.logged.filter((line) => line.level === 'error'),
      [],
    );
  });

  it('HK-39: creates a regular .gitignore with .history/ and records the project as answered when the project has none and the answer is Yes', async () => {
    const standIn = standInQuestion('Yes');

    await askForBeta(standIn);

    assert.ok(fs.lstatSync(betaGitignore()).isFile(), 'beta/.gitignore is no regular file');
    assert.ok(fs.readFileSync(betaGitignore(), 'utf8').split(/\r?\n/).includes('.history/'), 'no .history/ line');
    assert.deepEqual(recordedAsked(standIn.state), [folderRoot('beta')]);
  });

  describe('through the question that the first version of beta brings', () => {
    const betaHistory = (): string => nodePath.join(folderRoot('beta'), '.history');

    beforeEach(async () => {
      // As in the ignore question tests: beta must have no `.history` when the reset notes the projects without one.
      fs.rmSync(betaHistory(), { recursive: true, force: true });
      await fixture.hooks.resetIgnoreQuestion();
      cleanup.defer(async () => {
        await closeAllEditors();
        fs.rmSync(betaHistory(), { recursive: true, force: true });
        // Forgets the answer this test gave, then stops watching beta, so a later test that gives it a version doesn't
        // raise the real question and hang `idle()`.
        await fixture.hooks.resetIgnoreQuestion();
        fixture.hooks.stopIgnoreQuestion();
      });
    });

    it('HK-39: leaves the file outside the project behind a linked .gitignore unchanged and logs an error after Yes', async () => {
      const { store, hooks } = fixture;
      const referent = referentOutside();
      linkGitignoreTo(referent);
      const asked = recordAsk(cleanup, hooks, 'Yes');
      const loggedBefore = hooks.logged.length;
      const file = hooksFile('beta', 'ignore-link', '.txt');
      cleanup.writeFile(store, file, 'on disk\n');

      await editAndSave(hooks, file, 'saved\n');
      await waitFor(() => asked.length > 0, 'the ignore question', 5000);
      await waitFor(
        () => hooks.logged.slice(loggedBefore).some((line) => line.includes('.gitignore')),
        `a log line about .gitignore; the referent holds ${JSON.stringify(fs.readFileSync(referent, 'utf8'))}`,
        5000,
      );

      assert.equal(fs.readFileSync(referent, 'utf8'), REFERENT_TEXT);
      assert.ok(fs.lstatSync(betaGitignore()).isSymbolicLink(), 'beta/.gitignore is no longer a link');
    });
  });
});
