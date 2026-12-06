// Waits for persistence work at shutdown, within the time the host gives `deactivate`.

/** How long `deactivate` waits for queued snapshots: below the about 5 seconds VS Code gives it. */
export const SHUTDOWN_BUDGET_MS = 4000;

/**
 * Waits for `work` to settle or for `budgetMs` to pass, whichever is first. A rejected `work` counts as settled and
 * never throws. The timer is cleared, so nothing is left running.
 */
export async function settleWithin(work: () => Promise<void>, budgetMs: number): Promise<'settled' | 'timedOut'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timedOut'>((resolve) => {
    timer = setTimeout(() => resolve('timedOut'), budgetMs);
  });
  // Starting the work inside an async function turns a synchronous throw into a rejection too.
  const settled = (async (): Promise<'settled'> => {
    try {
      await work();
    } catch {
      // A failed write is the writer's to report: shutdown only waits.
    }
    return 'settled';
  })();
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
