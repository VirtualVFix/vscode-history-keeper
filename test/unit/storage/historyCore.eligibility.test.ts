// HistoryCore saves that name whether the file got history when the user was asked (HK-11, store side). Restore asks
// the user by `enabled` and `exclude`, then queues its safety save behind whatever the write queue is running. When
// either setting changes while the save waits, so the file's eligibility at write time is another one than the one the
// user was asked about, the save keeps nothing and says `eligibilityChanged`, without reading the source. Saves without
// `eligibility`, or with the one the file still has, are kept as before.
import * as assert from 'node:assert/strict';
import type { HistoryEligibility, SaveOutcome, SaveRequest } from '../../../src/contracts';
import { TEMP_SUFFIX } from '../../../src/core/storage/names';
import type { EntryStat } from '../../../src/core/storage/fileSystem';
import { FakeFileSystem } from './fakeFileSystem';
import { FALLBACK, NOW_STAMP, harness, plain, savedVersion, utf8, type Harness } from './helpers';

const T1 = '20261201090000';
const FILE = '/w/alpha/src/main.ts';
const HIST_DIR = '/w/alpha/.history/src';
/** Where a kept safety version of FILE goes. */
const SAFETY_VERSION = `${HIST_DIR}/main_${NOW_STAMP}.ts`;
/** Another file of the project, whose save holds the write queue while the safety save waits behind it. */
const HOLDER = '/w/alpha/lib/other.ts';
/** A pattern of `historyKeeper.exclude` that matches FILE and not HOLDER. */
const EXCLUDE_FILE = 'src/**';
/** The current content Restore keeps as its safety version: not ASCII, so the bytes are checked as they are. */
const CURRENT = 'current café ✓\n';

/** A fake disk whose next `stat` of one path waits until the test releases it, so a queued operation stays running. */
class GatedFileSystem extends FakeFileSystem {
  private gate: { readonly path: string; readonly opened: Promise<void>; readonly reached: () => void } | undefined;

  /**
   * Holds the next `stat` of `gatedPath`. Returns a promise that settles once that stat is waiting, and the function
   * that lets it go on.
   */
  holdNextStat(gatedPath: string): { readonly reached: Promise<void>; readonly release: () => void } {
    let release = (): void => undefined;
    let markReached = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      markReached = resolve;
    });
    this.gate = { path: gatedPath, opened, reached: markReached };
    return { reached, release };
  }

  override async stat(filePath: string): Promise<EntryStat | undefined> {
    const gate = this.gate;
    if (gate !== undefined && gate.path === filePath) {
      this.gate = undefined;
      gate.reached();
      await gate.opened;
    }
    return super.stat(filePath);
  }
}

/** A Restore safety save of FILE: `CURRENT` (or the source's bytes when `withContent` is false), naming `eligibility` when given. */
function safetyRequest(eligibility?: HistoryEligibility, withContent = true): SaveRequest {
  return {
    kind: 'beforeRestore',
    force: true,
    ...(withContent ? { content: utf8(CURRENT) } : {}),
    ...(eligibility === undefined ? {} : { eligibility }),
  };
}

/** A window in project mode with one version of FILE, FILE holding `CURRENT` on disk, and the gated disk. */
function window(settings: Partial<Harness['settings']> = {}): { readonly h: Harness; readonly fs: GatedFileSystem } {
  const fs = new GatedFileSystem();
  const h = harness({ fs, settings });
  h.fs.writeOutside(`${HIST_DIR}/main_${T1}.ts`, 'main, one');
  h.fs.writeOutside(FILE, CURRENT);
  h.fs.writeOutside(HOLDER, 'other');
  return { h, fs };
}

/**
 * Starts a save of HOLDER and holds it at its first stat, queues `request` for FILE behind it, applies `change` to the
 * harness while the safety save waits, then lets the queue go on. Returns the safety save's outcome once both are done.
 */
async function saveWhileSettingsChange(h: Harness, fs: GatedFileSystem, request: SaveRequest, change: (h: Harness) => void): Promise<SaveOutcome> {
  const hold = fs.holdNextStat(HOLDER);
  const holder = h.core.saveVersion(HOLDER, { kind: 'save' });
  await hold.reached;
  const safety = h.core.saveVersion(FILE, request);
  // Lets any work that isn't held run, so a safety save that slipped past the queue would show in the call log.
  await new Promise((resolve) => setImmediate(resolve));
  const early = h.fs.calls.filter((call) => call.path === FILE || call.path.startsWith(`${HIST_DIR}/`) || call.path === HIST_DIR);
  assert.deepEqual(early, [], 'setup: the safety save ran before the save holding the queue finished');
  change(h);
  hold.release();
  const holderOutcome = await holder;
  assert.ok(holderOutcome.saved, 'setup: the save holding the queue kept nothing');
  return safety;
}

/** Adds the pattern that matches FILE to `exclude`. */
function excludeFile(h: Harness): void {
  h.settings = { ...h.settings, exclude: [...h.settings.exclude, EXCLUDE_FILE] };
}

/** Takes the pattern that matches FILE out of `exclude`. */
function includeFile(h: Harness): void {
  h.settings = { ...h.settings, exclude: h.settings.exclude.filter((pattern) => pattern !== EXCLUDE_FILE) };
}

/** Turns `enabled` to `never`. */
function disableHistory(h: Harness): void {
  h.settings = { ...h.settings, enabled: 'never' };
}

/** Files whose name carries the save's timestamp, anywhere on the disk, other than HOLDER's version. */
function filesOfThisSave(h: Harness): string[] {
  return h.fs.filePaths().filter((filePath) => filePath.includes(NOW_STAMP) && !filePath.includes('/other_'));
}

/** Temp files left anywhere on the disk. */
function tempFiles(h: Harness): string[] {
  return h.fs.filePaths().filter((filePath) => filePath.endsWith(TEMP_SUFFIX));
}

/** The changes the core reported that may touch FILE: the ones naming it, and the ones that name no file (anything changed). */
function changesOfFile(h: Harness): (readonly string[] | undefined)[] {
  return h.changes.map((change) => change.sourcePaths).filter((paths) => paths === undefined || paths.includes(FILE));
}

/** Asserts that the safety save kept nothing: no version, no temp file, no change reported for FILE. */
function assertNothingKept(h: Harness, outcome: SaveOutcome, reason: string): void {
  assert.deepEqual(plain(outcome), { saved: false, reason });
  assert.deepEqual(filesOfThisSave(h), [], 'a version of FILE was kept');
  assert.deepEqual(tempFiles(h), [], 'a temp file was left');
  assert.deepEqual(changesOfFile(h), [], 'the save reported a change of FILE');
  assert.deepEqual(h.fs.relativeFiles(HIST_DIR), [`main_${T1}.ts`], 'the folder of FILE changed');
}

describe('HistoryCore.saveVersion: whether the file got history when the user was asked (HK-11)', () => {
  it('HK-11 store side: a save asked as allowed keeps nothing and says eligibilityChanged when exclude gains the file while it waits', async () => {
    const { h, fs } = window();

    const outcome = await saveWhileSettingsChange(h, fs, safetyRequest('allowed'), excludeFile);

    assertNothingKept(h, outcome, 'eligibilityChanged');
  });

  it('HK-11 store side: a save asked as allowed keeps nothing and says eligibilityChanged when enabled turns to never while it waits', async () => {
    const { h, fs } = window();

    const outcome = await saveWhileSettingsChange(h, fs, safetyRequest('allowed'), disableHistory);

    assertNothingKept(h, outcome, 'eligibilityChanged');
  });

  it('HK-11 store side: a save asked as excluded keeps nothing and says eligibilityChanged when the exclude entry is removed while it waits', async () => {
    const { h, fs } = window();
    excludeFile(h);

    const outcome = await saveWhileSettingsChange(h, fs, safetyRequest('exclude'), includeFile);

    assertNothingKept(h, outcome, 'eligibilityChanged');
  });

  it('HK-11 store side: a save asked as excluded keeps nothing and says eligibilityChanged when enabled turns to never while it waits, as enabled wins over exclude', async () => {
    const { h, fs } = window();
    excludeFile(h);

    const outcome = await saveWhileSettingsChange(h, fs, safetyRequest('exclude'), disableHistory);

    assertNothingKept(h, outcome, 'eligibilityChanged');
  });

  it('HK-11 store side: a save asked as excluded keeps its deliberate copy when the file is still excluded at write time', async () => {
    const { h, fs } = window();
    excludeFile(h);

    const saved = savedVersion(
      await saveWhileSettingsChange(h, fs, safetyRequest('exclude'), (harnessNow) => {
        // Another pattern comes and goes; FILE stays excluded.
        harnessNow.settings = { ...harnessNow.settings, exclude: [...harnessNow.settings.exclude, '**/*.md'] };
      }),
    );

    assert.equal(saved.version.versionPath, SAFETY_VERSION);
    assert.equal(saved.version.kind, 'beforeRestore');
    assert.equal(h.fs.text(SAFETY_VERSION), CURRENT);
  });

  it('HK-11 store side: a save asked as disabled keeps its deliberate copy when enabled is still never at write time', async () => {
    const { h, fs } = window({ enabled: 'never' });

    const saved = savedVersion(await saveWhileSettingsChange(h, fs, safetyRequest('enabled'), () => undefined));

    assert.equal(saved.version.kind, 'beforeRestore');
    assert.equal(h.fs.text(SAFETY_VERSION), CURRENT);
  });

  it('HK-11 store side: a save asked as allowed is kept as usual when the file still gets history at write time', async () => {
    const { h, fs } = window();

    const saved = savedVersion(await saveWhileSettingsChange(h, fs, safetyRequest('allowed'), () => undefined));

    assert.equal(saved.version.versionPath, SAFETY_VERSION);
    assert.equal(h.fs.text(SAFETY_VERSION), CURRENT);
    assert.deepEqual(changesOfFile(h), [[FILE]]);
  });

  it('HK-11 store side: a save without eligibility is kept as before when exclude gains the file while it waits', async () => {
    const { h, fs } = window();

    const saved = savedVersion(await saveWhileSettingsChange(h, fs, safetyRequest(), excludeFile));

    assert.equal(saved.version.versionPath, SAFETY_VERSION);
    assert.equal(h.fs.text(SAFETY_VERSION), CURRENT);
  });

  it('HK-11 store side: a save whose version folder and eligibility are both stale says moved', async () => {
    const { h, fs } = window();
    const request: SaveRequest = { ...safetyRequest('allowed'), versionDir: '/elsewhere/src' };

    const outcome = await saveWhileSettingsChange(h, fs, request, excludeFile);

    assertNothingKept(h, outcome, 'moved');
  });

  it('HK-11 store side: a save whose eligibility changed while it waits never reads the source file', async () => {
    const { h, fs } = window();
    h.fs.clearCalls();

    const outcome = await saveWhileSettingsChange(h, fs, safetyRequest('allowed', false), excludeFile);

    assert.deepEqual(
      h.fs.callsOf('readFile').filter((call) => call.path === FILE),
      [],
      'the source was read',
    );
    assertNothingKept(h, outcome, 'eligibilityChanged');
  });
});

describe('HistoryCore.saveVersion: the eligibility of a file outside every project (HK-11)', () => {
  const OUTSIDE = '/elsewhere/notes.txt';
  const OUTSIDE_VERSION = `${FALLBACK}/_external/elsewhere/notes_${NOW_STAMP}.txt`;

  /** A Restore safety save of OUTSIDE, asked as `eligibility`. */
  function outsideSafetyRequest(eligibility: HistoryEligibility): SaveRequest {
    return { kind: 'beforeRestore', force: true, content: utf8(CURRENT), eligibility };
  }

  it('HK-11 store side: a save of a file outside every project asked as enabled keeps its copy while enabled is workspace', async () => {
    const h = harness({ settings: { enabled: 'workspace' } });
    h.fs.writeOutside(OUTSIDE, CURRENT);

    const saved = savedVersion(await h.core.saveVersion(OUTSIDE, outsideSafetyRequest('enabled')));

    assert.equal(saved.version.versionPath, OUTSIDE_VERSION);
    assert.equal(saved.version.kind, 'beforeRestore');
    assert.equal(h.fs.text(OUTSIDE_VERSION), CURRENT);
  });

  it('HK-11 store side: a save of a file outside every project asked as allowed keeps nothing and says eligibilityChanged while enabled is workspace', async () => {
    const h = harness({ settings: { enabled: 'workspace' } });
    h.fs.writeOutside(OUTSIDE, CURRENT);

    const outcome = await h.core.saveVersion(OUTSIDE, outsideSafetyRequest('allowed'));

    assert.deepEqual(plain(outcome), { saved: false, reason: 'eligibilityChanged' });
    assert.deepEqual(h.fs.filePaths(`${FALLBACK}/_external`), [], 'a version of the outside file was kept');
    assert.deepEqual(tempFiles(h), [], 'a temp file was left');
  });
});
