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
      const session: { readonly aggregate: MetricsAggregate; readonly recorder: MetricsRecorder } = {
        aggregate,
        // A recorder is live only while its own session is the current one: work paused across an off (and an on again)
        // must neither count nor read the clock, and must leave the new session at zero.
        recorder: this.counting(aggregate, () => this.current?.aggregate === aggregate),
      };
      this.current = session;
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

  /** The aggregate behind a recorder that counts each call it gets while `live` says its session is the current one, and does nothing after. */
  private counting(inner: MetricsRecorder, live: () => boolean): MetricsRecorder {
    /** Counts the call and says whether to pass it on. */
    const accept = (): boolean => {
      if (!live()) {
        return false;
      }
      this.callCount++;
      return true;
    };
    return {
      // 0 without a clock read: the caller only subtracts two answers, and a stale session reports nothing anyway.
      now: () => (accept() ? inner.now() : 0),
      versionWritten: (event) => {
        if (accept()) {
          inner.versionWritten(event);
        }
      },
      saveSkipped: (reason, held) => {
        if (accept()) {
          inner.saveSkipped(reason, held);
        }
      },
      saveBlocked: (block) => {
        if (accept()) {
          inner.saveBlocked(block);
        }
      },
      saveFailed: (held) => {
        if (accept()) {
          inner.saveFailed(held);
        }
      },
      lockWaited: (ms) => {
        if (accept()) {
          inner.lockWaited(ms);
        }
      },
      archiveRewritten: (ms) => {
        if (accept()) {
          inner.archiveRewritten(ms);
        }
      },
      purgeRan: (ms, deleted) => {
        if (accept()) {
          inner.purgeRan(ms, deleted);
        }
      },
      sweepRan: (ms) => {
        if (accept()) {
          inner.sweepRan(ms);
        }
      },
      errorLogged: () => {
        if (accept()) {
          inner.errorLogged();
        }
      },
    };
  }
}
