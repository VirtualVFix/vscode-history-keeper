// How the volume of a storage root compares names, found once per root: archive entry folders must match the way the disk
// matches the folders of plain versions.
import type { PlatformPath } from 'node:path';
import type { HistoryFileSystem } from './fileSystem';

/** How names compare on the volume of a storage root, as the disk itself compares them. */
export interface VolumeRules {
  /** `Src/a.ts` and `src/a.ts` are one path (macOS and Windows defaults). */
  readonly foldsCase: boolean;
  /** Names that differ only in Unicode normalization (NFC against NFD) are one path (macOS). */
  readonly foldsUnicode: boolean;
}

/** What the volume rules are found from. */
export interface VolumeDeps {
  /** The file port: the case probe stats a path next to the root. */
  readonly fs: HistoryFileSystem;
  readonly path: PlatformPath;
  /** Answers instead of the probe, when the host knows better. */
  volumeOf?(storageRoot: string): Promise<VolumeRules>;
  /** `process.platform` by default. */
  readonly platform?: string;
}

/** `text` with the case of each letter swapped, so a name that has a letter reads as another name on a disk that keeps case. */
function flipCase(text: string): string {
  return [...text].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join('');
}

/** A folder name as the volume compares it: normalized and lower-cased as far as the volume folds. */
export function foldFolder(folder: string, rules: VolumeRules): string {
  const normalized = rules.foldsUnicode ? folder.normalize('NFC') : folder;
  return rules.foldsCase ? normalized.toLowerCase() : normalized;
}

/** The rules of each root, found once per root and kept. */
export class VolumeCache {
  private readonly pending = new Map<string, Promise<VolumeRules>>();
  private readonly found = new Map<string, VolumeRules>();

  constructor(private readonly deps: VolumeDeps) {}

  /** The rules of the volume `storageRoot` is on. */
  rulesOf(storageRoot: string): Promise<VolumeRules> {
    let rules = this.pending.get(storageRoot);
    if (rules === undefined) {
      rules = this.find(storageRoot).then((answer) => {
        this.found.set(storageRoot, answer);
        return answer;
      });
      this.pending.set(storageRoot, rules);
    }
    return rules;
  }

  /** The rules of `storageRoot` when they were asked for before, else undefined. */
  known(storageRoot: string): VolumeRules | undefined {
    return this.found.get(storageRoot);
  }

  private async find(storageRoot: string): Promise<VolumeRules> {
    if (this.deps.volumeOf !== undefined) {
      return this.deps.volumeOf(storageRoot);
    }
    return { foldsCase: await this.probeCase(storageRoot), foldsUnicode: (this.deps.platform ?? process.platform) === 'darwin' };
  }

  /**
   * Whether the same folder answers to its name in the other case. Looks at the root, or at the nearest folder above it
   * that exists, since a root is made by its first save. A name that has no letter in it tells nothing: the folder above
   * is tried. A probe that fails counts as a volume that keeps case.
   */
  private async probeCase(storageRoot: string): Promise<boolean> {
    const { fs, path } = this.deps;
    try {
      for (let current = storageRoot; path.dirname(current) !== current; current = path.dirname(current)) {
        const name = path.basename(current);
        const flipped = flipCase(name);
        const stat = flipped === name ? undefined : await fs.stat(current);
        if (stat === undefined) {
          continue;
        }
        const other = await fs.stat(path.join(path.dirname(current), flipped));
        return other !== undefined && other.type === stat.type && other.mtime === stat.mtime;
      }
    } catch {
      return false;
    }
    return false;
  }
}
