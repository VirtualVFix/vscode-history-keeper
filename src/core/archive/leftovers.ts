// Removes what crashed or interrupted operations left next to an archive: temp files of rewrites, damaged copies of
// recoveries and locks moved aside while they were judged. Runs under the archive's lock, so none of them is in use.
import type { Log } from '../../contracts';
import { leftoverOf, splitPath } from './names';
import type { ArchiveFiles, ArchiveHost, ArchiveTunables } from './ports';

/** What the cleaner works with. */
export interface LeftoverDeps {
  readonly files: ArchiveFiles;
  readonly host: ArchiveHost;
  readonly tunables: ArchiveTunables;
  readonly log: Log;
}

/** Deletes an archive's old leftovers, at most once per `cleanupEveryMs` per archive. */
export class LeftoverCleaner {
  private readonly lastCleanup = new Map<string, number>();

  constructor(private readonly deps: LeftoverDeps) {}

  /** Call under the archive's lock. Deletes this archive's old temp, damaged and staged-lock files when a look is due. Never throws. */
  async cleanIfDue(archivePath: string): Promise<void> {
    const { host, tunables, log } = this.deps;
    const last = this.lastCleanup.get(archivePath);
    if (last !== undefined && host.now() - last < tunables.cleanupEveryMs) {
      return;
    }
    this.lastCleanup.set(archivePath, host.now());
    try {
      await this.removeLeftovers(archivePath);
    } catch (error) {
      log.debug(`Could not look for leftovers of ${archivePath}: ${String(error)}`);
    }
  }

  private async removeLeftovers(archivePath: string): Promise<void> {
    const { files, host, tunables, log } = this.deps;
    const { folder, name, separator } = splitPath(archivePath);
    const keepMs = { tmp: tunables.tempKeepMs, damaged: tunables.damagedKeepMs, stale: tunables.staleMs };
    for (const sibling of await files.list(folder)) {
      const leftover = leftoverOf(name, sibling);
      if (leftover === undefined) {
        continue;
      }
      const path = folder.endsWith(separator) ? `${folder}${sibling}` : `${folder}${separator}${sibling}`;
      try {
        const stamp = await files.stamp(path);
        if (stamp !== undefined && host.now() - stamp.mtimeMs > keepMs[leftover.kind]) {
          await files.unlink(path);
        }
      } catch (error) {
        log.debug(`Could not remove the leftover ${path}: ${String(error)}`);
      }
    }
  }
}
