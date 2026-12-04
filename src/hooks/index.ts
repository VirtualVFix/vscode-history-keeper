// Section B's entry point: save hooks, changes on disk, renames, the two questions, the history documents and the commands.
import { env, ExtensionMode } from 'vscode';
import { registerCommands } from '../commands';
import type { ActivateHooks, Log } from '../contracts';
import { ExpectedWrites } from '../core/rules/expectedWrites';
import { resolveLocale } from '../core/rules/timeFormat';
import { HistoryDocuments } from '../documents/historyDocuments';
import type { Version } from '../model';
import { readSettings } from '../shared/settings';
import { CompareSelectionState } from './compareSelection';
import { DiskCapture } from './diskCapture';
import { IgnoreQuestion } from './ignoreQuestion';
import { InFlight } from './inflight';
import { Renames } from './renames';
import { SaveHooks } from './saveHooks';
import { StorageSwitch } from './storageSwitch';
import { createDefaultUi, type HooksUi } from './ui';

/** What integration tests get as `api.test.hooks`. */
export interface HooksTestHooks {
  /** The prompts section B uses. Tests replace single fields and put them back afterwards. */
  readonly ui: HooksUi;
  /** Every line section B wrote to the log since activation, oldest first. */
  readonly logged: readonly string[];
  /**
   * Resolves once nothing of section B is in flight: no save hook, no pending or running capture of a change on disk,
   * no open storage switch or ignore question work. Waits again if new work starts meanwhile.
   */
  idle(): Promise<void>;
  /** Forgets every ignore question answer and the "asked this session" marks, so a test can ask again. */
  resetIgnoreQuestion(): Promise<void>;
  /** The version picked with Select for Compare, if any. */
  selectedForCompare(): Version | undefined;
  /** Forgets the version picked with Select for Compare, as deleting that version does. */
  clearSelectedForCompare(): void;
}

/** Sets up the save hooks, the `historykeeper:` documents and every version and file command. */
export const activateHooks: ActivateHooks = (context, store, selection, log) => {
  const inTest = context.extensionMode === ExtensionMode.Test;
  const ui = createDefaultUi();
  const logged: string[] = [];
  const recordingLog: Log = {
    info: (message) => {
      log.info(message);
      recordIf(inTest, logged, message);
    },
    warn: (message) => {
      log.warn(message);
      recordIf(inTest, logged, message);
    },
    error: (message) => {
      log.error(message);
      recordIf(inTest, logged, message);
    },
  };

  const inflight = new InFlight();
  const track = <T>(work: Promise<T>): Promise<T> => inflight.track(work);
  const expectedWrites = new ExpectedWrites();
  const compareSelection = new CompareSelectionState(store, recordingLog);
  const ignoreQuestion = new IgnoreQuestion({ store, ui, log: recordingLog, state: context.workspaceState, expectedWrites });
  const saveHooks = new SaveHooks({ store, log: recordingLog, expectedWrites, ignoreQuestion, track });
  const diskCapture = new DiskCapture({ store, log: recordingLog, expectedWrites, track });
  const storageSwitch = new StorageSwitch({ store, ui, log: recordingLog, track });
  inflight.addBusyCheck(() => diskCapture.isPending());
  inflight.addBusyCheck(() => storageSwitch.isBusy());

  context.subscriptions.push(
    compareSelection,
    new HistoryDocuments(store, recordingLog),
    saveHooks,
    diskCapture,
    new Renames({ store, log: recordingLog, expectedWrites, track }),
    storageSwitch,
    ...registerCommands({
      store,
      selection,
      ui,
      log: recordingLog,
      compareSelection,
      expectedWrites,
      saveUnrecorded: (path, save) => saveHooks.saveUnrecorded(path, save),
      track,
      locale: () => resolveLocale(readSettings().dateLocale, env.language),
    }),
  );

  if (!inTest) {
    return {};
  }
  const testHooks: HooksTestHooks = {
    ui,
    logged,
    idle: () => inflight.idle(),
    resetIgnoreQuestion: () => ignoreQuestion.reset(),
    selectedForCompare: () => compareSelection.get(),
    clearSelectedForCompare: () => compareSelection.set(undefined),
  };
  return { testHooks };
};

/** Adds `message` to `lines` when `record` is true. Only test mode keeps the lines, so the list can't grow in real use. */
function recordIf(record: boolean, lines: string[], message: string): void {
  if (record) {
    lines.push(message);
  }
}
