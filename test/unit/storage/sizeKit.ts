// Shared pieces of the round 2 size tests: limits in bytes, seeded and saved versions of alpha's files, holds on a folder
// listing and on the first removal of a version, and a second store on the same disk. Not a test file.
import * as assert from 'node:assert/strict';
import type { SaveRequest } from '../../../src/contracts';
import type { StoreSettings } from '../../../src/core/storage/historyCore';
import type { TrimOrder, Version } from '../../../src/model';
import { turns } from '../archive/lockTestKit';
import type { FakeFileSystem } from './fakeFileSystem';
import { harness, utf8, type ArchiveHarness, type ArchiveKit, type Harness } from './helpers';
import type { FolderGate } from './intakeFakes';

/** `storage.maxSizeMB` counts megabytes of 1024 x 1024 bytes. */
const MB = 1024 * 1024;

/** How many turns of the event loop a test waits for a step before it fails. */
export const TURNS = 2000;

export const SRC = '/w/alpha/src/main.ts';
export const LIB = '/w/alpha/lib/util.ts';
export const ROOT = '/w/alpha/.history';
export const SRC_DIR = `${ROOT}/src`;
export const LIB_DIR = `${ROOT}/lib`;
export const NOVEMBER = `${ROOT}/history-2026-11.zip`;
export const DECEMBER = `${ROOT}/history-2026-12.zip`;

/** The plain version of main.ts at a timestamp. */
export function mainAt(timestamp: string): string {
  return `${ROOT}/src/main_${timestamp}.ts`;
}

/** The plain version of util.ts at a timestamp. */
export function utilAt(timestamp: string): string {
  return `${ROOT}/lib/util_${timestamp}.ts`;
}

/** A size limit of `limitBytes` bytes in `order`, with nothing else deleting: no age limit, no count limit. */
export function limited(limitBytes: number, order: TrimOrder = 'oldestVersions', extra: Partial<StoreSettings> = {}): Partial<StoreSettings> {
  return { daysLimit: 0, maxVersionsPerFile: 0, storageMaxSizeMB: limitBytes / MB, storageTrimOrder: order, ...extra };
}

/** Writes a plain version of `bytes` bytes, all `fill`, as another program would. */
export function seed(h: Harness, versionPath: string, bytes = 1000, fill = 's'): void {
  h.fs.writeOutside(versionPath, fill.repeat(bytes));
}

/** Asks for a version of `file` with `bytes` bytes of `fill`, made at the harness clock. */
export function save(h: Harness, file: string, bytes = 1000, fill = 'w', extra: Partial<SaveRequest> = {}): ReturnType<Harness['core']['saveVersion']> {
  return h.core.saveVersion(file, { kind: 'save', content: utf8(fill.repeat(bytes)), ...extra });
}

/** `length` bytes that look random, the same for the same seed, so a zip stores them raw. */
export function noise(seedValue: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seedValue >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** The versions of `sourcePath` the store lists whose bytes are `content`. */
export async function versionsHolding(h: Harness, sourcePath: string, content: Uint8Array): Promise<Version[]> {
  const holding: Version[] = [];
  for (const version of await h.core.listVersions(sourcePath)) {
    const bytes = await h.core.readVersion(version);
    if (Buffer.from(bytes).equals(Buffer.from(content))) {
      holding.push(version);
    }
  }
  return holding;
}

/**
 * Holds the first listing of `folder` from now on, and only that one: the folder is listed when the call comes, and the
 * answer waits until the gate opens, as a slow disk that already read the folder would. Later listings go through at once.
 */
export function holdFirstListing(fs: FakeFileSystem, folder: string): FolderGate {
  return holdFirst(fs, folder, 'after');
}

/**
 * Holds the first listing of `folder` from now on, before the folder is read: once the gate opens, the listing reads the
 * folder as it is then. Later listings go through at once.
 */
export function holdFirstLook(fs: FakeFileSystem, folder: string): FolderGate {
  return holdFirst(fs, folder, 'before');
}

function holdFirst(fs: FakeFileSystem, folder: string, read: 'before' | 'after'): FolderGate {
  const original = fs.readDirectory.bind(fs);
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  fs.readDirectory = async (folderPath: string) => {
    if (folderPath !== folder || held > 0) {
      return original(folderPath);
    }
    held += 1;
    if (read === 'before') {
      await opened;
      return original(folderPath);
    }
    const entries = await original(folderPath);
    await opened;
    return entries;
  };
  return { held: () => held, open: () => release() };
}

/** Waits until the gate holds a listing. */
export async function untilHeld(gate: FolderGate, what: string): Promise<void> {
  for (let turn = 0; turn < TURNS && gate.held() === 0; turn++) {
    await turns(1);
  }
  assert.ok(gate.held() > 0, `timed out waiting for ${what}`);
}

/** Whether a removal reached the disk, and how many came while the first was held. */
export interface RemovalHold {
  readonly arrivals: () => number;
}

/**
 * Holds the first removal that `isRemoval` accepts until a second one comes or `TURNS` turns pass, so two stores that both
 * picked their versions get to remove them at the same time. A removal is a delete or a rename away of a file on the
 * shared disk (`op` `deleteFile` or `rename`, `path` the file), or a call of one of `kits`' archive ports (its own op).
 */
export function holdFirstRemoval(fs: FakeFileSystem, kits: readonly ArchiveKit[], isRemoval: (op: string, filePath: string) => boolean): RemovalHold {
  let arrivals = 0;
  let second: () => void = () => undefined;
  const secondCame = new Promise<void>((resolve) => {
    second = resolve;
  });
  const gate = async (op: string, filePath: string): Promise<void> => {
    if (!isRemoval(op, filePath)) {
      return;
    }
    arrivals += 1;
    if (arrivals === 1) {
      await Promise.race([secondCame, turns(TURNS)]);
    } else if (arrivals === 2) {
      second();
    }
  };
  const deleteFile = fs.deleteFile.bind(fs);
  fs.deleteFile = async (filePath: string) => {
    await gate('deleteFile', filePath);
    return deleteFile(filePath);
  };
  const rename = fs.rename.bind(fs);
  fs.rename = async (fromPath: string, toPath: string, overwrite?: boolean) => {
    await gate('rename', fromPath);
    return rename(fromPath, toPath, overwrite);
  };
  for (const kit of kits) {
    const previous = kit.files.before;
    kit.files.before = async (call) => {
      await gate(call.op, call.path);
      await previous?.(call);
    };
  }
  return { arrivals: () => arrivals };
}

/**
 * A second store on the disk of `h`, as another VS Code window open on the same folders: the same settings and projects,
 * its own caches, clock and queue, and an archive port of its own on the same files, as process `PEER_PID`.
 */
export function peerOf(h: ArchiveHarness): ArchiveHarness {
  return harness({ fs: h.fs, settings: h.settings, projects: h.projects, now: h.now, archive: { tunables: h.archive.tunables, peer: h.archive } });
}
