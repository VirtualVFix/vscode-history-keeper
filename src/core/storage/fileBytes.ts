// Comparing files on disk with bytes, or with each other, after a stat measured them. A file can grow between the stat
// and the read, so no read goes further than one byte past the size the comparison needs (HK-37).
import type { ContentIdentity } from '../../contracts';
import { matchesIdentity } from './contentIdentity';
import type { HistoryFileSystem } from './fileSystem';
import { sameBytes } from './rules';

/** The port calls a comparison makes. */
type CompareFs = Pick<HistoryFileSystem, 'stat' | 'readFileUpTo'>;

/** Whether the file at `filePath` holds exactly `bytes`. Sizes first, so a file of another size is not read. */
export async function fileHolds(fs: CompareFs, filePath: string, bytes: Uint8Array): Promise<boolean> {
  const stat = await fs.stat(filePath);
  return stat?.type === 'file' && stat.size === bytes.byteLength && sameBytes(await fs.readFileUpTo(filePath, bytes.byteLength + 1), bytes);
}

/** Whether the file at `filePath` has the size and CRC-32 of `identity`. Sizes first, so a file of another size is not read. */
export async function fileMatchesIdentity(fs: CompareFs, filePath: string, identity: ContentIdentity): Promise<boolean> {
  const stat = await fs.stat(filePath);
  return stat?.type === 'file' && stat.size === identity.size && matchesIdentity(await fs.readFileUpTo(filePath, identity.size + 1), identity);
}

/**
 * Whether the files at `a` and `b` have the same bytes. Sizes first, so files of different sizes are not read. Each is
 * then read while it still has its measured size: two capped reads of files that both grew past the cap could share
 * their first bytes and hide different tails, so a file that changed size since its stat is never the same.
 */
export async function sameFileBytes(fs: CompareFs, a: string, b: string): Promise<boolean> {
  const [statA, statB] = await Promise.all([fs.stat(a), fs.stat(b)]);
  if (statA === undefined || statB === undefined || statA.size !== statB.size) {
    return false;
  }
  const bytesA = await readMeasured(fs, a, statA.size);
  const bytesB = bytesA === undefined ? undefined : await readMeasured(fs, b, statB.size);
  return bytesA !== undefined && bytesB !== undefined && sameBytes(bytesA, bytesB);
}

/**
 * The bytes of the file at `filePath` while it still has the `size` a stat measured, read no further than one byte past
 * it. Undefined when it grew or shrank since.
 */
export async function readMeasured(fs: CompareFs, filePath: string, size: number): Promise<Uint8Array | undefined> {
  const bytes = await fs.readFileUpTo(filePath, size + 1);
  return bytes.byteLength === size ? bytes : undefined;
}
