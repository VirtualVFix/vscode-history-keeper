// The read-only `historykeeper:` URI of a version. B's content provider serves it, C maps it back to its source file.
import { Uri } from 'vscode';
import { HISTORY_SCHEME } from '../constants';

/**
 * The URI a version opens with. Its path is the version file's own path, so the extension stays last and
 * syntax highlighting picks the right language.
 */
export function historyUri(versionPath: string): Uri {
  return Uri.file(versionPath).with({ scheme: HISTORY_SCHEME });
}

/** The version file a `historykeeper:` URI points to, or undefined for any other scheme. */
export function versionPathOf(uri: Uri): string | undefined {
  return uri.scheme === HISTORY_SCHEME ? uri.fsPath : undefined;
}
