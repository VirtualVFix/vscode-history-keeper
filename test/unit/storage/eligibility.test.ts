// The store and Restore name a file's eligibility in the same words (HK-11): the store's `eligibilityOfVerdict` and the
// hooks' `historyBlock` map every rules verdict alike, so a Restore that asked by the block and the store that checks it
// again inside its queue never disagree about a file whose settings did not change.
import * as assert from 'node:assert/strict';
import type { HistoryStore } from '../../../src/contracts';
import { eligibilityOfVerdict } from '../../../src/core/storage/eligibility';
import { historyVerdict, type HistoryVerdict } from '../../../src/core/rules/historyRules';
import { historyBlock } from '../../../src/hooks/historyAllowed';
import { DEFAULT_SETTINGS, type EnabledMode, type ProjectInfo, type Settings } from '../../../src/model';

const PROJECT: ProjectInfo = { name: 'alpha', root: '/w/alpha' };

/** The inputs of one verdict: the file, the settings and what the store knows about it. */
interface VerdictCase {
  readonly verdict: HistoryVerdict;
  readonly path: string;
  readonly enabled: EnabledMode;
  readonly exclude: readonly string[];
  readonly project: ProjectInfo | undefined;
  readonly isHistoryPath: boolean;
}

const CASES: readonly VerdictCase[] = [
  { verdict: 'keep', path: '/w/alpha/src/main.ts', enabled: 'always', exclude: [], project: PROJECT, isHistoryPath: false },
  { verdict: 'disabled', path: '/w/alpha/src/main.ts', enabled: 'never', exclude: [], project: PROJECT, isHistoryPath: false },
  { verdict: 'outsideWorkspace', path: '/elsewhere/notes.txt', enabled: 'workspace', exclude: [], project: undefined, isHistoryPath: false },
  { verdict: 'excluded', path: '/w/alpha/docs/notes.md', enabled: 'always', exclude: ['**/*.md'], project: PROJECT, isHistoryPath: false },
  { verdict: 'historyPath', path: '/w/alpha/.history/src/main_20261201090000.ts', enabled: 'always', exclude: [], project: PROJECT, isHistoryPath: true },
];

/** A store that knows only what `historyBlock` asks it: the project of a path, and whether it is a history path. */
function storeFor(input: VerdictCase): HistoryStore {
  const parts: Pick<HistoryStore, 'projectFor' | 'isHistoryPath'> = {
    projectFor: () => input.project,
    isHistoryPath: () => input.isHistoryPath,
  };
  return parts as HistoryStore;
}

describe('The eligibility the store checks and the block Restore asks by (HK-11)', () => {
  for (const input of CASES) {
    it(`HK-11 the store's eligibility and Restore's history block agree for ${input.verdict}`, () => {
      const verdict = historyVerdict({
        path: input.path,
        enabled: input.enabled,
        exclude: input.exclude,
        excludeDotFiles: false,
        includeDotFiles: [],
        projectRoot: input.project?.root,
        isHistoryPath: input.isHistoryPath,
      });
      assert.equal(verdict, input.verdict, 'setup: the inputs give another verdict');
      const settings: Settings = { ...DEFAULT_SETTINGS, enabled: input.enabled, exclude: input.exclude };

      assert.equal(historyBlock(storeFor(input), input.path, settings) ?? 'allowed', eligibilityOfVerdict(verdict));
    });
  }
});
