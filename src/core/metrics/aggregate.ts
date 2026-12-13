// The recorder while metrics are on: counts what the store and the hooks report and keeps the durations, in memory
// that does not grow with the length of the session.
import type { HistoryEligibility, MetricsRecorder, MetricsSkipReason } from '../../contracts';
import { VERSION_KINDS, type VersionKind } from '../../model';
import { Durations, type DurationSummary } from './durations';

/** Why a save kept nothing: the store's reasons, the two only metrics tell apart, and the settings that stopped it. */
export type SkipKey = MetricsSkipReason | Exclude<HistoryEligibility, 'allowed'>;

/** The numbers of a session so far. A copy: later reports leave it alone. */
export interface ActivitySnapshot {
  /** Wall-clock time, in milliseconds since the epoch, when counting began. */
  readonly since: number;
  readonly written: number;
  readonly writtenByKind: Readonly<Record<VersionKind, number>>;
  /** Versions written at the end of their window. */
  readonly held: number;
  /** Versions written right away. */
  readonly immediate: number;
  /** Versions written into a zip. */
  readonly archived: number;
  readonly skipped: Readonly<Partial<Record<SkipKey, number>>>;
  readonly failed: number;
  readonly errors: number;
  readonly bytes: number;
  /** Bytes written over the summed write time, or undefined while that time is 0. */
  readonly bytesPerSecond: number | undefined;
  readonly purgedVersions: number;
  readonly write: DurationSummary;
  readonly lockWait: DurationSummary;
  readonly rewrite: DurationSummary;
  readonly purge: DurationSummary;
  readonly sweep: DurationSummary;
}

/** What an aggregate needs from outside: a monotonic clock, and the wall-clock time it starts at. */
export interface AggregateOptions {
  readonly now: () => number;
  readonly startedAt: number;
}

/** Counts a session's reports. */
export class MetricsAggregate implements MetricsRecorder {
  private written = 0;
  private readonly writtenByKind = Object.fromEntries(VERSION_KINDS.map((kind) => [kind, 0])) as Record<VersionKind, number>;
  private held = 0;
  private immediate = 0;
  private archived = 0;
  private readonly skipped: Partial<Record<SkipKey, number>> = {};
  private failed = 0;
  private errors = 0;
  private bytes = 0;
  private purgedVersions = 0;
  private readonly write = new Durations();
  private readonly lockWait = new Durations();
  private readonly rewrite = new Durations();
  private readonly purge = new Durations();
  private readonly sweep = new Durations();

  constructor(private readonly options: AggregateOptions) {}

  now(): number {
    return this.options.now();
  }

  versionWritten(event: { kind: VersionKind; held: boolean; archived: boolean; ms: number; bytes: number; purged: number }): void {
    this.written++;
    this.writtenByKind[event.kind]++;
    if (event.held) {
      this.held++;
    } else {
      this.immediate++;
    }
    if (event.archived) {
      this.archived++;
    }
    this.bytes += event.bytes;
    this.purgedVersions += event.purged;
    this.write.add(event.ms);
  }

  saveSkipped(reason: MetricsSkipReason, _held: boolean): void {
    // A held request's skip counts under its reason like any other: the page doesn't tell them apart.
    this.skip(reason);
  }

  saveBlocked(block: Exclude<HistoryEligibility, 'allowed'>): void {
    this.skip(block);
  }

  saveFailed(_held: boolean): void {
    this.failed++;
  }

  lockWaited(ms: number): void {
    this.lockWait.add(ms);
  }

  archiveRewritten(ms: number): void {
    this.rewrite.add(ms);
  }

  purgeRan(ms: number, deleted: number): void {
    this.purge.add(ms);
    this.purgedVersions += deleted;
  }

  sweepRan(ms: number): void {
    this.sweep.add(ms);
  }

  errorLogged(): void {
    this.errors++;
  }

  /** A copy of the numbers now. */
  snapshot(): ActivitySnapshot {
    const write = this.write.summary();
    return {
      since: this.options.startedAt,
      written: this.written,
      writtenByKind: { ...this.writtenByKind },
      held: this.held,
      immediate: this.immediate,
      archived: this.archived,
      skipped: { ...this.skipped },
      failed: this.failed,
      errors: this.errors,
      bytes: this.bytes,
      bytesPerSecond: write.sum > 0 ? this.bytes / (write.sum / 1000) : undefined,
      purgedVersions: this.purgedVersions,
      write,
      lockWait: this.lockWait.summary(),
      rewrite: this.rewrite.summary(),
      purge: this.purge.summary(),
      sweep: this.sweep.summary(),
    };
  }

  private skip(key: SkipKey): void {
    this.skipped[key] = (this.skipped[key] ?? 0) + 1;
  }
}
