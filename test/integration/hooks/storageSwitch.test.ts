// Where a storage move goes (HK-12): the question names the resolved old and new places, the move goes to exactly
// the place the answered question named, and a destination that changes while the question is open is asked about
// again before any history moves there. The store's move is stubbed and recorded; its real `settingsTarget` and
// `storageSettingsChanged` stay, so the store keeps writing where it did.
//
// A move that stopped part way (M3, M4, L5): a storage switch built here over a stand-in store with a pending move
// asks to finish it as soon as it starts, names the roots that moved and the ones still to move, keeps the move
// pending when the question is dismissed, and reports a failed or partial move.
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { ConfigurationTarget, workspace } from 'vscode';
import { CONFIG_SECTION } from '../../../src/constants';
import type { HistoryStore, Log, MoveReport, PendingMove, StorageTarget } from '../../../src/contracts';
import { StorageSwitch } from '../../../src/hooks/storageSwitch';
import type { HooksUi } from '../../../src/hooks/ui';
import { EXTERNAL_FOLDER } from '../../../src/model';
import { Cleanup, hooksFixture, sleep, waitFor, type HooksFixture } from './helpers';
import { recordAsk, settle, uniqueName, type AskCall } from './scenario';

/** What the storage switch did, in order: a question it asked, or a call of `applyStorageSettings`. */
type SwitchEvent =
  | { readonly type: 'ask'; readonly detail: string }
  | { readonly type: 'apply'; readonly move: boolean; readonly to: StorageTarget | undefined };

describe('storage switch destination (HK-12)', () => {
  const cleanup = new Cleanup();
  let fixture: HooksFixture;

  before(async () => {
    fixture = await hooksFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await cleanup.run();
  });

  /** A fresh absolute folder for `storage.folder`, never created. */
  function newStorageFolder(): string {
    return nodePath.join(os.tmpdir(), uniqueName('history-keeper-switch', ''));
  }

  /** `_external` under `folder`: where files outside every project keep their history. */
  function externalIn(folder: string): string {
    return nodePath.join(folder, EXTERNAL_FOLDER);
  }

  /** Replaces `applyStorageSettings` with a recorder that moves nothing. */
  function recordApply(events: SwitchEvent[]): void {
    cleanup.store(fixture.store, 'applyStorageSettings', async (move: boolean, to?: StorageTarget): Promise<MoveReport> => {
      events.push({ type: 'apply', move, to });
      return { left: [] };
    });
  }

  /** Sets the user-level `storage.folder` (it's machine-scoped) and puts it back on clean-up. */
  async function setStorageFolder(folder: string): Promise<void> {
    await cleanup.setting('storage.folder', folder, ConfigurationTarget.Global);
  }

  /** The store must write in project mode for these tests, the fixture's default. */
  function assertProjectMode(): void {
    assert.equal(fixture.store.target.mode, 'project', 'setup: the store should be in project mode');
  }

  /** The detail of the first question, waiting for it. */
  async function firstDetail(asked: readonly { readonly detail: string | undefined }[]): Promise<string> {
    await waitFor(() => asked.length > 0, 'the storage switch question', 5000);
    return asked[0]?.detail ?? '';
  }

  it('HK-12: names the external destination under the new folder when only storage.folder changes in project mode', async () => {
    const { hooks } = fixture;
    assertProjectMode();
    recordApply([]);
    const asked = recordAsk(cleanup, hooks, undefined);
    cleanup.defer(() => settle(hooks, 1500));
    const folder = newStorageFolder();

    await setStorageFolder(folder);
    const detail = await firstDetail(asked);

    const expected = externalIn(fixture.store.settingsTarget().folder);
    assert.ok(detail.includes(expected), `the question should name ${expected}, said: ${detail}`);
  });

  it('HK-12: names the old external location when only storage.folder changes in project mode', async () => {
    const { hooks } = fixture;
    assertProjectMode();
    recordApply([]);
    const asked = recordAsk(cleanup, hooks, undefined);
    cleanup.defer(() => settle(hooks, 1500));
    const old = externalIn(fixture.store.target.folder);

    await setStorageFolder(newStorageFolder());
    const detail = await firstDetail(asked);

    assert.ok(detail.includes(old), `the question should name ${old}, said: ${detail}`);
  });

  it('HK-12: moves to exactly the target the answered question named', async () => {
    const { store, hooks } = fixture;
    assertProjectMode();
    const events: SwitchEvent[] = [];
    recordApply(events);
    recordAsk(cleanup, hooks, 'Move');
    cleanup.defer(() => settle(hooks, 1500));

    await setStorageFolder(newStorageFolder());
    const named = store.settingsTarget();
    await waitFor(() => events.length > 0, 'applyStorageSettings', 5000);

    assert.deepEqual(events, [{ type: 'apply', move: true, to: named }]);
  });

  /** `ui.ask` questions that stay open until the test answers them, recorded into `events`. */
  interface HeldQuestions {
    /** How many questions were asked so far. */
    count(): number;
    /** Answers the oldest open question. */
    answer(action: string | undefined): void;
    /** Dismisses every open question and lets later ones through at once. */
    release(): void;
  }

  /**
   * Replaces `ui.ask` with questions that stay open until answered. `idle()` waits for open questions, so the test
   * releases them in a `finally`, and clean-up does too.
   */
  function holdQuestions(events: SwitchEvent[]): HeldQuestions {
    const open: ((action: string | undefined) => void)[] = [];
    let holding = true;
    let count = 0;
    const ask: HooksUi['ask'] = <T extends string>(_message: string, _modal: boolean, detail: string | undefined, actions: readonly T[]) => {
      count += 1;
      events.push({ type: 'ask', detail: detail ?? '' });
      if (!holding) {
        return Promise.resolve(undefined);
      }
      return new Promise<T | undefined>((resolve) => {
        open.push((action) => resolve(actions.find((candidate) => candidate === action)));
      });
    };
    cleanup.ui(fixture.hooks, 'ask', ask);
    const release = (): void => {
      holding = false;
      for (const answer of open.splice(0)) {
        answer(undefined);
      }
    };
    cleanup.defer(release);
    return { count: () => count, answer: (action) => open.shift()?.(action), release };
  }

  it('HK-12: asks again naming C before moving when storage.folder changes from B to C while the Move question for B is open', async () => {
    const { store, hooks } = fixture;
    assertProjectMode();
    const events: SwitchEvent[] = [];
    recordApply(events);
    const held = holdQuestions(events);
    cleanup.defer(() => settle(hooks, 1500));
    const folderB = newStorageFolder();
    const folderC = newStorageFolder();
    await setStorageFolder(folderB);

    try {
      await waitFor(() => held.count() === 1, 'the question for B', 5000);
      // Another window changes the shared setting while the question for B is open.
      await workspace.getConfiguration(CONFIG_SECTION).update('storage.folder', folderC, ConfigurationTarget.Global);
      const targetC = store.settingsTarget();
      // Past the second change's quiet time.
      await sleep(1500);

      held.answer('Move');
      await waitFor(
        () => held.count() >= 2 || events.some((event) => event.type === 'apply' && event.move),
        'a second question or a move',
        5000,
      );

      const firstMove = events.findIndex((event) => event.type === 'apply' && event.move);
      const asks = events.map((event, index) => ({ event, index })).filter(({ event }) => event.type === 'ask');
      const secondAsk = asks[1];
      assert.ok(secondAsk !== undefined, `history moved before a question named C: ${JSON.stringify(events)}`);
      assert.ok(firstMove === -1 || firstMove > secondAsk.index, `history moved before the question naming C: ${JSON.stringify(events)}`);
      const secondDetail = secondAsk.event.type === 'ask' ? secondAsk.event.detail : '';
      const externalC = externalIn(targetC.folder);
      assert.ok(secondDetail.includes(externalC), `the second question should name ${externalC}, said: ${secondDetail}`);

      held.answer('Move');
      await waitFor(() => events.some((event) => event.type === 'apply' && event.move), 'the move to C', 5000);
      const moves = events.filter((event) => event.type === 'apply' && event.move);
      assert.deepEqual(moves, [{ type: 'apply', move: true, to: targetC }]);
    } finally {
      held.release();
    }
  }).timeout(30_000);
});

describe('storage switch with a move that stopped part way (M3, M4, L5)', () => {
  const cleanup = new Cleanup();

  afterEach(async () => {
    await cleanup.run();
  });

  /** A fresh absolute folder name. Nothing is created there: the store is a stand-in. */
  function folderName(prefix: string): string {
    return nodePath.join(os.tmpdir(), uniqueName(prefix, ''));
  }

  /** A folder mode target in `folder`. */
  function folderTarget(folder: string): StorageTarget {
    return { mode: 'folder', folder };
  }

  /** What the stand-in store does in one test. */
  interface StandInOptions {
    /** Where the store writes now: where the pending move started. */
    readonly target: StorageTarget;
    /** Where the settings point. */
    readonly settingsTarget: StorageTarget;
    /** The pending move, read on every call. */
    pendingMove(): PendingMove | undefined;
    /** The move, called with what the switch decided. */
    apply(move: boolean, to: StorageTarget | undefined): Promise<MoveReport>;
  }

  /** What a switch built over the stand-in did. */
  interface SwitchRun {
    readonly asked: AskCall[];
    readonly applied: { readonly move: boolean; readonly to: StorageTarget | undefined }[];
    readonly warnings: string[];
    readonly errors: string[];
    /** Waits for the first question, then until the switch is done with it. */
    settled(): Promise<void>;
  }

  /**
   * Builds a storage switch over a stand-in store, as activation does, with a UI that answers `answer` (undefined:
   * dismissed) and records every message. The switch is disposed on clean-up. Only what the switch calls is stood in.
   */
  function startSwitch(options: StandInOptions, answer: string | undefined): SwitchRun {
    const asked: AskCall[] = [];
    const applied: { move: boolean; to: StorageTarget | undefined }[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const standIn = {
      get target(): StorageTarget {
        return options.target;
      },
      settingsTarget: (): StorageTarget => options.settingsTarget,
      // A pending move is a settings change until it finishes or the user keeps both.
      storageSettingsChanged: (): boolean => true,
      pendingMove: (): PendingMove | undefined => options.pendingMove(),
      applyStorageSettings: (move: boolean, to?: StorageTarget): Promise<MoveReport> => {
        applied.push({ move, to });
        return options.apply(move, to);
      },
    };
    const ui: HooksUi = {
      confirm: () => Promise.resolve(false),
      ask: <T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]) => {
        asked.push({ message, modal, detail, actions: [...actions] });
        return Promise.resolve(actions.find((action) => action === answer));
      },
      pick: () => Promise.resolve(undefined),
      input: () => Promise.resolve(undefined),
      info: () => undefined,
      warn: (message) => {
        warnings.push(message);
      },
      error: (message) => {
        errors.push(message);
      },
    };
    const log: Log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
    const storageSwitch = new StorageSwitch({
      store: standIn as unknown as HistoryStore,
      ui,
      log,
      noteProjectsWithoutHistory: () => Promise.resolve(),
      track: (work) => work,
    });
    cleanup.defer(() => storageSwitch.dispose());
    return {
      asked,
      applied,
      warnings,
      errors,
      settled: async () => {
        await waitFor(() => asked.length > 0, 'the storage switch question', 5000);
        await waitFor(() => !storageSwitch.isBusy(), 'the storage switch to finish', 10_000);
      },
    };
  }

  /** The folder names of the roots of a pending move: alpha's, beta's and `_external`. */
  const ALPHA_ROOT_NAME = 'alpha-11111111';
  const BETA_ROOT_NAME = 'beta-22222222';
  const ROOT_NAMES = [ALPHA_ROOT_NAME, BETA_ROOT_NAME, EXTERNAL_FOLDER];

  /**
   * A move from `previous` to `next` of alpha, beta and `_external`, in which only the roots named in `moved` got there,
   * as the store reports it: the roots that moved by their paths under `next`, the others where they sit (under
   * `previous`), and `_external` where it sits.
   */
  function pendingOf(previous: string, next: string, moved: readonly string[]): PendingMove {
    return {
      previous: folderTarget(previous),
      next: folderTarget(next),
      moved: ROOT_NAMES.filter((name) => moved.includes(name)).map((name) => nodePath.join(next, name)),
      pending: ROOT_NAMES.filter((name) => !moved.includes(name)).map((name) => nodePath.join(previous, name)),
      externalAt: nodePath.join(moved.includes(EXTERNAL_FOLDER) ? next : previous, EXTERNAL_FOLDER),
    };
  }

  /** A stand-in whose pending move from a fresh folder to another has moved alpha's root only. */
  function alphaMoved(apply: StandInOptions['apply'] = () => Promise.resolve({ left: [] })): { options: StandInOptions; pending: PendingMove } {
    const previous = folderName('history-keeper-previous');
    const next = folderName('history-keeper-next');
    const pending = pendingOf(previous, next, [ALPHA_ROOT_NAME]);
    return { options: { target: folderTarget(previous), settingsTarget: folderTarget(next), pendingMove: () => pending, apply }, pending };
  }

  it('M4: asks to finish a pending move once the switch starts, with no settings change', async () => {
    const { options } = alphaMoved();
    const run = startSwitch(options, undefined);
    await run.settled();
    assert.equal(run.asked[0]?.message, 'Finish moving the history?');
  });

  it('M4: the question names the roots that moved and the ones still to move', async () => {
    const { options, pending } = alphaMoved();
    const run = startSwitch(options, undefined);
    await run.settled();
    const detail = run.asked[0]?.detail ?? '';
    for (const root of [...pending.moved, ...pending.pending]) {
      assert.ok(detail.includes(root), `the question should name ${root}, said: ${detail}`);
    }
  });

  it('M3: dismissing the question with a pending move applies nothing, so the move stays pending', async () => {
    const { options } = alphaMoved();
    const run = startSwitch(options, undefined);
    await run.settled();
    assert.deepEqual(run.applied, []);
  });

  it('M4: Keep Both with a pending move applies the settings without moving', async () => {
    const { options } = alphaMoved();
    const run = startSwitch(options, 'Keep Both');
    await run.settled();
    assert.deepEqual(run.applied, [{ move: false, to: options.settingsTarget }]);
  });

  it('M4: Move with a pending move moves to the place the question named', async () => {
    const { options } = alphaMoved();
    const run = startSwitch(options, 'Move');
    await run.settled();
    assert.deepEqual(run.applied, [{ move: true, to: options.settingsTarget }]);
  });

  it('M4: a move that fails part way says how many roots moved, from the pending move after the failure', async () => {
    const previous = folderName('history-keeper-previous');
    const next = folderName('history-keeper-next');
    let failed = false;
    const options: StandInOptions = {
      target: folderTarget(previous),
      settingsTarget: folderTarget(next),
      // Before the retry nothing had moved; the retry moved alpha's root and then failed.
      pendingMove: () => pendingOf(previous, next, failed ? [ALPHA_ROOT_NAME] : []),
      apply: () => {
        failed = true;
        return Promise.reject(new Error('disk full'));
      },
    };
    const run = startSwitch(options, 'Move');
    await run.settled();
    assert.equal(run.errors.length, 1, JSON.stringify(run.errors));
    assert.ok(run.errors[0]?.includes('Moved: 1 of 3 roots'), `the error should say how many roots moved, said: ${run.errors[0] ?? ''}`);
  });

  it('M4: a move that left two entries behind warns that 2 entries stayed at the old place', async () => {
    const { options } = alphaMoved(() => Promise.resolve({ left: ['a', 'b'] }));
    const run = startSwitch(options, 'Move');
    await run.settled();
    assert.equal(run.warnings.length, 1, JSON.stringify(run.warnings));
    assert.ok(run.warnings[0]?.startsWith('2 entries stayed at the old place'), `said: ${run.warnings[0] ?? ''}`);
  });

  it('L5: when _external already moved, the question says its history is under the folder the pending move went to', async () => {
    const previous = folderName('history-keeper-previous');
    const next = folderName('history-keeper-next');
    // The settings changed again since: the move now goes to a third folder.
    const third = folderName('history-keeper-third');
    const pending = pendingOf(previous, next, [ALPHA_ROOT_NAME, EXTERNAL_FOLDER]);
    const options: StandInOptions = {
      target: folderTarget(previous),
      settingsTarget: folderTarget(third),
      pendingMove: () => pending,
      apply: () => Promise.resolve({ left: [] }),
    };
    const run = startSwitch(options, undefined);
    await run.settled();
    const sentence = externalSentence(run.asked[0]?.detail ?? '', third);
    assert.ok(sentence.includes(pending.externalAt), `the history of outside files is in ${pending.externalAt} now, said: ${sentence}`);
    assert.ok(!sentence.includes(nodePath.join(previous, EXTERNAL_FOLDER)), `the history of outside files is no longer under ${previous}, said: ${sentence}`);
  });

  it('L5: when an earlier move left _external in another folder, the question names that folder as where its history is', async () => {
    const previous = folderName('history-keeper-previous');
    // An earlier move put alpha's root and `_external` here before it stopped; the pending move goes on to `next`.
    const elsewhere = folderName('history-keeper-elsewhere');
    const next = folderName('history-keeper-next');
    const pending: PendingMove = {
      previous: folderTarget(previous),
      next: folderTarget(next),
      moved: [],
      pending: [nodePath.join(elsewhere, ALPHA_ROOT_NAME), nodePath.join(previous, BETA_ROOT_NAME), nodePath.join(elsewhere, EXTERNAL_FOLDER)],
      externalAt: nodePath.join(elsewhere, EXTERNAL_FOLDER),
    };
    const options: StandInOptions = {
      target: folderTarget(previous),
      settingsTarget: folderTarget(next),
      pendingMove: () => pending,
      apply: () => Promise.resolve({ left: [] }),
    };
    const run = startSwitch(options, undefined);
    await run.settled();
    const sentence = externalSentence(run.asked[0]?.detail ?? '', next);
    assert.ok(sentence.includes(pending.externalAt), `the history of outside files is in ${pending.externalAt} now, said: ${sentence}`);
    assert.ok(!sentence.includes(nodePath.join(previous, EXTERNAL_FOLDER)), `the history of outside files is not under ${previous}, said: ${sentence}`);
  });

  /** The sentence of `detail` that names `_external` under `destination`, where new versions of outside files go. */
  function externalSentence(detail: string, destination: string): string {
    const external = nodePath.join(destination, EXTERNAL_FOLDER);
    const sentence = detail.split(/(?<=\.)\s+/).find((part) => part.includes(external));
    assert.ok(sentence !== undefined, `the question should name ${external}, said: ${detail}`);
    return sentence;
  }
});
