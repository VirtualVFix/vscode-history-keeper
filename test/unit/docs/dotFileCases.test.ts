// The docs on dot files say what the rule does in each case, and the README's examples are what the rule decides.
// HK-75: the rule only applies while `historyKeeper.excludeDotFiles` is on, an exception covers every file under it
// (so `.github/.env` gets history), and an explicit `exclude` wins over an exception. HK-63: a file outside the
// workspace whose name holds a backslash gets history on save, but VS Code's watcher doesn't report a change to it.
import * as assert from 'node:assert/strict';
import { posix } from 'node:path';
import { historyVerdict } from '../../../src/core/rules/historyRules';
import { DEFAULT_SETTINGS } from '../../../src/model';
import { docHeadings, docTables, proseBlocks, readDoc, sectionText, sentences, withoutCodeBlocks } from './docText';

const GUIDE_PATH = 'docs/agents-history-keeper.md';

function readme(): string {
  return readDoc('README.md');
}

function guide(): string {
  return readDoc(GUIDE_PATH);
}

/** The README's part on dot files. Fails the test when there is none. */
function dotFilesPart(): string {
  const heading = docHeadings(readme()).find((h) => /\bDot files\b/.test(h.text));
  assert.ok(heading, 'no heading names Dot files');
  return sectionText(readme(), heading.text);
}

/** The rows of the Dot files table, whose columns are File, History and Why. Fails the test when there is none. */
function exampleRows(): string[][] {
  const table = docTables(dotFilesPart()).find((t) => (t.header[0] ?? '').trim() === 'File' && (t.header[1] ?? '').trim() === 'History');
  assert.ok(table, 'the Dot files part has no table with File and History columns');
  return table.rows;
}

/** A project the examples live in, unless an example names another one. */
const ROOT = '/home/u/work/app';

/** The inputs of one example: the file, its project and the settings that differ from the defaults. */
interface Example {
  readonly path: string;
  readonly projectRoot: string | undefined;
  readonly excludeDotFiles?: boolean;
  readonly exclude?: readonly string[];
}

/**
 * Each File cell of the README's Dot files table, as written there, with the inputs it stands for. A row the README
 * adds needs its inputs here, so its History cell is checked against the rule too.
 */
const EXAMPLES: ReadonlyMap<string, Example> = new Map<string, Example>([
  ['`src/app.ts`', { path: `${ROOT}/src/app.ts`, projectRoot: ROOT }],
  ['`.github/workflows/ci.yml`', { path: `${ROOT}/.github/workflows/ci.yml`, projectRoot: ROOT }],
  ['`.github/.env`', { path: `${ROOT}/.github/.env`, projectRoot: ROOT }],
  ['`.env`', { path: `${ROOT}/.env`, projectRoot: ROOT }],
  ['`.env` with `historyKeeper.excludeDotFiles` set to `false`', { path: `${ROOT}/.env`, projectRoot: ROOT, excludeDotFiles: false }],
  ['`.vscode/settings.json`', { path: `${ROOT}/.vscode/settings.json`, projectRoot: ROOT }],
  [
    '`.env.example` with `**/.env.example` added to `historyKeeper.exclude`',
    { path: `${ROOT}/.env.example`, projectRoot: ROOT, exclude: [...DEFAULT_SETTINGS.exclude, '**/.env.example'] },
  ],
  ['`src/main.ts` in the project `~/.dotfiles/app`', { path: '/home/u/.dotfiles/app/src/main.ts', projectRoot: '/home/u/.dotfiles/app' }],
  ['`~/.zshrc`, outside every workspace folder', { path: '/home/u/.zshrc', projectRoot: undefined }],
]);

/** Whether the rule gives `example` history under the default settings with its own changes. */
function getsHistory(example: Example): boolean {
  return (
    historyVerdict({
      path: example.path,
      enabled: 'always',
      exclude: example.exclude ?? DEFAULT_SETTINGS.exclude,
      excludeDotFiles: example.excludeDotFiles ?? DEFAULT_SETTINGS.excludeDotFiles,
      includeDotFiles: DEFAULT_SETTINGS.includeDotFiles,
      projectRoot: example.projectRoot,
      isHistoryPath: false,
      pathApi: posix,
    }) === 'keep'
  );
}

/** The rows of `rows` whose History cell isn't what the rule decides, or that `EXAMPLES` has no inputs for. */
function wrongExamples(rows: readonly (readonly string[])[]): string[] {
  const wrong: string[] = [];
  for (const row of rows) {
    const file = (row[0] ?? '').trim();
    const example = EXAMPLES.get(file);
    if (example === undefined) {
      wrong.push(`${file}: no inputs in EXAMPLES`);
      continue;
    }
    const said = (row[1] ?? '').trim();
    const decided = getsHistory(example) ? 'Yes' : 'No';
    if (said !== decided) {
      wrong.push(`${file}: README says ${said}, the rule says ${decided}`);
    }
  }
  return wrong;
}

/** A sentence that says `exclude` alone keeps files out, which leaves out `enabled`, the storage folders and capture. */
const ONLY_EXCLUDE = /\bonly (what )?`(historyKeeper\.)?exclude`/i;

/** The sentences of the guide's scenario 4. Fails the test when there is none. */
function scenarioFour(): string[] {
  const heading = docHeadings(guide()).find((h) => /^4\. /.test(h.text));
  assert.ok(heading, 'the guide has no scenario 4');
  return sentences(withoutCodeBlocks(sectionText(guide(), heading.text)));
}

describe('HK-75: the dot rule in each case, in the README and the agents guide', () => {
  it('HK-75: the README Dot files table has an example for each case: rule on, rule off, an exception, an exception under .github, and an explicit exclude', () => {
    const files = exampleRows().map((row) => (row[0] ?? '').trim());
    for (const wanted of [
      '`.env`',
      '`.env` with `historyKeeper.excludeDotFiles` set to `false`',
      '`.github/workflows/ci.yml`',
      '`.github/.env`',
      '`.env.example` with `**/.env.example` added to `historyKeeper.exclude`',
    ]) {
      assert.ok(files.includes(wanted), `the Dot files table has no row for ${wanted}`);
    }
  });

  it('HK-75: every example of the README Dot files table says what the rule decides', () => {
    assert.deepEqual(wrongExamples(exampleRows()), []);
  });

  it('HK-75 control: the example check catches a row whose History cell the rule disagrees with', () => {
    assert.deepEqual(wrongExamples([['`.github/.env`', 'No', 'A dot file']]), ['`.github/.env`: README says No, the rule says Yes']);
  });

  it('HK-75 control: the example check catches a row it has no inputs for', () => {
    assert.deepEqual(wrongExamples([['`.secret`', 'No', 'A dot file']]), ['`.secret`: no inputs in EXAMPLES']);
  });

  it('HK-75: the README says in prose that an exception covers every file under it, so .github/.env gets history', () => {
    const blocks = proseBlocks(withoutCodeBlocks(dotFilesPart())).filter((block) => block.includes('`.github/.env`'));
    assert.ok(blocks.length > 0, 'no paragraph or item of the Dot files part names `.github/.env`');
  });

  it("HK-75: the README For AI agents item on the agent's own edits says dot files get no history only while historyKeeper.excludeDotFiles is on", () => {
    const item = proseBlocks(sectionText(readme(), 'For AI agents')).find((block) => /^- Your edits get history\b/.test(block));
    assert.ok(item, 'For AI agents has no "Your edits get history" item');
    assert.ok(item.includes('`historyKeeper.excludeDotFiles`'), item);
  });

  it('HK-75: guide scenario 4 says that with historyKeeper.excludeDotFiles off, dot files get history like any other file', () => {
    const off = scenarioFour().filter((sentence) => sentence.includes('`historyKeeper.excludeDotFiles`') && /`false`|\boff\b/.test(sentence));
    assert.ok(off.length > 0, 'no sentence of scenario 4 says what happens with `historyKeeper.excludeDotFiles` off');
  });

  it('HK-75: guide scenario 4 says that an explicit historyKeeper.exclude keeps a file out even when an exception lists it', () => {
    const wins = scenarioFour().filter((sentence) => sentence.includes('`historyKeeper.exclude`') && /\b(wins?|first)\b/i.test(sentence));
    assert.ok(wins.length > 0, 'no sentence of scenario 4 says `historyKeeper.exclude` wins over an exception');
  });

  it('HK-75: guide scenario 4 step 2 says the checkpoint fails for an unlisted dot file only while historyKeeper.excludeDotFiles is on', () => {
    const heading = docHeadings(guide()).find((h) => /^4\. /.test(h.text));
    assert.ok(heading, 'the guide has no scenario 4');
    const step = sectionText(guide(), heading.text)
      .split('\n')
      .find((line) => line.startsWith('2. '));
    assert.ok(step, 'scenario 4 has no step 2');
    assert.ok(step.includes('`historyKeeper.excludeDotFiles`'), step);
  });

  it("HK-75: the guide's rule on skipping dot files says what to do with historyKeeper.excludeDotFiles off", () => {
    const item = proseBlocks(withoutCodeBlocks(sectionText(guide(), 'Rules'))).find((block) => block.includes('Skip a dot file'));
    assert.ok(item, 'no rule says to skip a dot file');
    const off = sentences(item).filter((sentence) => sentence.includes('`historyKeeper.excludeDotFiles`') && /`false`|\boff\b/.test(sentence));
    assert.ok(off.length > 0, 'the rule on dot files never says what to do with `historyKeeper.excludeDotFiles` off');
  });

  // Recheck: with the dot rule off, `enabled`, the storage folders and the disk capture rules still apply, not only
  // `exclude`.
  it('HK-75: neither the README nor the guide says only historyKeeper.exclude keeps files out', () => {
    const found = [readme(), guide()].flatMap((text) => sentences(withoutCodeBlocks(text)).filter((sentence) => ONLY_EXCLUDE.test(sentence)));
    assert.deepEqual(found, []);
  });

  it('HK-75: the README Dot files part says that with the rule off, enabled, exclude and the storage folders still apply', () => {
    const off = proseBlocks(withoutCodeBlocks(dotFilesPart())).filter(
      (block) => block.includes('`historyKeeper.excludeDotFiles`') && /`false`|\boff\b/.test(block) && /^- /.test(block),
    );
    assert.ok(
      off.some((block) => block.includes('`historyKeeper.enabled`') && block.includes('`historyKeeper.exclude`') && /\bstorage folders?\b/i.test(block)),
      `no item of the Dot files part says enabled, exclude and the storage folders still apply with the rule off: ${JSON.stringify(off)}`,
    );
  });

  it('HK-75: guide scenario 4 says that with historyKeeper.excludeDotFiles off, enabled, exclude, captureExternalChanges and the storage folders still apply', () => {
    const off = scenarioFour().filter((sentence) => sentence.includes('`historyKeeper.excludeDotFiles`') && /`false`|\boff\b/.test(sentence));
    assert.ok(
      off.some(
        (sentence) =>
          sentence.includes('`historyKeeper.enabled`') &&
          sentence.includes('`historyKeeper.exclude`') &&
          sentence.includes('`historyKeeper.captureExternalChanges`') &&
          /\bstorage folders?\b/i.test(sentence),
      ),
      `no sentence of scenario 4 lists the rules that still apply with the dot rule off: ${JSON.stringify(off)}`,
    );
  });

  it('HK-75 control: the "only exclude" check catches the old README wording', () => {
    assert.equal(ONLY_EXCLUDE.test('To turn the rule off, set `historyKeeper.excludeDotFiles` to `false`. Only `historyKeeper.exclude` then keeps files out.'), true);
  });

  it('HK-75: the guide says .github/.env gets history under the default exception', () => {
    const named = sentences(withoutCodeBlocks(guide())).filter((sentence) => sentence.includes('`.github/.env`') && /\bgets? history\b/i.test(sentence));
    assert.ok(named.length > 0, 'no sentence of the guide says `.github/.env` gets history');
  });
});

/** Whether `text` says the backslash limit: an outside file, a backslash in its name, Linux and macOS, saves kept. */
function saysBackslashLimit(text: string): boolean {
  return /\bbackslash\b/i.test(text) && /\boutside\b/i.test(text) && /\bLinux\b/.test(text) && /\bmacOS\b/.test(text) && /\bsaves?\b/i.test(text);
}

describe('HK-63: the backslash name limit of changes on disk outside the workspace', () => {
  it('HK-63: the README Limits list says an outside file with a backslash in its name gets history on save, but not for changes on disk, on Linux and macOS', () => {
    const items = proseBlocks(sectionText(readme(), 'Limits')).filter((block) => block.startsWith('- ') && saysBackslashLimit(block));
    assert.equal(items.length, 1, 'the Limits list has no single item on outside backslash names');
  });

  it('HK-63: the agents guide says the same limit', () => {
    const blocks = proseBlocks(withoutCodeBlocks(guide())).filter(saysBackslashLimit);
    assert.ok(blocks.length > 0, 'no paragraph or item of the guide says the limit on outside backslash names');
  });

  it('HK-63 control: the limit check rejects a line that leaves out the platforms', () => {
    assert.equal(saysBackslashLimit('- A file outside the workspace whose name has a backslash gets history on save only.'), false);
  });
});
