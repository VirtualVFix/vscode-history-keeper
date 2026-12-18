// Helpers for lists that can be longer than a function call takes as arguments. Pure.

/**
 * Adds every item of `items` to the end of `target`, one by one. `target.push(...items)` passes each item as an argument,
 * and a list of more than about a hundred thousand of them overflows the stack (a RangeError), which a project's versions can reach.
 */
export function pushAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) {
    target.push(item);
  }
}

/** The largest of `values` and `floor`: `Math.max(floor, ...values)` without the arguments. */
export function maxOf(floor: number, values: Iterable<number>): number {
  let largest = floor;
  for (const value of values) {
    largest = Math.max(largest, value);
  }
  return largest;
}
