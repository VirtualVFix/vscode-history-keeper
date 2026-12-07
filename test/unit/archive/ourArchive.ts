// An archive laid out as our writer does it, from the codec's own encodeEntry and encodeDirectory: entries from
// offset 0, the directory right after them, the end record last. Not a test file.
import { encodeDirectory, encodeEntry } from '../../../src/core/archive/format';
import type { CentralRecord, NewEntry } from '../../../src/core/archive/format';
import { concat } from './zipBytes';

/** An archive in our write subset, with the pieces a test checks against. */
export interface OurArchive {
  readonly bytes: Uint8Array;
  /** The records encodeEntry returned, in order. */
  readonly records: readonly CentralRecord[];
  /** Each entry's encoded bytes: local header, name, extra and data. */
  readonly entryBytes: readonly Uint8Array[];
  readonly directoryOffset: number;
}

/** Encodes the items one after another from offset 0, then the directory of all of them. */
export function ourArchive(items: readonly NewEntry[]): OurArchive {
  const records: CentralRecord[] = [];
  const entryBytes: Uint8Array[] = [];
  let offset = 0;
  for (const item of items) {
    const encoded = encodeEntry(item, offset);
    records.push(encoded.record);
    entryBytes.push(encoded.bytes);
    offset += encoded.bytes.length;
  }
  return { bytes: concat(...entryBytes, encodeDirectory(records, offset)), records, entryBytes, directoryOffset: offset };
}
