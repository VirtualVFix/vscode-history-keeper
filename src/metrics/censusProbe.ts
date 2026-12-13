// A wrapper of the census port for the integration tests: it counts every call made on the port, and can hold directory
// listings and stats until released, so a test can stop a count part way and look at what happens after a cancel.
import type { CensusPort, CensusSource } from '../contracts';

/** A hold on the census port's reads, as the integration tests see it. */
export interface CensusHold {
  /** How many listings and stats wait for `release` now. */
  waiting(): number;
  /** Lets every waiting read go on, and every later one pass. Safe to call twice. */
  release(): void;
}

/** The gate of one hold. */
interface Gate {
  waiting: number;
  readonly opened: Promise<void>;
  open(): void;
}

/** Counts the calls of a census port and holds its reads on request. Used in test mode only. */
export class CensusProbe {
  private calls = 0;
  private gate: Gate | undefined;

  /** Every call made on a port this probe wrapped, counted when it is made. */
  callCount(): number {
    return this.calls;
  }

  /** Holds every listing and stat from now until `release`. */
  hold(): CensusHold {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const gate: Gate = { waiting: 0, opened, open };
    this.gate = gate;
    return {
      waiting: () => gate.waiting,
      release: () => {
        if (this.gate === gate) {
          this.gate = undefined;
        }
        gate.open();
      },
    };
  }

  /** `source`, each port it opens wrapped by `wrap`. */
  wrapSource(source: CensusSource): CensusSource {
    return { open: (cancel) => this.wrap(source.open(cancel)) };
  }

  /** `port`, with its calls counted and its reads held while a hold is on. */
  wrap(port: CensusPort): CensusPort {
    return {
      owners: () => {
        this.calls++;
        return port.owners();
      },
      readDirectory: async (folder) => {
        this.calls++;
        await this.passGate();
        return port.readDirectory(folder);
      },
      stat: async (entryPath) => {
        this.calls++;
        await this.passGate();
        return port.stat(entryPath);
      },
      archiveIndexes: (root) => {
        this.calls++;
        return port.archiveIndexes(root);
      },
      folderKey: (root) => {
        this.calls++;
        return port.folderKey(root);
      },
    };
  }

  private async passGate(): Promise<void> {
    const gate = this.gate;
    if (gate === undefined) {
      return;
    }
    gate.waiting++;
    try {
      await gate.opened;
    } finally {
      gate.waiting--;
    }
  }
}
