// The three limits that delete versions, by age, by count and by a project's size, described the same way in the
// setting, the README and the agents guide: `daysLimit: 0` turns off only deletion by age, and nothing is deleted
// automatically only with all three at 0.
import * as assert from 'node:assert/strict';
import { docTables, readDoc, readManifest } from './docText';

const SETTING = 'historyKeeper.daysLimit';
const AGE_OFF = '`0` turns off deletion by age';
const ALL_OFF = 'With all three at `0`, no version is deleted automatically';
const COUNT_SETTING = 'maxVersionsPerFile';
const SIZE_SETTING = 'storage.maxSizeMB';
const PROMISES = ['keeps every version', 'keeps everything'];

/** The `markdownDescription` of `historyKeeper.daysLimit` in package.json. */
function settingDescription(): string {
  const manifest = readManifest() as {
    contributes?: { configuration?: { properties?: Record<string, { markdownDescription?: unknown }> } };
  };
  const description = manifest.contributes?.configuration?.properties?.[SETTING]?.markdownDescription;
  assert.ok(typeof description === 'string', `no markdownDescription for ${SETTING} in package.json`);
  return description;
}

/** The cells of the table row for `historyKeeper.daysLimit` in the doc at `relativePath`, joined. */
function settingRow(relativePath: string): string {
  const rows = docTables(readDoc(relativePath))
    .flatMap((table) => table.rows)
    .filter((row) => row[0] === `\`${SETTING}\``);
  assert.equal(rows.length, 1, `expected one table row for ${SETTING} in ${relativePath}, found ${rows.length}`);
  return (rows[0] ?? []).join(' | ');
}

/** The lines of the doc at `relativePath` that name `daysLimit`. */
function daysLimitLines(relativePath: string): string[] {
  return readDoc(relativePath)
    .split('\n')
    .filter((line) => line.includes('daysLimit'));
}

const TEXTS: readonly (readonly [string, () => string])[] = [
  ['the setting description in package.json', settingDescription],
  ['the README settings table', () => settingRow('README.md')],
  ['the agents guide Settings table', () => settingRow('docs/agents-history-keeper.md')],
];

describe('retention limits: daysLimit text', () => {
  for (const [where, text] of TEXTS) {
    it(`says in ${where} that 0 turns off deletion by age`, () => {
      assert.ok(text().includes(AGE_OFF), `${where} lacks "${AGE_OFF}": ${text()}`);
    });

    it(`says in ${where} that no version is deleted automatically only with all three limits at 0`, () => {
      assert.ok(text().includes(ALL_OFF), `${where} lacks "${ALL_OFF}": ${text()}`);
    });

    it(`names maxVersionsPerFile in ${where}`, () => {
      assert.ok(text().includes(COUNT_SETTING), `${where} does not name ${COUNT_SETTING}: ${text()}`);
    });

    it(`names storage.maxSizeMB as the third limit in ${where}`, () => {
      assert.ok(text().includes(SIZE_SETTING), `${where} does not name ${SIZE_SETTING}: ${text()}`);
    });

    for (const promise of PROMISES) {
      it(`does not say "${promise}" in ${where}`, () => {
        assert.ok(!text().includes(promise), `${where} says "${promise}": ${text()}`);
      });
    }
  }

  for (const doc of ['README.md', 'docs/agents-history-keeper.md']) {
    it(`does not say daysLimit keeps every version or everything on any line of ${doc}`, () => {
      const wrong = daysLimitLines(doc).filter((line) => PROMISES.some((promise) => line.includes(promise)));
      assert.deepEqual(wrong, []);
    });
  }

  it('does not say "keeps every version" or "keeps everything" anywhere in package.json', () => {
    const manifest = readDoc('package.json');
    assert.deepEqual(
      PROMISES.filter((promise) => manifest.includes(promise)),
      [],
    );
  });
});
