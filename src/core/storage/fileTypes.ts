// How storage reads the `FileType` bits of a VS Code file system, kept apart from `vscode` so it can be tested.
import type { EntryType, ListedEntryType } from './fileSystem';

/** The `FileType` bit values, passed in so this module doesn't import `vscode`. */
export interface FileTypeBits {
  readonly File: number;
  readonly Directory: number;
  readonly SymbolicLink: number;
}

/**
 * The type a stat reports: a symbolic link counts as what it points to. Undefined when the bits name neither a file
 * nor a folder, which is a link whose target is missing: a stat on disk finds nothing there either.
 */
export function statEntryType(type: number, bits: FileTypeBits): EntryType | undefined {
  if ((type & bits.Directory) !== 0) {
    return 'directory';
  }
  return (type & bits.File) !== 0 ? 'file' : undefined;
}

/**
 * The type a folder listing reports. A link to a folder, and a link whose target is missing, are `symlink`: a walk
 * leaves them alone and a move renames the link itself. A link to a file is a `fileLink`: never a version, never read
 * through, and moved as itself.
 */
export function listedEntryType(type: number, bits: FileTypeBits): ListedEntryType {
  const target = statEntryType(type, bits);
  if ((type & bits.SymbolicLink) !== 0) {
    return target === 'file' ? 'fileLink' : 'symlink';
  }
  return target ?? 'file';
}
