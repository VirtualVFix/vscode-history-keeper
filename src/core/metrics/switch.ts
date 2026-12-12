// The switch behind `historyKeeper.metrics.enabled`: holds the aggregate while metrics are on and gives the call sites
// their recorder source, which answers undefined while off so measuring costs nothing then.
import type { MetricsRecorder, RecorderSource } from '../../contracts';
import { MetricsAggregate } from './aggregate';

/** The clocks a switch starts its aggregates with. */
export interface SwitchClocks {
  /** Monotonic milliseconds for durations. */
  readonly now: () => number;
  /** Wall-clock time in milliseconds since the epoch, for the "since" of the page. */
  readonly wallClock: () => number;
}

/** Turns measuring on and off. */
export class MetricsSwitch {
  private current: { readonly aggregate: MetricsAggregate; readonly recorder: MetricsRecorder } | undefined;
  private callCount = 0;

  constructor(private readonly clocks: SwitchClocks) {}

  /** What call sites hold: the recorder while on, undefined while off. */
  readonly source: RecorderSource = () => this.current?.recorder;

  /** Turns metrics on or off. Turning on while on keeps the counts; off drops them. */
  setEnabled(on: boolean): void {
    if (!on) {
      this.current = undefined;
    } else if (this.current === undefined) {
      const aggregate = new MetricsAggregate({ now: this.clocks.now, startedAt: this.clocks.wallClock() });
      this.current = { aggregate, recorder: this.counting(aggregate) };
    }
  }

  /** The counts while on, undefined while off. */
  aggregate(): MetricsAggregate | undefined {
    return this.current?.aggregate;
  }

  /** Every call made on a recorder this switch gave, since it was made. The integration tests use it to see that nothing is measured while off. */
  calls(): number {
    return this.callCount;
  }

  /** The aggregate behind a recorder that counts each call it gets. */
  private counting(inner: MetricsRecorder): MetricsRecorder {
    const count = (): void => {
      this.callCount++;
    };
    return {
      now: () => {
        count();
        return inner.now();
      },
      versionWritten: (event) => {
        count();
        inner.versionWritten(event);
      },
      saveSkipped: (reason, held) => {
        count();
        inner.saveSkipped(reason, held);
      },
      saveBlocked: (block) => {
        count();
        inner.saveBlocked(block);
      },
      saveFailed: (held) => {
        count();
        inner.saveFailed(held);
      },
      lockWaited: (ms) => {
        count();
        inner.lockWaited(ms);
      },
      archiveRewritten: (ms) => {
        count();
        inner.archiveRewritten(ms);
      },
      purgeRan: (ms, deleted) => {
        count();
        inner.purgeRan(ms, deleted);
      },
      sweepRan: (ms) => {
        count();
        inner.sweepRan(ms);
      },
      errorLogged: () => {
        count();
        inner.errorLogged();
      },
    };
  }
}
