// Whether the content provider may serve an archived entry for a plain path the sweep or migration moved. No `vscode` import.
import { crc32 } from '../core/archive/crc32';

/** Size and CRC-32 of bytes. */
export interface BytesSignature {
  readonly size: number;
  readonly crc32: number;
}

/** The size and CRC-32 of `bytes`. */
export function signatureOf(bytes: Uint8Array): BytesSignature {
  return { size: bytes.byteLength, crc32: crc32(bytes) };
}

/**
 * Whether the archived entry may be served for a document: nothing was served for it yet (an editor restored after a
 * reload), or the entry has the size and CRC-32 of the bytes served before. Another version is never shown in its place.
 */
export function mayServeMoved(served: BytesSignature | undefined, entry: BytesSignature): boolean {
  return served === undefined || (served.size === entry.size && served.crc32 === entry.crc32);
}
