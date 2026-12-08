// One look at an archive's entries for a whole listing: the file is opened once, its stamp is compared with the one the
// directory was read at, and each entry is read from that handle. The size, CRC-32 and local header checks stay with the
// reader the archive layer uses. Without this, each of a month's thousands of labels would open and stamp the file again.
import type { ArchiveDirectory, ArchiveEntry } from '../archive/archives';
import type { ArchiveFiles, ArchiveHandle, FileStamp } from '../archive/ports';
import { readEntryData, type ReadCaps } from '../archive/reader';

/** What a read session needs: the archive's port, the directory the entries come from, and how an entry is read when the session can't. */
export interface EntryReaderDeps {
  readonly files: ArchiveFiles;
  readonly archivePath: string;
  /** The directory the entries to read belong to, with the stamp of the file it was read from. */
  readonly directory: ArchiveDirectory;
  readonly caps: ReadCaps;
  /** The archive layer's own read of one entry: it looks at the file again, and is used when this session doesn't trust its handle. */
  readonly fallback: (entry: ArchiveEntry) => Promise<Uint8Array>;
}

/** Same file, same bytes as far as a stamp can tell. */
function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/**
 * Reads the entries of one archive directory through one open handle. The handle is opened on the first read and trusted
 * only while its stamp is the directory's: a file that changed since the directory was read (or an open that fails) sends
 * every read through `fallback`, which is the archive layer's own check. An entry that doesn't read from the handle is
 * read by `fallback` too, so a rewrite under the same stamp is still noticed.
 */
export class EntryReader {
  private opened: Promise<ArchiveHandle | undefined> | undefined;

  constructor(private readonly deps: EntryReaderDeps) {}

  /** The bytes of `entry`. */
  async read(entry: ArchiveEntry): Promise<Uint8Array> {
    const handle = await this.handle();
    if (handle !== undefined) {
      try {
        return await readEntryData(handle, this.deps.directory, entry, this.deps.caps);
      } catch {
        // Any failure of the shared handle is decided again by the archive layer, which reads the file as it is now.
      }
    }
    return this.deps.fallback(entry);
  }

  /** Closes the handle, if one was opened. A close that fails changes nothing: the file is done with either way. */
  async close(): Promise<void> {
    const handle = await this.opened;
    await handle?.close().catch(() => undefined);
  }

  private handle(): Promise<ArchiveHandle | undefined> {
    this.opened ??= this.open();
    return this.opened;
  }

  /** The handle, when the file is still the one the directory describes. */
  private async open(): Promise<ArchiveHandle | undefined> {
    let handle: ArchiveHandle | undefined;
    try {
      handle = await this.deps.files.openRead(this.deps.archivePath);
      if (handle !== undefined && sameStamp(await handle.stamp(), this.deps.directory.stamp)) {
        return handle;
      }
    } catch {
      // A refused or failed open is reported by the archive layer's read, which `fallback` runs.
    }
    await handle?.close().catch(() => undefined);
    return undefined;
  }
}
