// Which version file an editor's resource stands for. The History view and the commands share it, so both treat a
// version opened as a plain file the same way as its read-only history document.
import { HISTORY_SCHEME } from '../../constants';

/** The parts of a `Uri` the lookup needs. */
export interface ResourceLike {
  readonly scheme: string;
  readonly fsPath: string;
}

/**
 * The path of the version file `resource` shows: the path of a `historykeeper:` document, or of a `file:` resource
 * inside a storage root (`isHistoryPath`). Undefined for any other resource. Whether the path really is a version (its
 * name may not be a version name) is for `store.versionAt` to say.
 */
export function versionPathOfResource(resource: ResourceLike, isHistoryPath: (path: string) => boolean): string | undefined {
  if (resource.scheme === HISTORY_SCHEME) {
    return resource.fsPath;
  }
  return resource.scheme === 'file' && isHistoryPath(resource.fsPath) ? resource.fsPath : undefined;
}
