// The store and Restore name a file's eligibility in the same words (HK-11): the store's `eligibilityOfVerdict` and the
// hooks' `historyBlock` map every rules verdict alike, so a Restore that asked by the block and the store that checks it
// again inside its queue never disagree about a file whose settings did not change.
import * as assert from 'node:assert/strict';
import { posix } from 'node:path';
import type { HistoryEligibility, HistoryStore } from '../../../src/contracts';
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
  readonly excludeDotFiles: boolean;
  readonly includeDotFiles: readonly string[];
  readonly project: ProjectInfo | undefined;
  readonly isHistoryPath: boolean;
}

/** The dot rule off and no exceptions: the settings of the cases written before the dot rule. */
const NO_DOT_RULE = { excludeDotFiles: false, includeDotFiles: [] } as const;

const CASES: readonly VerdictCase[] = [
  { verdict: 'keep', path: '/w/alpha/src/main.ts', enabled: 'always', exclude: [], ...NO_DOT_RULE, project: PROJECT, isHistoryPath: false },
  { verdict: 'disabled', path: '/w/alpha/src/main.ts', enabled: 'never', exclude: [], ...NO_DOT_RULE, project: PROJECT, isHistoryPath: false },
  { verdict: 'outsideWorkspace', path: '/elsewhere/notes.txt', enabled: 'workspace', exclude: [], ...NO_DOT_RULE, project: undefined, isHistoryPath: false },
  { verdict: 'excluded', path: '/w/alpha/docs/notes.md', enabled: 'always', exclude: ['**/*.md'], ...NO_DOT_RULE, project: PROJECT, isHistoryPath: false },
  {
    verdict: 'dotFile',
    path: '/w/alpha/.env',
    enabled: 'always',
    exclude: [],
    excludeDotFiles: true,
    includeDotFiles: DEFAULT_SETTINGS.includeDotFiles,
    project: PROJECT,
    isHistoryPath: false,
  },
  { verdict: 'historyPath', path: '/w/alpha/.history/src/main_20261201090000.ts', enabled: 'always', exclude: [], ...NO_DOT_RULE, project: PROJECT, isHistoryPath: true },
];

/** Every verdict once. tsc rejects the record when `HistoryVerdict` gains or loses a value, so the list stays complete. */
const EVERY_VERDICT = Object.keys({
  keep: true,
  disabled: true,
  outsideWorkspace: true,
  excluded: true,
  dotFile: true,
  historyPath: true,
} satisfies Record<HistoryVerdict, true>) as HistoryVerdict[];

/** The verdict-to-eligibility mapping the store uses, or one a test puts in its place. */
type EligibilityMapper = (verdict: HistoryVerdict) => HistoryEligibility;

/** The verdicts whose case gets a different answer from the hooks' `historyBlock` and from `mapper`. */
function disagreements(mapper: EligibilityMapper): HistoryVerdict[] {
  return EVERY_VERDICT.filter((verdict) => {
    const input = CASES.find((candidate) => candidate.verdict === verdict);
    assert.ok(input, `setup: no case for ${verdict}`);
    return (historyBlock(storeFor(input), input.path, settingsOf(input)) ?? 'allowed') !== mapper(verdict);
  });
}

/** A store that knows only what `historyBlock` asks it: the project of a path, and whether it is a history path. */
function storeFor(input: VerdictCase): HistoryStore {
  const parts: Pick<HistoryStore, 'projectFor' | 'isHistoryPath'> = {
    projectFor: () => input.project,
    isHistoryPath: () => input.isHistoryPath,
  };
  return parts as HistoryStore;
}

/** The settings of a case, over the defaults. */
function settingsOf(input: VerdictCase): Settings {
  return {
    ...DEFAULT_SETTINGS,
    enabled: input.enabled,
    exclude: input.exclude,
    excludeDotFiles: input.excludeDotFiles,
    includeDotFiles: input.includeDotFiles,
  };
}

describe('The eligibility the store checks and the block Restore asks by (HK-11)', () => {
  for (const input of CASES) {
    it(`HK-11 the store's eligibility and Restore's history block agree for ${input.verdict}`, () => {
      const verdict = historyVerdict({
        path: input.path,
        enabled: input.enabled,
        exclude: input.exclude,
        excludeDotFiles: input.excludeDotFiles,
        includeDotFiles: input.includeDotFiles,
        projectRoot: input.project?.root,
        isHistoryPath: input.isHistoryPath,
        pathApi: posix,
      });
      assert.equal(verdict, input.verdict, 'setup: the inputs give another verdict');

      assert.equal(historyBlock(storeFor(input), input.path, settingsOf(input)) ?? 'allowed', eligibilityOfVerdict(verdict));
    });
  }

  it('has a case for every verdict, so the agreement check covers them all', () => {
    assert.deepEqual(
      EVERY_VERDICT.filter((verdict) => !CASES.some((candidate) => candidate.verdict === verdict)),
      [],
    );
  });

  it('maintainability: the hooks and the store answer alike for every verdict, through one mapping', () => {
    assert.deepEqual(disagreements(eligibilityOfVerdict), []);
  });

  it('maintainability control: the agreement check catches a mapping that names another setting for a dot file', () => {
    const wrong: EligibilityMapper = (verdict) => (verdict === 'dotFile' ? 'exclude' : eligibilityOfVerdict(verdict));
    assert.deepEqual(disagreements(wrong), ['dotFile']);
  });

  it('names the setting excludeDotFiles as the eligibility of a dot file, for the store', () => {
    assert.equal(eligibilityOfVerdict('dotFile'), 'excludeDotFiles');
  });

  it("names the setting excludeDotFiles as Restore's history block of a dot file", () => {
    const dotCase = CASES.find((candidate) => candidate.verdict === 'dotFile');
    assert.ok(dotCase, 'setup: no dotFile case');
    assert.equal(historyBlock(storeFor(dotCase), dotCase.path, settingsOf(dotCase)), 'excludeDotFiles');
  });

  it("gives no history block for a dot file that an exception lists, so Restore doesn't ask", () => {
    const excepted: VerdictCase = {
      verdict: 'keep',
      path: '/w/alpha/.env',
      enabled: 'always',
      exclude: [],
      excludeDotFiles: true,
      includeDotFiles: ['**/.env'],
      project: PROJECT,
      isHistoryPath: false,
    };
    assert.equal(historyBlock(storeFor(excepted), excepted.path, settingsOf(excepted)), undefined);
  });
});
