// Section B's entry point: save hooks, changes on disk, renames, the two questions, the history documents and the commands.
import { env, ExtensionMode } from 'vscode';
import { registerCommands } from '../commands';
import { ArchiveOffQuestion } from '../commands/archiveOffQuestion';
import type { ActivateHooks, Log, SectionActivation, VersionSelection } from '../contracts';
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
import { TrimNotice } from './trimNotice';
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
  /** Notes the projects without a storage root, keeping answers and session marks, so their next first version asks again. */
  watchIgnoreQuestion(): void;
  /** Forgets the noted projects, so no ignore question comes until `resetIgnoreQuestion` or `watchIgnoreQuestion`. */
  stopIgnoreQuestion(): void;
  /** The version picked with Select for Compare, if any. */
  selectedForCompare(): Version | undefined;
  /** Forgets the version picked with Select for Compare, as deleting that version does. */
  clearSelectedForCompare(): void;
  /** Replaces the History view's selection for Compare Selected from the palette; undefined puts the real one back. */
  overrideSelection(versions: readonly Version[] | undefined): void;
  /**
   * The outside files watched now: open in a tab or in the recent list, outside every workspace folder, and allowed by
   * the rules. Empty while watching outside files is off.
   */
  watchedOutsideFiles(): readonly string[];
  /** The recent list of outside files exactly as `workspaceState` holds it, or undefined when it holds none. */
  storedOutsideFiles(): unknown;
  /** Forgets which projects the size trim notice told, so the next trim of each shows it again. */
  resetTrimNotices(): void;
}

/** What `activateHooks` returns: the shared activation, plus a way to wait for history that is being written. */
export interface HooksActivation extends SectionActivation {
  /**
   * Resolves once no save hook, capture of a change on disk or rename is writing history. Questions, the storage switch
   * and commands are left out: shutdown waits for writes, never for the user. Waits again if new work starts meanwhile.
   */
  whenPersisted(): Promise<void>;
}

/** Sets up the save hooks, the `historykeeper:` documents and every version and file command. */
export const activateHooks = ((context, store, selection, log, served, metrics): HooksActivation => {
  const inTest = context.extensionMode === ExtensionMode.Test;
  const ui = createDefaultUi();
  const logged: string[] = [];
  // Only test mode keeps the lines, so the list can't grow in real use.
  const record = (message: string): void => {
    if (inTest) {
      logged.push(message);
    }
  };
  const recordingLog: Log = {
    debug: (message) => {
      log.debug(message);
      record(message);
    },
    info: (message) => {
      log.info(message);
      record(message);
    },
    warn: (message) => {
      log.warn(message);
      record(message);
    },
    error: (message) => {
      log.error(message);
      record(message);
    },
  };

  const inflight = new InFlight();
  const track = <T>(work: Promise<T>): Promise<T> => inflight.track(work);
  // Only the work that writes history, for `deactivate` to wait for: a question or a command may wait on the user.
  const persistence = new InFlight();
  const trackPersistence = <T>(work: Promise<T>): Promise<T> => persistence.track(track(work));
  const expectedWrites = new ExpectedWrites();
  const compareSelection = new CompareSelectionState(store, recordingLog);
  const ignoreQuestion = new IgnoreQuestion({ store, ui, log: recordingLog, state: context.workspaceState, expectedWrites, track, inTest });
  // Made before the save hooks, which tell it about the versions they keep.
  const diskCapture = new DiskCapture({ store, log: recordingLog, expectedWrites, state: context.workspaceState, track, trackPersistence });
  const saveHooks = new SaveHooks({
    store,
    log: recordingLog,
    expectedWrites,
    noteOutsideVersion: (path) => diskCapture.noteOutsideVersion(path),
    track: trackPersistence,
    metrics,
  });
  // Test mode only: replaces the History view's selection for Compare Selected from the palette.
  let selectionOverride: readonly Version[] | undefined;
  const hooksSelection: VersionSelection = {
    selected: () => (inTest && selectionOverride !== undefined ? selectionOverride : selection.selected()),
  };
  const storageSwitch = new StorageSwitch({
    store,
    ui,
    log: recordingLog,
    noteProjectsWithoutHistory: () => (inTest ? Promise.resolve() : ignoreQuestion.noteProjectsWithoutStorage()),
    track,
  });
  const archiveOff = new ArchiveOffQuestion({ store, ui, log: recordingLog, track, persist: trackPersistence });
  const trimNotice = new TrimNotice({ store, ui, log: recordingLog });
  inflight.addBusyCheck(() => diskCapture.isPending());
  inflight.addBusyCheck(() => storageSwitch.isBusy());
  inflight.addBusyCheck(() => archiveOff.isBusy());
  // A version held for the end of its window is work that is still to be done.
  inflight.addBusyCheck(() => store.isHolding());

  context.subscriptions.push(
    compareSelection,
    new HistoryDocuments(store, served, recordingLog),
    ignoreQuestion,
    saveHooks,
    diskCapture,
    new Renames({ store, log: recordingLog, expectedWrites, track: trackPersistence }),
    storageSwitch,
    archiveOff,
    trimNotice,
    ...registerCommands({
      store,
      served,
      selection: hooksSelection,
      ui,
      log: recordingLog,
      compareSelection,
      expectedWrites,
      saveUnrecorded: (path, save) => saveHooks.saveUnrecorded(path, save),
      track,
      persist: trackPersistence,
      locale: () => resolveLocale(readSettings().dateLocale, env.language),
      archiveOff,
      noteOutsideVersion: (path) => diskCapture.noteOutsideVersion(path),
    }),
  );

  // Held versions are written first: the store's timers don't survive the shutdown. A failed write is logged by the
  // store, so the error is not needed here.
  const whenPersisted = async (): Promise<void> => {
    await store.flushHeld().catch(() => undefined);
    await persistence.idle();
  };
  if (!inTest) {
    return { whenPersisted };
  }
  const testHooks: HooksTestHooks = {
    ui,
    logged,
    idle: () => inflight.idle(),
    resetIgnoreQuestion: () => ignoreQuestion.reset(),
    watchIgnoreQuestion: () => {
      void track(ignoreQuestion.noteProjectsWithoutStorage());
    },
    stopIgnoreQuestion: () => ignoreQuestion.stop(),
    selectedForCompare: () => compareSelection.get(),
    clearSelectedForCompare: () => compareSelection.set(undefined),
    overrideSelection: (versions) => {
      selectionOverride = versions;
    },
    watchedOutsideFiles: () => diskCapture.watchedOutsideFiles(),
    storedOutsideFiles: () => diskCapture.storedOutsideFiles(),
    resetTrimNotices: () => trimNotice.reset(),
  };
  return { testHooks, whenPersisted };
}) satisfies ActivateHooks;
