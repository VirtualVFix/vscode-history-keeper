// How the metrics page counts a save the store answered `eligibilityChanged`: under the setting that blocks the file now,
// as the hooks count a block they see themselves, so one decision has one accurate reason.
import type { HistoryEligibility, MetricsRecorder } from '../../contracts';

/**
 * Counts a save answered `eligibilityChanged`, under what the file's eligibility is now: the setting that blocks it, or
 * `eligibilityChanged` itself when it is allowed again (the change was undone before the answer).
 */
export function countEligibilityChange(recorder: MetricsRecorder, now: HistoryEligibility, held: boolean): void {
  if (now === 'allowed') {
    recorder.saveSkipped('eligibilityChanged', held);
  } else {
    recorder.saveBlocked(now);
  }
}
