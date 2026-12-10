// The parts of the storage port that `workspace.fs` can't do, on local paths through `node:fs`. Storage folders are local
// (see `realPath`). No `vscode` here, so unit tests run these on real files.
import { promises as nodeFs } from 'node:fs';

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
