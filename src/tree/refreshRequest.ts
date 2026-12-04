// What one History view refresh has to do, and how requests that pile up in the queue fold into one.

/** What a refresh has to do. Requests that pile up are merged. */
export interface RefreshRequest {
  /** Read everything again: the active file, or every project's files. */
  readonly full: boolean;
  /** The active editor changed: find the file Current File shows. */
  readonly editor: boolean;
  /** Source files to read again. */
  readonly paths: ReadonlySet<string>;
  /** Draw the rows again even when nothing was read: Show More, the clock, a setting. */
  readonly rebuild: boolean;
}

const NO_PATHS: ReadonlySet<string> = new Set();

/** A request with the given fields set and every other one off. */
export function refreshRequest(fields: { full?: boolean; editor?: boolean; paths?: readonly string[]; rebuild?: boolean }): RefreshRequest {
  return {
    full: fields.full ?? false,
    editor: fields.editor ?? false,
    paths: fields.paths === undefined ? NO_PATHS : new Set(fields.paths),
    rebuild: fields.rebuild ?? false,
  };
}

/** One request that does everything `a` and `b` do. */
export function mergeRequests(a: RefreshRequest, b: RefreshRequest): RefreshRequest {
  return {
    full: a.full || b.full,
    editor: a.editor || b.editor,
    paths: new Set([...a.paths, ...b.paths]),
    rebuild: a.rebuild || b.rebuild,
  };
}
