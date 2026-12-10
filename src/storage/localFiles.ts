// The parts of the storage port that `workspace.fs` can't do, on local paths through `node:fs`. Storage folders are local
// (see `realPath`). No `vscode` here, so unit tests run these on real files.
import { constants, promises as nodeFs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

/** Creates a file only where nothing is, a link at the name included. Windows has no O_NOFOLLOW, and O_EXCL never follows a link there either. */
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

/** The first bytes of the file at `path`, never more than `limit`: reads until it has that many or the file ends. */
export async function readUpTo(path: string, limit: number): Promise<Uint8Array> {
  const handle = await nodeFs.open(path, 'r');
  try {
    const buffer = new Uint8Array(Math.max(0, Math.floor(limit)));
    let filled = 0;
    while (filled < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.byteLength - filled, null);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    return filled === buffer.byteLength ? buffer : buffer.slice(0, filled);
  } finally {
    await handle.close();
  }
}

/** Which file a name or a handle leads to: its device and inode, as `stat` with `bigint` gives them. */
interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** The `node:fs` calls of `createNewFile`, one per step, so a test can fail a step or act between two. */
export interface CreateSteps {
  open(path: string, flags: number, mode: number): Promise<FileHandle>;
  /** The identity of the file the handle has open (`fstat`). */
  identify(handle: FileHandle): Promise<FileIdentity>;
  write(handle: FileHandle, data: Uint8Array): Promise<void>;
  sync(handle: FileHandle): Promise<void>;
  close(handle: FileHandle): Promise<void>;
  /** The identity of what is at the name now, links not followed (`lstat`). */
  identityAt(path: string): Promise<FileIdentity>;
  unlink(path: string): Promise<void>;
}

/** The steps on the disk. */
export const NODE_CREATE_STEPS: CreateSteps = {
  open: (path, flags, mode) => nodeFs.open(path, flags, mode),
  identify: async (handle) => handle.stat({ bigint: true }),
  write: (handle, data) => handle.writeFile(data),
  sync: (handle) => handle.sync(),
  close: (handle) => handle.close(),
  identityAt: async (path) => nodeFs.lstat(path, { bigint: true }),
  unlink: (path) => nodeFs.unlink(path),
};

/**
 * Creates a new file at `path` with `data` and flushes it, exclusively (O_CREAT, O_EXCL, O_NOFOLLOW): anything at `path`
 * makes the open reject with EEXIST. When the write or the flush fails, the file is removed only while the name still
 * leads to the file this call created, as its own handle saw it right after the open, and the look and the unlink both
 * happen while that handle is open: the file's inode can't be freed and given to another file meanwhile. The handle is
 * closed last, then the step's error is rethrown. An open that fails made nothing, so nothing is removed. A file whose
 * identity couldn't be taken, or that the name no longer leads to, stays. A close that fails after a good write and
 * flush leaves a complete file whose ownership can't be proved any more: it stays, and the close's error is rethrown.
 * Between the look at the name and the unlink, another writer could still swap the file: no `unlinkat` by handle exists
 * to close that.
 */
export async function createNewFile(path: string, data: Uint8Array, steps: CreateSteps = NODE_CREATE_STEPS): Promise<void> {
  const handle = await steps.open(path, CREATE_NEW, 0o644);
  let failure: { readonly error: unknown } | undefined;
  try {
    const created = await steps.identify(handle).catch(() => undefined);
    try {
      await steps.write(handle, data);
      await steps.sync(handle);
    } catch (error) {
      failure = { error };
      if (created !== undefined) {
        await removeIfStill(path, created, steps);
      }
    }
  } finally {
    try {
      await steps.close(handle);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure !== undefined) {
    throw failure.error;
  }
}

/** Unlinks `path` while it leads to the file `created`. Never rejects: the caller's error is the one to report. */
async function removeIfStill(path: string, created: FileIdentity, steps: CreateSteps): Promise<void> {
  try {
    const now = await steps.identityAt(path);
    if (now.dev === created.dev && now.ino === created.ino) {
      await steps.unlink(path);
    }
  } catch {
    // Nothing there, or nothing that can be looked at: nothing of ours to remove.
  }
}
