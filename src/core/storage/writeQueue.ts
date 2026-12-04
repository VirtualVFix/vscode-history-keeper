// Runs async tasks one at a time, in the order they were added.

/** A queue that starts a task only after the one before it has settled, whether it resolved or rejected. */
export class WriteQueue {
  private tail: Promise<unknown> = Promise.resolve();

  /** Runs `task` after every earlier task. Resolves or rejects as `task` does, and a rejection never stalls the queue. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
