// Registers every command section B owns (`HOOK_COMMANDS`): compare, open, restore and manage versions and files.
import { commands, type Disposable } from 'vscode';
import { HOOK_COMMANDS } from '../constants';
import type { HistoryStore, Log, VersionSelection } from '../contracts';
import type { ExpectedWrites } from '../core/rules/expectedWrites';
import type { ServedVersions } from '../documents/servedVersions';
import type { Version } from '../model';
import type { HooksUi } from '../hooks/ui';
import { compareCommands } from './compare';
import { manageCommands } from './manage';
import { restoreCommands } from './restore';
import type { CommandSpec } from './spec';
import { unpackCommands, type ArchiveOffNotice } from './unpack';

/** The version picked with Select for Compare, shared by the commands and the test hooks. */
export interface CompareSelection {
  get(): Version | undefined;
  /** Sets or clears the pick and the `historyKeeper.hasSelectedForCompare` context key. */
  set(version: Version | undefined): void;
}

/** What the commands need from the rest of section B. */
export interface CommandDeps {
  readonly store: HistoryStore;
  /** What the history documents were served, so a command on a swept document finds its archived version. */
  readonly served: ServedVersions;
  /** The History view's selection, for Compare Selected from the palette. */
  readonly selection: VersionSelection;
  readonly ui: HooksUi;
  readonly log: Log;
  readonly compareSelection: CompareSelection;
  /** Restore and Restore Deleted File mark the paths they write, so the disk watcher doesn't capture them. */
  readonly expectedWrites: ExpectedWrites;
  /**
   * Runs `save` (a `document.save()` of a restored file) while the save hooks ignore `path`, so the restore's own save
   * keeps no version and can't replace the safety version written in the same second.
   */
  saveUnrecorded(path: string, save: () => Thenable<boolean>): Promise<boolean>;
  /** Wraps work so the test hooks' `idle()` waits for it. */
  track<T>(work: Promise<T>): Promise<T>;
  /** Wraps a version write the user already confirmed, so shutdown waits for it; never wrap a question. */
  persist<T>(work: Promise<T>): Promise<T>;
  /** The locale for dates: `dateLocale`, else VS Code's language, checked. Read fresh on each call. */
  locale(): string | undefined;
  /** Unpack Archives turns archives off itself, and tells the `off` question so it doesn't ask about that change. */
  readonly archiveOff: ArchiveOffNotice;
  /** A version of `path` was kept: an outside file joins the recent list of watched outside files, as after a save. */
  noteOutsideVersion(path: string): void;
}

/** Runs `spec` so it never throws: a failure is logged and shown as "Couldn't <action>: <reason>". */
async function runGuarded(deps: CommandDeps, spec: CommandSpec, args: unknown[]): Promise<void> {
  try {
    await spec.run(...args);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.log.error(`Couldn't ${spec.action}: ${error instanceof Error && error.stack ? error.stack : reason}`);
    deps.ui.error(`Couldn't ${spec.action}: ${reason}`);
  }
}

/** Registers the commands of `HOOK_COMMANDS`. */
export function registerCommands(deps: CommandDeps): Disposable[] {
  const table: Readonly<Record<string, CommandSpec>> = {
    ...compareCommands(deps),
    ...restoreCommands(deps),
    ...manageCommands(deps),
    ...unpackCommands(deps),
  };
  const registrations = HOOK_COMMANDS.map((id) => {
    const spec = table[id];
    if (spec === undefined) {
      throw new Error(`No code for command ${id}`);
    }
    // The tracked work includes the error message, so `idle()` waits for it too.
    return commands.registerCommand(id, (...args: unknown[]) => deps.track(runGuarded(deps, spec, args)));
  });
  return registrations;
}
