// The size and CRC-32 that tell one version's bytes from another's, for the checks that a file or entry is still the one
// that was looked at before.
import type { ContentIdentity } from '../../contracts';
import { crc32 } from '../archive/crc32';

/** The size and CRC-32 of `bytes`. */
export function contentIdentityOf(bytes: Uint8Array): ContentIdentity {
  return { size: bytes.byteLength, crc32: crc32(bytes) };
}

/** Whether `bytes` have the size and CRC-32 of `identity`. */
export function matchesIdentity(bytes: Uint8Array, identity: ContentIdentity): boolean {
  return bytes.byteLength === identity.size && crc32(bytes) === identity.crc32;
}
