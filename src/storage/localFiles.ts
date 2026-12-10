// The parts of the storage port that `workspace.fs` can't do, on local paths through `node:fs`. Storage folders are local
// (see `realPath`). No `vscode` here, so unit tests run these on real files.
import { constants, promises as nodeFs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

/** Creates a file only where nothing is, a link at the name included. Windows has no O_NOFOLLOW, and O_EXCL never follows a link there either. */
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

/** The `node:fs` calls of `readUpTo`, one per step, so a test can record what each read asks for. */
export interface ReadSteps<Handle> {
  open(path: string): Promise<Handle>;
  /** Reads at most `length` bytes into `buffer` at `offset`, from where the last read stopped. 0 at the file's end. */
  read(handle: Handle, buffer: Uint8Array, offset: number, length: number): Promise<number>;
  close(handle: Handle): Promise<void>;
}

/** The steps on the disk. */
export const NODE_READ_STEPS: ReadSteps<FileHandle> = {
  open: (path) => nodeFs.open(path, 'r'),
  read: async (handle, buffer, offset, length) => (await handle.read(buffer, offset, length, null)).bytesRead,
  close: (handle) => handle.close(),
};

/** The first bytes of the file at `path`, never more than `limit`: reads until it has that many or the file ends. */
export function readUpTo(path: string, limit: number): Promise<Uint8Array> {
  return readUpToWith(path, limit, NODE_READ_STEPS);
}

/**
 * `readUpTo` through the given steps. Reads in chunks of at most `READ_CHUNK_BYTES` and takes the next chunk only once
 * the last one is full, so a small file costs one chunk, not `limit`: the limit can be a size setting of gigabytes.
 */
export async function readUpToWith<Handle>(path: string, limit: number, steps: ReadSteps<Handle>): Promise<Uint8Array> {
  const handle = await steps.open(path);
  try {
    const wanted = Math.max(0, Math.floor(limit));
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < wanted) {
      const size = Math.min(READ_CHUNK_BYTES, wanted - total);
      const chunk = await fill(handle, new Uint8Array(size), steps);
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      if (chunk.byteLength < size) {
        break;
      }
    }
    return joined(chunks, total);
  } finally {
    await steps.close(handle);
  }
}

/** The most `readUpTo` asks for in one chunk. */
const READ_CHUNK_BYTES = 64 * 1024;

/** `buffer` filled from where the last read stopped, or the part of it the file had left. */
async function fill<Handle>(handle: Handle, buffer: Uint8Array, steps: ReadSteps<Handle>): Promise<Uint8Array> {
  let filled = 0;
  while (filled < buffer.byteLength) {
    const bytesRead = await steps.read(handle, buffer, filled, buffer.byteLength - filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return filled === buffer.byteLength ? buffer : buffer.subarray(0, filled);
}

/** The chunks as one array of `total` bytes. One full chunk is given as it is; anything else is copied to its size. */
function joined(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const only = chunks.length === 1 ? chunks[0] : undefined;
  if (only !== undefined && only.byteLength === only.buffer.byteLength) {
    return only;
  }
  const result = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    result.set(chunk, at);
    at += chunk.byteLength;
  }
  return result;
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
