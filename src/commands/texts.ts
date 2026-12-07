// The messages several commands share. Plain, short, sentence case. `file` is a base name.
import type { SkipReason } from '../contracts';

/** Nothing to work on: no argument and no file in the active editor. */
export const NO_ACTIVE_FILE = 'Open a file to see its versions.';

/** The file has no versions to list or compare. */
export function noVersionsText(file: string): string {
  return `${file} has no versions yet.`;
}

/** The source file is gone, so there is nothing to compare with or show. */
export function sourceGoneText(file: string): string {
  return `${file} no longer exists. Use Restore Deleted File to bring it back.`;
}

/** An open notebook has edits that are not on disk, and its bytes can't be taken from the editor. `next` is what to do after saving. */
export function unsavedNotebookText(file: string, next: 'restore' | 'save a checkpoint'): string {
  return `${file} has unsaved changes. Save it, then ${next}.`;
}

/** Why `saveVersion` kept nothing, for the commands that asked for a version on purpose. */
export function notSavedText(reason: SkipReason, file: string): string {
  switch (reason) {
    case 'tooLarge':
      return `${file} is bigger than the size limit, so no version was kept.`;
    case 'insideStorage':
      return `${file} is inside a history folder, so no version was kept.`;
    case 'missing':
      return `${file} no longer exists, so no version was kept.`;
    case 'unchanged':
      return `${file} has not changed since its last version.`;
    case 'moved':
      return `The history folder of ${file} changed, so no version was kept.`;
    case 'eligibilityChanged':
      return `Whether ${file} gets history changed, so no version was kept.`;
    case 'deferred':
      return `A version of ${file} will be kept at the end of the time window.`;
  }
}
