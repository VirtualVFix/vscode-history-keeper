// Tells the user once per project and window that the size limit removed old versions, and once more when a trim can't
// get under the limit. Every later trim is in the log only.
import { commands, type Disposable } from 'vscode';
import type { HistoryStore, Log, StorageTrim } from '../contracts';
import { BYTES_PER_MB } from '../core/storage/historySize';
import { errorText } from './errorText';
import type { HooksUi } from './ui';

const OPEN_SETTINGS = 'Open Settings';

/** The setting the notice's button opens in the Settings editor. */
const LIMIT_SETTING = 'historyKeeper.storage.maxSizeMB';

/** What the notice calls the history of files outside every workspace folder. */
const EXTERNAL_NAME = 'files outside the workspace';

/** The key of a trim's project in the sets of noticed projects. */
function keyOf(trim: StorageTrim): string {
  return trim.project?.root ?? '_external';
}

/** Shows the first trim of each project in this window, and the first stuck one. */
export class TrimNotice implements Disposable {
  private readonly listener: Disposable;
  /** The projects whose first trim was told. */
  private readonly told = new Set<string>();
  /** The projects whose first stuck trim was told. */
  private readonly warned = new Set<string>();

  constructor(
    private readonly deps: {
      readonly store: Pick<HistoryStore, 'onDidTrim'>;
      readonly ui: HooksUi;
      readonly log: Log;
    },
  ) {
    this.listener = deps.store.onDidTrim((trim) => this.onTrim(trim));
  }

  /** Forgets which projects were told, so the next trim of each is the first again. For tests. */
  reset(): void {
    this.told.clear();
    this.warned.clear();
  }

  dispose(): void {
    this.listener.dispose();
  }

  private onTrim(trim: StorageTrim): void {
    const key = keyOf(trim);
    const name = trim.project?.name ?? EXTERNAL_NAME;
    const limit = String(trim.limitBytes / BYTES_PER_MB);
    if (trim.removed > 0 && !this.told.has(key)) {
      this.told.add(key);
      const versions = trim.removed === 1 ? 'version' : 'versions';
      const mb = (trim.bytes / BYTES_PER_MB).toFixed(1);
      // Not awaited: the message stays up until the user answers, and nothing waits for that.
      void this.askToOpenSettings(`Removed ${trim.removed} old ${versions} (${mb} MB) from the history of ${name} to keep it under ${limit} MB.`);
    }
    if (trim.stuck && !this.warned.has(key)) {
      this.warned.add(key);
      this.deps.ui.warn(`The history of ${name} is over ${limit} MB, and only versions the trim keeps are left. Raise ${LIMIT_SETTING} to keep more.`);
    }
  }

  /** Shows `message` with an Open Settings button, and opens the limit in the Settings editor when it is picked. */
  private async askToOpenSettings(message: string): Promise<void> {
    try {
      const answer = await this.deps.ui.ask(message, false, undefined, [OPEN_SETTINGS]);
      if (answer === OPEN_SETTINGS) {
        await commands.executeCommand('workbench.action.openSettings', LIMIT_SETTING);
      }
    } catch (error) {
      this.deps.log.warn(`Couldn't show the notice about the size limit: ${errorText(error)}`);
    }
  }
}
