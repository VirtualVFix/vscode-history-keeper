// Whether a file gets history, in the words of `SaveRequest.eligibility`.
import type { HistoryEligibility } from '../../contracts';
import type { HistoryVerdict } from '../rules/historyRules';

/**
 * The eligibility a rules verdict stands for. The mapping is the one the hooks use for `historyBlock`, so a Restore that
 * asked by that block and the store that checks it again agree.
 */
export function eligibilityOfVerdict(verdict: HistoryVerdict): HistoryEligibility {
  switch (verdict) {
    case 'keep':
      return 'allowed';
    case 'excluded':
      return 'exclude';
    case 'dotFile':
      return 'excludeDotFiles';
    case 'disabled':
    case 'outsideWorkspace':
      return 'enabled';
    case 'historyPath':
      return 'storage';
  }
}
