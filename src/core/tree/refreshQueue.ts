// Runs the History view's refreshes one at a time and folds the ones that pile up while another runs.

/** The shape of VS Code's `Disposable`, without importing `vscode` into pure code. */
interface Disposable {
  dispose(): void;
}

/** Requests waiting for the running refresh, folded into one, and the pushes that wait for them. */
interface Waiting<T> {
  request: T;
  readonly resolvers: (() => void)[];
}

/**
 * A serial queue of refresh tasks. A task that arrives while another runs waits for it. Tasks that pile up behind a
 * running one are merged with `merge` into one task, so a burst of store changes (the store fires twice for its own
 * writes) reads the disk once after the running refresh, never in parallel with it.
 */
export class RefreshQueue<T> implements Disposable {
  private running = false;
  private waiting: Waiting<T> | undefined;
  private disposed = false;
  private settleWaiters: (() => void)[] = [];

  /**
   * @param run Does one refresh for `request`. A throw goes to `onError`; the queue goes on.
   * @param merge Folds two waiting requests into one, for example the union of their changed paths.
   * @param onError Gets what `run` threw.
   */
  constructor(
    private readonly run: (request: T) => Promise<void>,
    private readonly merge: (a: T, b: T) => T,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** Queues `request`. Resolves when a run that covers it has finished. After `dispose`, resolves at once and runs nothing. */
  push(request: T): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      if (this.waiting !== undefined) {
        this.waiting.request = this.merge(this.waiting.request, request);
        this.waiting.resolvers.push(resolve);
      } else if (this.running) {
        this.waiting = { request, resolvers: [resolve] };
      } else {
        this.running = true;
        void this.drain({ request, resolvers: [resolve] });
      }
    });
  }

  /** Resolves when nothing is running or waiting, including requests pushed while it waits. */
  settled(): Promise<void> {
    if (this.disposed || (!this.running && this.waiting === undefined)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.settleWaiters.push(resolve);
    });
  }

  /** Drops waiting requests (their promises resolve) and runs nothing more. */
  dispose(): void {
    this.disposed = true;
    const dropped = this.waiting;
    this.waiting = undefined;
    dropped?.resolvers.forEach((resolve) => resolve());
    this.flushSettleWaiters();
  }

  /** Runs `first`, then whatever piled up behind it, until nothing is left. */
  private async drain(first: Waiting<T>): Promise<void> {
    let entry: Waiting<T> | undefined = first;
    while (entry !== undefined) {
      try {
        await this.run(entry.request);
      } catch (error) {
        this.onError(error);
      }
      entry.resolvers.forEach((resolve) => resolve());
      entry = this.waiting;
      this.waiting = undefined;
    }
    this.running = false;
    this.flushSettleWaiters();
  }

  private flushSettleWaiters(): void {
    const waiters = this.settleWaiters;
    this.settleWaiters = [];
    waiters.forEach((resolve) => resolve());
  }
}
