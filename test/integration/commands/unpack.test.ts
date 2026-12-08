// History: Unpack Archives and the question when `storage.archive` turns `off`. Each test writes in folder mode in a
// temp storage folder of its own, so the only archives in this window's roots are the ones the test made: versions of a
// file in alpha/commands saved through the store into alpha's month archive there. The modals are answered through the
// hooks' `ui` seam (`confirm` and `ask`, whichever the code asks with), as the storage switch tests do.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { commands, ConfigurationTarget, extensions, workspace } from 'vscode';
import { ArchiveOffQuestion } from '../../../src/commands/archiveOffQuestion';
import { COMMANDS, CONFIG_SECTION, EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi, HistoryStore, Log } from '../../../src/contracts';
import { archiveFileName, parseArchiveFileName } from '../../../src/core/archive/names';
import { folderRootName } from '../../../src/core/storage/layout';
import type { HooksTestHooks } from '../../../src/hooks';
import type { HooksUi } from '../../../src/hooks/ui';
import { META_SUFFIX, type Version } from '../../../src/model';
import { Cleanup, closeAllEditors, folderRoot, hooksFixture, recordMessages, waitFor, type UiCall } from '../hooks/helpers';
import { settle } from '../hooks/scenario';
import { archiveReader, assertArchived, logMark, storeLogLinesSince, untilStoreIdle } from '../storage/archiveHelpers';
import { entryNameOf, writeArchive } from '../storage/intakeHelpers';
import { commandFile, uniqueName, useTempStorageFolder, userSetting } from './helpers';

const UNPACK_COMMAND = COMMANDS.unpackArchives;
const TURN_OFF = 'Unpack and Turn Off';
const UNPACK = 'Unpack';
const KEEP = 'Keep Archives';
const OFF_QUESTION = 'Unpack archived history into plain files?';
/** Longer than the 1 s quiet time of the settings listeners: the wait of "nothing is asked" checks. */
const PAST_DEBOUNCE_MS = 2500;

const CURRENT = 'current café\n';
const FIRST = 'first π ≈ 3.14 ✓\n';
const SECOND = 'second\n';
const CHECKPOINT = 'checkpoint ✓\n';
const NOTE = 'Before the unpack';

/** One modal or question, through `ui.confirm` (one action and Cancel) or `ui.ask`. */
interface Question {
  readonly method: 'confirm' | 'ask';
  readonly message: string;
  readonly detail: string | undefined;
  /** The buttons offered besides the Cancel a modal always has. */
  readonly actions: readonly string[];
  readonly modal: boolean;
}

/** What a version is, apart from where it is. */
interface VersionFacts {
  readonly timestamp: string;
  readonly kind: string;
  readonly note: string | undefined;
  readonly text: string;
}

/** The storage switch's own questions: a test answers Keep Both to them and leaves them out of its record. */
const STORAGE_SWITCH = /^(Move existing history|Finish moving the history)/;

describe('History: Unpack Archives and the question when storage.archive turns off', function () {
  this.timeout(30000);
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;
  let api: HistoryKeeperApi;
  let messages: UiCall[];
  /** The temp storage folder of the test. */
  let folder: string;
  /** alpha's storage root in it. */
  let alphaRoot: string;

  beforeEach(async () => {
    ({ store, hooks } = await hooksFixture());
    const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
    assert.ok(extension);
    api = await extension.activate();
    await closeAllEditors();
    // Node writes in these tests must not turn into `disk` versions.
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    messages = recordMessages(cleanup, hooks);
    folder = await useTempStorageFolder(cleanup, store, hooks, 'unpack');
    alphaRoot = nodePath.join(folder, folderRootName(folderRoot('alpha'), nodePath));
    // Runs after the test's own settings are put back (a migration may start when `storage.archive` goes back to
    // `monthly`) and before the store leaves the temp folder.
    cleanup.defer(() => untilStoreIdle(api));
  });

  afterEach(async () => {
    try {
      await closeAllEditors();
      await hooks.idle();
    } finally {
      await cleanup.run();
    }
  });

  /**
   * Replaces `ui.confirm` and `ui.ask` with recorders that answer with `answer(question)`: the label of the button, or
   * undefined for Cancel or a dismissed question. The storage switch's questions get Keep Both and are not recorded.
   */
  function answerQuestions(answer: (question: Question) => string | undefined): Question[] {
    const asked: Question[] = [];
    cleanup.ui(hooks, 'confirm', (message: string, detail: string | undefined, action: string) => {
      const question: Question = { method: 'confirm', message, detail, actions: [action], modal: true };
      asked.push(question);
      return Promise.resolve(answer(question) === action);
    });
    const ask: HooksUi['ask'] = <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
      if (STORAGE_SWITCH.test(message)) {
        return Promise.resolve(actions.find((action) => action === 'Keep Both'));
      }
      const question: Question = { method: 'ask', message, detail, actions: actions.filter((action) => action !== 'Cancel'), modal };
      asked.push(question);
      const chosen = answer(question);
      return Promise.resolve(actions.find((action) => action === chosen));
    };
    cleanup.ui(hooks, 'ask', ask);
    return asked;
  }

  /** The questions about the `off` switch among `asked`. */
  function offQuestions(asked: readonly Question[]): Question[] {
    return asked.filter((question) => question.message === OFF_QUESTION);
  }

  /** A file in alpha/commands holding `CURRENT`, with a save `FIRST`, a save `SECOND` and a checkpoint with a note, each in alpha's month archive. */
  async function fileWithArchivedVersions(prefix: string): Promise<{ path: string; versions: Version[] }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), CURRENT);
    const now = Date.now();
    const requests = [
      { content: FIRST, kind: 'save' as const, time: now - 90_000 },
      { content: SECOND, kind: 'save' as const, time: now - 60_000 },
      { content: CHECKPOINT, kind: 'checkpoint' as const, note: NOTE, time: now - 30_000 },
    ];
    const versions: Version[] = [];
    for (const { content, ...request } of requests) {
      const outcome = await store.saveVersion(path, { ...request, content: new TextEncoder().encode(content), force: true });
      assert.ok(outcome.saved, `setup: the ${request.kind} of ${path} was not saved`);
      assertArchived(outcome.version, `setup: the ${request.kind}`);
      versions.push(outcome.version);
    }
    return { path, versions };
  }

  /** What the store lists for `path`, newest first, with the text of each version. */
  async function factsOf(path: string): Promise<VersionFacts[]> {
    const facts: VersionFacts[] = [];
    for (const version of await store.listVersions(path)) {
      facts.push({ timestamp: version.timestamp, kind: version.kind, note: version.note, text: new TextDecoder().decode(await store.readVersion(version)) });
    }
    return facts;
  }

  /** Every archive file in the temp storage folder, relative with `/`, sorted. */
  function archivesInFolder(): string[] {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = nodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (parseArchiveFileName(entry.name) !== undefined) {
          found.push(nodePath.relative(folder, full).split(nodePath.sep).join('/'));
        }
      }
    };
    walk(folder);
    return found.sort();
  }

  /** Every file in the temp storage folder with its bytes as hex, to tell whether anything changed. */
  function snapshot(): Record<string, string> {
    const files: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = nodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else {
          files[nodePath.relative(folder, full)] = fs.readFileSync(full).toString('hex');
        }
      }
    };
    walk(folder);
    return files;
  }

  /** The plain path a version in an archive gets when it is unpacked: the archive segment taken out of its path. */
  function plainPathOf(version: Version): string {
    const { archivePath, entryName } = assertArchived(version);
    return nodePath.join(nodePath.dirname(archivePath), ...entryName.split('/'));
  }

  /** `historyKeeper.storage.archive` in the user and workspace settings. */
  function archiveSetting(): { readonly global: unknown; readonly workspace: unknown } {
    const inspected = workspace.getConfiguration(CONFIG_SECTION).inspect('storage.archive');
    return { global: inspected?.globalValue, workspace: inspected?.workspaceValue };
  }

  /**
   * Puts `historyKeeper.storage.archive` back in the user and workspace settings on clean-up, as it is now: the command
   * writes it itself.
   */
  function restoreArchiveSettingLater(): void {
    const before = archiveSetting();
    cleanup.defer(async () => {
      const config = workspace.getConfiguration(CONFIG_SECTION);
      await config.update('storage.archive', before.workspace, ConfigurationTarget.Workspace);
      await config.update('storage.archive', before.global, ConfigurationTarget.Global);
      await waitFor(() => JSON.stringify(archiveSetting()) === JSON.stringify(before), 'storage.archive to be put back', 5000);
    });
  }

  /**
   * Writes an archive with one version of a new file in alpha/commands, made at noon on 1 December 2026, straight with
   * the archive layer: for the tests that start with `storage.archive` off, where the store writes no archive. Returns
   * the source path and the path the version gets when it is unpacked.
   */
  async function archivedWithoutTheStore(prefix: string): Promise<{ path: string; plainPath: string }> {
    const path = commandFile(cleanup, store, 'alpha', uniqueName(prefix), CURRENT);
    const plainPath = nodePath.join(store.locate(path).versionDir, `${nodePath.parse(path).name}_20261201120000.ts`);
    await writeArchive(nodePath.join(alphaRoot, archiveFileName('2026-12')), { [entryNameOf(alphaRoot, plainPath)]: FIRST });
    return { path, plainPath };
  }

  async function runUnpack(): Promise<void> {
    await commands.executeCommand(UNPACK_COMMAND);
    await hooks.idle();
  }

  function infos(): string[] {
    return messages.filter((call) => call.method === 'info').map((call) => call.message);
  }

  describe('the command', () => {
    it('is contributed as History: Unpack Archives and registered', async () => {
      const extension = extensions.getExtension(EXTENSION_ID);
      const contributed = (extension?.packageJSON as { contributes?: { commands?: { command: string; title: string; category?: string }[] } } | undefined)?.contributes?.commands ?? [];
      const command = contributed.find((candidate) => candidate.command === UNPACK_COMMAND);
      assert.deepEqual({ title: command?.title, category: command?.category }, { title: 'Unpack Archives', category: 'History' });
      assert.ok((await commands.getCommands(true)).includes(UNPACK_COMMAND), `${UNPACK_COMMAND} is not registered`);
    });

    it('asks in a modal that offers only Unpack and Turn Off besides Cancel while storage.archive is monthly, and says the next start would pack them again', async () => {
      await fileWithArchivedVersions('unpack-ask');
      restoreArchiveSettingLater();
      const asked = answerQuestions(() => undefined);

      await runUnpack();

      assert.equal(asked.length, 1, `questions: ${JSON.stringify(asked)}`);
      const [question] = asked;
      assert.ok(question);
      assert.equal(question.modal, true, 'the question is not modal');
      assert.deepEqual(question.actions, [TURN_OFF]);
      const said = `${question.message} ${question.detail ?? ''}`;
      assert.match(said, /again/i, `the question doesn't say the archives would be packed again: ${said}`);
    });

    it('changes nothing when the question is cancelled', async () => {
      const { path } = await fileWithArchivedVersions('unpack-cancel');
      restoreArchiveSettingLater();
      const files = snapshot();
      const listed = (await store.listVersions(path)).map((version) => version.versionPath);
      const setting = archiveSetting();
      answerQuestions(() => undefined);

      await runUnpack();

      assert.deepEqual(snapshot(), files, 'files in the storage folder changed');
      assert.deepEqual((await store.listVersions(path)).map((version) => version.versionPath), listed);
      assert.deepEqual(archiveSetting(), setting, 'storage.archive changed');
    });

    it('writes storage.archive off to the workspace settings when the workspace sets monthly, with Unpack and Turn Off', async () => {
      await fileWithArchivedVersions('unpack-workspace');
      restoreArchiveSettingLater();
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.archive', 'monthly', ConfigurationTarget.Workspace);
      await waitFor(() => archiveSetting().workspace === 'monthly', 'the workspace value of storage.archive', 5000);
      const global = archiveSetting().global;
      answerQuestions((question) => (question.actions.includes(TURN_OFF) ? TURN_OFF : undefined));

      await runUnpack();

      await waitFor(() => archiveSetting().workspace === 'off', `the workspace value off, it is ${JSON.stringify(archiveSetting())}`, 5000);
      assert.equal(archiveSetting().global, global, 'the user value changed');
    });

    it('writes storage.archive off to the user settings when only the default applies, with Unpack and Turn Off', async () => {
      await fileWithArchivedVersions('unpack-default');
      restoreArchiveSettingLater();
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.archive', undefined, ConfigurationTarget.Workspace);
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.archive', undefined, ConfigurationTarget.Global);
      await waitFor(() => archiveSetting().global === undefined && archiveSetting().workspace === undefined, 'no value of storage.archive', 5000);
      answerQuestions((question) => (question.actions.includes(TURN_OFF) ? TURN_OFF : undefined));

      await runUnpack();

      await waitFor(() => archiveSetting().global === 'off', `the user value off, it is ${JSON.stringify(archiveSetting())}`, 5000);
      assert.equal(archiveSetting().workspace, undefined, 'a workspace value was written');
    });

    it('writes storage.archive off to the user settings when the user settings set monthly, with Unpack and Turn Off', async () => {
      await fileWithArchivedVersions('unpack-user');
      restoreArchiveSettingLater();
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.archive', undefined, ConfigurationTarget.Workspace);
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.archive', 'monthly', ConfigurationTarget.Global);
      await waitFor(() => archiveSetting().global === 'monthly' && archiveSetting().workspace === undefined, 'the user value of storage.archive', 5000);
      answerQuestions((question) => (question.actions.includes(TURN_OFF) ? TURN_OFF : undefined));

      await runUnpack();

      await waitFor(() => archiveSetting().global === 'off', `the user value off, it is ${JSON.stringify(archiveSetting())}`, 5000);
      assert.equal(archiveSetting().workspace, undefined, 'a workspace value was written');
    });

    it('turns the archives into plain version files and sidecars with Unpack and Turn Off: no archive left, the same versions listed with their bytes, kinds and notes', async () => {
      const { path, versions } = await fileWithArchivedVersions('unpack-plain');
      restoreArchiveSettingLater();
      const before = await factsOf(path);
      // Read while the archive is still there: plainPathOf looks the version up in it.
      const plainPaths = versions.map(plainPathOf);
      const asked = answerQuestions((question) => (question.actions.includes(TURN_OFF) ? TURN_OFF : undefined));

      await runUnpack();
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(offQuestions(asked), [], 'the question about turning archives off came after Unpack and Turn Off');
      assert.deepEqual(archivesInFolder(), [], 'an archive is left in the storage folder');
      assert.deepEqual(await factsOf(path), before);
      assert.deepEqual(
        (await store.listVersions(path)).map((version) => version.versionPath).sort(),
        [...plainPaths].sort(),
      );
      for (const [index, plainPath] of plainPaths.entries()) {
        assert.equal(fs.readFileSync(plainPath, 'utf8'), [FIRST, SECOND, CHECKPOINT][index], `the bytes of ${plainPath}`);
      }
      const checkpoint = plainPaths[2] ?? '';
      assert.deepEqual(JSON.parse(fs.readFileSync(`${checkpoint}${META_SUFFIX}`, 'utf8')), { kind: 'checkpoint', note: NOTE });
    });

    it('says how many versions it unpacked', async () => {
      await fileWithArchivedVersions('unpack-count');
      restoreArchiveSettingLater();
      answerQuestions((question) => (question.actions.includes(TURN_OFF) ? TURN_OFF : undefined));

      await runUnpack();

      assert.ok(infos().some((message) => /\b3\b/.test(message)), `no message says 3 versions: ${JSON.stringify(messages)}`);
    });

    it('names in the Output channel a version that stayed in its archive because a different file has its plain path', async () => {
      const { versions } = await fileWithArchivedVersions('unpack-left');
      restoreArchiveSettingLater();
      const [blocked] = versions;
      assert.ok(blocked);
      const plainPath = plainPathOf(blocked);
      fs.mkdirSync(nodePath.dirname(plainPath), { recursive: true });
      fs.writeFileSync(plainPath, 'another file at the plain path\n');
      const { archivePath, entryName } = assertArchived(blocked);
      const mark = logMark(api);
      answerQuestions((question) => (question.actions.includes(TURN_OFF) ? TURN_OFF : undefined));

      await runUnpack();

      const since = storeLogLinesSince(api, mark);
      const named = since.filter((line) => line.includes(nodePath.basename(plainPath)));
      assert.ok(named.length > 0, `no log line names ${nodePath.basename(plainPath)}: ${JSON.stringify(since)}`);
      assert.equal(fs.readFileSync(plainPath, 'utf8'), 'another file at the plain path\n', 'the file at the plain path was replaced');
      assert.equal(new TextDecoder().decode(await archiveReader().readEntry(archivePath, entryName)), FIRST, 'the version left its archive');
    });

    it('asks with Unpack and no Turn Off while storage.archive is off', async () => {
      restoreArchiveSettingLater();
      // Off before any archive exists, so no question about turning it off comes.
      await userSetting(cleanup, 'storage.archive', 'off');
      await settle(hooks, PAST_DEBOUNCE_MS);
      await archivedWithoutTheStore('unpack-off');
      const asked = answerQuestions(() => undefined);

      await runUnpack();

      assert.deepEqual(
        asked.map((question) => question.actions),
        [[UNPACK]],
      );
    });

    it('unpacks and leaves storage.archive off where it is when the answer is Unpack while storage.archive is off', async () => {
      restoreArchiveSettingLater();
      await userSetting(cleanup, 'storage.archive', 'off');
      await settle(hooks, PAST_DEBOUNCE_MS);
      const { plainPath } = await archivedWithoutTheStore('unpack-off-run');
      const setting = archiveSetting();
      answerQuestions((question) => (question.actions.includes(UNPACK) ? UNPACK : undefined));

      await runUnpack();

      assert.equal(fs.readFileSync(plainPath, 'utf8'), FIRST, 'the version was not unpacked to its plain path');
      assert.deepEqual(archivesInFolder(), [], 'an archive is left');
      assert.deepEqual(archiveSetting(), setting, 'storage.archive changed');
    });

    it('asks no second question when the command runs within the quiet time after storage.archive turned off and an archive stays', async () => {
      const { versions } = await fileWithArchivedVersions('unpack-off-quiet');
      // A different file at one version's plain path keeps that version, and so its archive, after the unpack.
      const [blocked] = versions;
      assert.ok(blocked);
      const plainPath = plainPathOf(blocked);
      fs.mkdirSync(nodePath.dirname(plainPath), { recursive: true });
      fs.writeFileSync(plainPath, 'another file at the plain path\n');
      restoreArchiveSettingLater();
      const asked = answerQuestions((question) => (question.actions.includes(UNPACK) ? UNPACK : undefined));

      // The command has to start within the question's 1 s quiet time after the change; on a very slow runner it may not,
      // and then the question comes first. The window is accepted: no other test depends on it.
      await userSetting(cleanup, 'storage.archive', 'off');
      await runUnpack();
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.equal(archivesInFolder().length, 1, 'setup: the archive with the version that stays is still there');
      // The command's own confirmation is the only question: the one the switch to off would bring stays away.
      assert.deepEqual(
        asked.map((question) => question.method),
        ['confirm'],
        `questions: ${JSON.stringify(asked)}`,
      );
    });
  });

  describe('what the command says when an archive stays whole', () => {
    const STAYED = 'Some archives stayed as they are. The Output channel says why.';
    const NOTHING = 'No archived history to unpack.';

    function warnings(): string[] {
      return messages.filter((call) => call.method === 'warn').map((call) => call.message);
    }

    /** Sets storage.archive to off and waits past the quiet time, so the command asks plain Unpack and no other question comes. */
    async function archivesOff(): Promise<void> {
      restoreArchiveSettingLater();
      await userSetting(cleanup, 'storage.archive', 'off');
      await settle(hooks, PAST_DEBOUNCE_MS);
    }

    it('warns that some archives stayed, in place of "No archived history to unpack.", when another holder keeps an archive locked past the wait', async () => {
      const { versions } = await fileWithArchivedVersions('unpack-locked');
      const [first] = versions;
      assert.ok(first);
      const { archivePath } = assertArchived(first);
      // The command answers Unpack; the question that turning archives off brings is answered Keep Archives.
      answerQuestions((question) => (question.method === 'confirm' ? UNPACK : KEEP));
      await archivesOff();
      const lockPath = `${archivePath}.hk-lock`;
      // A live process on this host (the one that started the extension host) holds the lock, fresh for longer than the
      // wait. Removed first on clean-up, before storage.archive goes back to monthly.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: os.hostname(), token: '00000000000000bb', time: Date.now() }));
      cleanup.defer(() => fs.rmSync(lockPath, { force: true }));
      messages.length = 0;

      await runUnpack();

      assert.ok(fs.existsSync(archivePath), 'setup: the locked archive was unpacked');
      assert.deepEqual(warnings(), [STAYED]);
      assert.ok(!infos().includes(NOTHING), `infos: ${JSON.stringify(infos())}`);
    });

    it('warns that some archives stayed after saying how many versions it unpacked, when an archive stays whole', async () => {
      answerQuestions((question) => (question.method === 'confirm' ? UNPACK : KEEP));
      await archivesOff();
      cleanup.store(store, 'unpackArchives', () => Promise.resolve({ extracted: 2, left: [] }));
      cleanup.store(store, 'holdsArchives', () => Promise.resolve(true));

      await runUnpack();

      assert.deepEqual(infos(), ['Unpacked 2 versions.']);
      assert.deepEqual(warnings(), [STAYED]);
    });

    it('warns that some archives stayed, in place of "No archived history to unpack.", when nothing was extracted and an archive is still there', async () => {
      answerQuestions((question) => (question.method === 'confirm' ? UNPACK : KEEP));
      await archivesOff();
      cleanup.store(store, 'unpackArchives', () => Promise.resolve({ extracted: 0, left: [] }));
      cleanup.store(store, 'holdsArchives', () => Promise.resolve(true));

      await runUnpack();

      assert.deepEqual(infos(), []);
      assert.deepEqual(warnings(), [STAYED]);
    });

    it('says "No archived history to unpack." and warns nothing when nothing was extracted and no archive is left', async () => {
      answerQuestions((question) => (question.method === 'confirm' ? UNPACK : KEEP));
      await archivesOff();
      cleanup.store(store, 'unpackArchives', () => Promise.resolve({ extracted: 0, left: [] }));
      cleanup.store(store, 'holdsArchives', () => Promise.resolve(false));

      await runUnpack();

      assert.deepEqual(infos(), [NOTHING]);
      assert.deepEqual(warnings(), []);
    });
  });

  describe('the question when storage.archive turns off, once disposed', () => {
    /** A question built here over a stand-in store, as activation builds one, with a UI that records what it is asked. */
    function standInQuestion(holdsArchives: () => Promise<boolean>): { question: ArchiveOffQuestion; asked: string[]; looked: () => number } {
      const asked: string[] = [];
      let looks = 0;
      const standInStore = {
        holdsArchives: () => {
          looks += 1;
          return holdsArchives();
        },
        unpackArchives: () => Promise.resolve({ extracted: 0, left: [] }),
      };
      const quiet = (): void => undefined;
      const standInUi = {
        ask: (message: string) => {
          asked.push(message);
          return Promise.resolve(undefined);
        },
        confirm: (message: string) => {
          asked.push(message);
          return Promise.resolve(false);
        },
        info: quiet,
        warn: quiet,
        error: quiet,
      };
      const log: Log = { debug: quiet, info: quiet, warn: quiet, error: quiet };
      const question = new ArchiveOffQuestion({
        store: standInStore as unknown as HistoryStore,
        ui: standInUi as unknown as HooksUi,
        log,
        track: <T>(work: Promise<T>) => work,
        persist: <T>(work: Promise<T>) => work,
      });
      cleanup.defer(() => question.dispose());
      return { question, asked, looked: () => looks };
    }

    /** storage.archive at monthly in the user settings, settled, before a question is built. */
    async function archivesOn(): Promise<void> {
      restoreArchiveSettingLater();
      await userSetting(cleanup, 'storage.archive', 'monthly');
      await settle(hooks, PAST_DEBOUNCE_MS);
    }

    it('asks nothing when disposed while its look at the archives runs', async () => {
      await archivesOn();
      let answerLook: (holds: boolean) => void = () => undefined;
      const look = new Promise<boolean>((resolve) => {
        answerLook = resolve;
      });
      const { question, asked, looked } = standInQuestion(() => look);

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => looked() > 0, 'the question to look whether a root holds archives', 5000);
      question.dispose();
      answerLook(true);
      await settle(hooks, 500);

      assert.deepEqual(asked, []);
    });

    it('asks nothing when disposed within the quiet time after storage.archive turned off', async () => {
      await archivesOn();
      const { question, asked } = standInQuestion(() => Promise.resolve(true));

      await userSetting(cleanup, 'storage.archive', 'off');
      question.dispose();
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(asked, []);
    });
  });

  describe('the question when storage.archive turns off', () => {
    it('asks once whether to unpack, with Unpack and Keep Archives, when storage.archive goes from monthly to off while a root holds an archive', async () => {
      await fileWithArchivedVersions('off-ask');
      const asked = answerQuestions(() => undefined);

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => offQuestions(asked).length > 0, 'the question about unpacking', 5000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.equal(offQuestions(asked).length, 1, `questions: ${JSON.stringify(asked)}`);
      assert.deepEqual(offQuestions(asked)[0]?.actions, [UNPACK, KEEP]);
    });

    it('unpacks the archives when the answer is Unpack', async () => {
      const { path, versions } = await fileWithArchivedVersions('off-unpack');
      const before = await factsOf(path);
      // Read while the archive is still there: plainPathOf looks the version up in it.
      const plainPaths = versions.map(plainPathOf);
      answerQuestions((question) => (question.message === OFF_QUESTION ? UNPACK : undefined));

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => archivesInFolder().length === 0, 'the archives to be unpacked', 10000);
      await hooks.idle();

      assert.deepEqual(await factsOf(path), before);
      assert.deepEqual(
        (await store.listVersions(path)).map((version) => version.versionPath).sort(),
        [...plainPaths].sort(),
      );
    });

    it('keeps the archives, listed as before, when the answer is Keep Archives', async () => {
      const { path } = await fileWithArchivedVersions('off-keep');
      const files = snapshot();
      const listed = (await store.listVersions(path)).map((version) => version.versionPath);
      const asked = answerQuestions((question) => (question.message === OFF_QUESTION ? KEEP : undefined));

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => offQuestions(asked).length > 0, 'the question about unpacking', 5000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(snapshot(), files, 'files in the storage folder changed');
      assert.deepEqual((await store.listVersions(path)).map((version) => version.versionPath), listed);
    });

    it('keeps the archives, listed as before, when the question is dismissed', async () => {
      const { path } = await fileWithArchivedVersions('off-dismiss');
      const files = snapshot();
      const listed = (await store.listVersions(path)).map((version) => version.versionPath);
      const asked = answerQuestions(() => undefined);

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => offQuestions(asked).length > 0, 'the question about unpacking', 5000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(snapshot(), files, 'files in the storage folder changed');
      assert.deepEqual((await store.listVersions(path)).map((version) => version.versionPath), listed);
    });

    it('asks nothing when storage.archive goes from off to monthly', async () => {
      // Off before any archive exists, so that switch asks nothing either.
      await userSetting(cleanup, 'storage.archive', 'off');
      await settle(hooks, PAST_DEBOUNCE_MS);
      await archivedWithoutTheStore('off-back');
      const asked = answerQuestions(() => undefined);

      await userSetting(cleanup, 'storage.archive', 'monthly');
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(asked, []);
    });

    it('asks nothing when storage.archive goes to off and back to monthly within the quiet time', async () => {
      await fileWithArchivedVersions('off-flip');
      restoreArchiveSettingLater();
      const asked = answerQuestions(() => undefined);
      const config = workspace.getConfiguration(CONFIG_SECTION);

      await config.update('storage.archive', 'off', ConfigurationTarget.Global);
      await config.update('storage.archive', 'monthly', ConfigurationTarget.Global);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(offQuestions(asked), []);
    });

    it('asks nothing more when another setting changes after the question was answered', async () => {
      await fileWithArchivedVersions('off-later');
      const asked = answerQuestions((question) => (question.message === OFF_QUESTION ? KEEP : undefined));
      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => offQuestions(asked).length > 0, 'the question about unpacking', 5000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      await userSetting(cleanup, 'dateLocale', 'en-GB');
      await userSetting(cleanup, 'maxVersionsPerFile', 1000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.equal(offQuestions(asked).length, 1, `questions: ${JSON.stringify(asked)}`);
    });

    it('asks nothing when storage.archive turns off and no root of the window holds an archive', async () => {
      assert.deepEqual(archivesInFolder(), [], 'setup: the temp storage folder holds an archive');
      const asked = answerQuestions(() => undefined);

      await userSetting(cleanup, 'storage.archive', 'off');
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(offQuestions(asked), []);
    });
  });

  describe('a change of storage.archive while a question is open', () => {
    const CHANGED = 'The archive setting changed while the question was open. Nothing was unpacked.';

    /** Sets the user value of storage.archive, as another window or the Settings editor would, and waits until this window reads it as the effective value. */
    async function switchArchives(value: 'off' | 'monthly'): Promise<void> {
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.archive', value, ConfigurationTarget.Global);
      await waitFor(() => workspace.getConfiguration(CONFIG_SECTION).get('storage.archive') === value, `storage.archive to read ${value}`, 5000);
    }

    /** Counts the calls of `store.unpackArchives`, passing each on to the real store, until clean-up. */
    function countUnpacks(): () => number {
      let calls = 0;
      const unpackArchives = store.unpackArchives.bind(store);
      cleanup.store(store, 'unpackArchives', () => {
        calls += 1;
        return unpackArchives();
      });
      return () => calls;
    }

    /** The info and warning messages shown since the test started. */
    function said(): string[] {
      return messages.filter((call) => call.method === 'info' || call.method === 'warn').map((call) => call.message);
    }

    it("HK-49: unpacks nothing and says the setting changed when storage.archive goes from off to monthly while the command's Unpack question is open", async () => {
      restoreArchiveSettingLater();
      await userSetting(cleanup, 'storage.archive', 'off');
      await settle(hooks, PAST_DEBOUNCE_MS);
      const { plainPath } = await archivedWithoutTheStore('hk49-command-off');
      const archives = archivesInFolder();
      const unpacks = countUnpacks();
      answerQuestions(() => undefined);
      const confirmed: string[] = [];
      cleanup.ui(hooks, 'confirm', async (message: string) => {
        confirmed.push(message);
        await switchArchives('monthly');
        return true;
      });

      await runUnpack();
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(confirmed, [OFF_QUESTION], 'setup: the command did not ask its Unpack question');
      assert.equal(unpacks(), 0, 'the archives were unpacked');
      assert.equal(fs.existsSync(plainPath), false, `a plain version was written at ${plainPath}`);
      assert.deepEqual(archivesInFolder(), archives, 'the archives changed');
      assert.ok(said().includes(CHANGED), `nothing says the setting changed: ${JSON.stringify(messages)}`);
    });

    it('HK-49: unpacks nothing and says the setting changed when storage.archive goes from monthly to off while the Unpack and Turn Off question is open', async () => {
      const { path, versions } = await fileWithArchivedVersions('hk49-command-monthly');
      restoreArchiveSettingLater();
      const plainPaths = versions.map(plainPathOf);
      const listed = (await store.listVersions(path)).map((version) => version.versionPath);
      const unpacks = countUnpacks();
      // The question that the switch to off brings is dismissed.
      answerQuestions(() => undefined);
      const confirmed: string[] = [];
      cleanup.ui(hooks, 'confirm', async (_message: string, _detail: string | undefined, action: string) => {
        confirmed.push(action);
        await switchArchives('off');
        return true;
      });

      await runUnpack();
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(confirmed, [TURN_OFF], 'setup: the command did not ask Unpack and Turn Off');
      assert.equal(unpacks(), 0, 'the archives were unpacked');
      assert.deepEqual(
        plainPaths.filter((plainPath) => fs.existsSync(plainPath)),
        [],
        'plain versions were written',
      );
      assert.deepEqual((await store.listVersions(path)).map((version) => version.versionPath), listed);
      assert.ok(said().includes(CHANGED), `nothing says the setting changed: ${JSON.stringify(messages)}`);
    });

    it('HK-49: keeps the archives when storage.archive goes back to monthly while the question after the switch to off is open and the answer is Unpack', async () => {
      const { path, versions } = await fileWithArchivedVersions('hk49-question');
      restoreArchiveSettingLater();
      const plainPaths = versions.map(plainPathOf);
      const archives = archivesInFolder();
      const listed = (await store.listVersions(path)).map((version) => version.versionPath);
      const unpacks = countUnpacks();
      const asked: string[] = [];
      const ask: HooksUi['ask'] = async <T extends string>(message: string, _modal: boolean, _detail: string | undefined, actions: readonly T[]) => {
        if (STORAGE_SWITCH.test(message)) {
          return actions.find((action) => action === 'Keep Both');
        }
        asked.push(message);
        if (message !== OFF_QUESTION) {
          return undefined;
        }
        await switchArchives('monthly');
        return actions.find((action) => action === UNPACK);
      };
      cleanup.ui(hooks, 'ask', ask);

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => asked.includes(OFF_QUESTION), 'the question about unpacking', 5000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.equal(unpacks(), 0, 'the archives were unpacked');
      assert.deepEqual(
        plainPaths.filter((plainPath) => fs.existsSync(plainPath)),
        [],
        'plain versions were written',
      );
      assert.deepEqual(archivesInFolder(), archives, 'the archives changed');
      assert.deepEqual((await store.listVersions(path)).map((version) => version.versionPath), listed);
    });

    it('HK-49: asks nothing when storage.archive goes back to monthly while the question looks whether a root holds archives', async () => {
      await fileWithArchivedVersions('hk49-inventory');
      restoreArchiveSettingLater();
      // Dismissed: a question that comes all the same fails the test without unpacking anything.
      const asked = answerQuestions(() => undefined);
      const holdsArchives = store.holdsArchives.bind(store);
      let looks = 0;
      cleanup.store(store, 'holdsArchives', async () => {
        looks += 1;
        if (looks === 1) {
          await switchArchives('monthly');
        }
        return holdsArchives();
      });

      await userSetting(cleanup, 'storage.archive', 'off');
      await waitFor(() => looks > 0, 'the question to look whether a root holds archives', 5000);
      await settle(hooks, PAST_DEBOUNCE_MS);

      assert.deepEqual(offQuestions(asked), []);
    });
  });
});
