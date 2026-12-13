// The metrics page: one webview that shows the storage count and the activity of the window. The page does no work of
// its own: the extension builds the rows and posts them, at most once a second, only while the page is visible.
import { randomBytes } from 'node:crypto';
import { ViewColumn, window, type Disposable, type WebviewPanel } from 'vscode';
import type { CensusSource, Log } from '../contracts';
import type { MetricsAggregate } from '../core/metrics/aggregate';
import { countHistory } from '../core/metrics/census';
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
  /** How many messages were posted to the page so far, of any type. */
  posts(): number;
  /** Settles when the storage count that runs now ends, or is cancelled. */
  whenCounted(): Promise<void>;
}

/** What the panel reads from the rest of the extension. */
export interface MetricsPanelDeps {
  /** Opens the port of each storage count. */
  readonly census: CensusSource;
  /** The activity counts while metrics are on, undefined while off. */
  readonly aggregate: () => MetricsAggregate | undefined;
  readonly log: Log;
}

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
  /** When the last message went to the page (epoch ms), and how many did so far. */
  private lastPostAt = Number.NEGATIVE_INFINITY;
  private postCount = 0;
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
      refresh: () => this.refresh(),
      posts: () => this.postCount,
      whenCounted: () => this.counted,
    };
    this.panel.webview.html = renderPage(randomBytes(16).toString('hex'));
    this.subscriptions.push(
      this.panel.webview.onDidReceiveMessage((message: unknown) => this.receive(message)),
      this.panel.onDidChangeViewState(() => this.syncTimer()),
      this.panel.onDidDispose(() => this.dispose()),
    );
    this.refresh();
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
      this.refresh();
    }
  }

  /** Starts a new count and tells the page at once that it runs: the answer to a Refresh never waits for a timer tick. */
  private refresh(): void {
    this.startCount();
    this.post(true);
  }

  /** Starts a count of the storage and cancels the one that runs. */
  private startCount(): void {
    if (this.disposed) {
      return;
    }
    this.cancel.cancelled = true;
    const token = { cancelled: false };
    this.cancel = token;
    this.censusState = { state: 'counting' };
    this.counted = countHistory(this.deps.census.open(token), {
      cancel: token,
      onProgress: (running) => {
        if (!token.cancelled) {
          this.censusState = { state: 'counting', running };
        }
      },
    })
      .then((result) => {
        if (result !== undefined && !token.cancelled) {
          this.censusState = { state: 'done', result, countedAt: Date.now() };
          this.postFinished();
        }
      })
      .catch((error: unknown) => {
        if (!token.cancelled) {
          this.deps.log.warn(`Couldn't count the history storage: ${error instanceof Error ? error.message : String(error)}`);
          this.censusState = { state: 'failed' };
          this.postFinished();
        }
      });
  }

  /**
   * Tells a visible page that the count ended, at once when the last post is a second old, else at the next timer tick
   * (the end changes the view, so that tick posts it). A count that is quicker than a tick is never lost, and the timer
   * skips a tick that comes right after another post, so the page stays near one post a second.
   */
  private postFinished(): void {
    if (this.panel.visible && Date.now() - this.lastPostAt >= POST_INTERVAL_MS) {
      this.post(false);
    }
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
    this.lastPostAt = Date.now();
    this.postCount++;
    void this.panel.webview.postMessage({ type: 'snapshot', view });
  }

  /** Runs the timer while the page is visible, and stops it while it is hidden: a hidden page is sent nothing. */
  private syncTimer(): void {
    if (this.disposed || !this.panel.visible) {
      this.stopTimer();
    } else if (this.timer === undefined) {
      this.timer = setInterval(() => this.tick(), POST_INTERVAL_MS);
    }
  }

  /**
   * The timer's post. A forced post (Refresh, a reveal) or a finished count less than half an interval ago takes this
   * tick's place, so the two don't reach the page a few milliseconds apart. Half, because a timer may fire a little early.
   */
  private tick(): void {
    if (Date.now() - this.lastPostAt >= POST_INTERVAL_MS / 2) {
      this.post(false);
    }
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
