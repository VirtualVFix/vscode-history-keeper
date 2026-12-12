// The metrics page: one webview that shows the storage count and the activity of the window. The page does no work of
// its own: the extension builds the rows and posts them, at most once a second, only while the page is visible.
import { randomBytes } from 'node:crypto';
import { ViewColumn, window, type Disposable, type WebviewPanel } from 'vscode';
import type { CensusPort, Log } from '../contracts';
import type { MetricsAggregate } from '../core/metrics/aggregate';
import { countHistory, type CensusResult } from '../core/metrics/census';
import { buildView, type CensusState, type MetricsView } from '../core/metrics/view';
import { renderPage } from './page';

/** How often a visible page looks for something new to show. */
const POST_INTERVAL_MS = 1000;

/** The kind of the panel, for VS Code's own bookkeeping. */
const PANEL_TYPE = 'historyKeeper.metrics';

/** What the integration tests read of the open page. */
export interface MetricsPanelTestHooks {
  /** Whether the page is open and shown now. */
  readonly visible: boolean;
  /** The view the page was last sent, or undefined before the first. */
  snapshot(): MetricsView | undefined;
  /** Starts a new storage count, as the Refresh button does. */
  refresh(): void;
  /** Settles when the storage count that runs now ends, or is cancelled. */
  whenCounted(): Promise<void>;
}

/** What the panel reads from the rest of the extension. */
export interface MetricsPanelDeps {
  readonly census: CensusPort;
  /** The activity counts while metrics are on, undefined while off. */
  readonly aggregate: () => MetricsAggregate | undefined;
  readonly log: Log;
}

/** The result shown when a count failed: nothing was counted, and the log says why. */
const NOTHING_COUNTED: CensusResult = {
  owners: [],
  total: { files: 0, versions: 0, plainVersions: 0, zippedVersions: 0, bytes: 0 },
  zipsNeedingRepair: 0,
};

/** The kind of a message from the page, or undefined for anything else. */
function messageType(message: unknown): 'ready' | 'refresh' | undefined {
  if (typeof message !== 'object' || message === null) {
    return undefined;
  }
  const type: unknown = Reflect.get(message, 'type');
  return type === 'ready' || type === 'refresh' ? type : undefined;
}

/** The open metrics page. Disposing it closes the webview and cancels the storage count. */
export class MetricsPanel implements Disposable {
  readonly hooks: MetricsPanelTestHooks;

  private readonly panel: WebviewPanel;
  private readonly subscriptions: Disposable[] = [];
  private cancel: { cancelled: boolean } = { cancelled: false };
  private censusState: CensusState = { state: 'counting' };
  private counted: Promise<void> = Promise.resolve();
  private lastView: MetricsView | undefined;
  private lastText = '';
  private timer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  /** Opens the page and starts the first count. `onDispose` runs once, when the page is closed by anyone. */
  constructor(
    private readonly deps: MetricsPanelDeps,
    private readonly onDispose: () => void,
  ) {
    this.panel = window.createWebviewPanel(PANEL_TYPE, 'History Metrics', ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [],
    });
    // `visible` reads the panel while it lives, and is false once it is gone: a disposed webview panel throws on `visible`.
    const isVisible = (): boolean => !this.disposed && this.panel.visible;
    this.hooks = {
      get visible(): boolean {
        return isVisible();
      },
      snapshot: () => this.lastView,
      refresh: () => this.startCount(),
      whenCounted: () => this.counted,
    };
    this.panel.webview.html = renderPage(randomBytes(16).toString('hex'));
    this.subscriptions.push(
      this.panel.webview.onDidReceiveMessage((message: unknown) => this.receive(message)),
      this.panel.onDidChangeViewState(() => this.syncTimer()),
      this.panel.onDidDispose(() => this.dispose()),
    );
    this.startCount();
    this.post(true);
    this.syncTimer();
  }

  /** Brings the open page to the front. */
  reveal(): void {
    if (!this.disposed) {
      this.panel.reveal();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancel.cancelled = true;
    this.stopTimer();
    this.subscriptions.splice(0).forEach((subscription) => subscription.dispose());
    this.panel.dispose();
    this.onDispose();
  }

  private receive(message: unknown): void {
    const type = messageType(message);
    if (type === 'ready') {
      // A page that was hidden loads again from nothing, so it gets the whole view.
      this.post(true);
    } else if (type === 'refresh') {
      this.startCount();
    }
  }

  /** Starts a count of the storage and cancels the one that runs. The page shows it from the next post. */
  private startCount(): void {
    if (this.disposed) {
      return;
    }
    this.cancel.cancelled = true;
    const token = { cancelled: false };
    this.cancel = token;
    this.censusState = { state: 'counting' };
    this.counted = countHistory(this.deps.census, {
      cancel: token,
      onProgress: (running) => {
        if (!token.cancelled) {
          this.censusState = { state: 'counting', running };
        }
      },
    })
      .then((result) => {
        if (result !== undefined && !token.cancelled) {
          this.censusState = { state: 'done', result };
        }
      })
      .catch((error: unknown) => {
        if (!token.cancelled) {
          this.deps.log.warn(`Couldn't count the history storage: ${error instanceof Error ? error.message : String(error)}`);
          this.censusState = { state: 'done', result: NOTHING_COUNTED };
        }
      });
  }

  /** Sends the view to the page: always with `force`, otherwise only when it differs from the one sent last. */
  private post(force: boolean): void {
    const activity = this.deps.aggregate()?.snapshot();
    if (this.disposed || activity === undefined) {
      return;
    }
    const view = buildView({ activity, census: this.censusState });
    const text = JSON.stringify(view);
    if (!force && text === this.lastText) {
      return;
    }
    this.lastText = text;
    this.lastView = view;
    void this.panel.webview.postMessage({ type: 'snapshot', view });
  }

  /** Runs the timer while the page is visible, and stops it while it is hidden: a hidden page is sent nothing. */
  private syncTimer(): void {
    if (this.disposed || !this.panel.visible) {
      this.stopTimer();
    } else if (this.timer === undefined) {
      this.timer = setInterval(() => this.post(false), POST_INTERVAL_MS);
    }
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
