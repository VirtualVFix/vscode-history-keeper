// HK-74: the README's Metrics section says what the storage count reads and which owners it covers, as the census does
// it. Locating the end record of a zip reads up to 65,557 bytes from its end, which can include stored data in a small
// zip, then the central directory; nothing is extracted. The owners are the open projects and the shared `_external`.
// It also names the rows the metrics page shows, with what each counts. The labels are hk-met-zs's; the manager checks
// that the README and the page agree at merge, so only the README text is pinned here.
import * as assert from 'node:assert/strict';
import { docTables, proseBlocks, readDoc, sectionText, withoutCodeBlocks } from './docText';

function metrics(): string {
  return sectionText(readDoc('README.md'), 'Metrics');
}

/** The paragraphs and list items of the Metrics section, code blocks left out. */
function blocks(): string[] {
  return proseBlocks(withoutCodeBlocks(metrics()));
}

/** The cell of the groups table for `group`. Fails the test when there is none. */
function groupCell(group: string): string {
  const table = docTables(metrics()).find((t) => (t.header[0] ?? '').trim() === 'Group');
  assert.ok(table, 'the Metrics section has no table with a Group column');
  const row = table.rows.find((cells) => (cells[0] ?? '').trim() === group);
  assert.ok(row, `the groups table has no ${group} row`);
  return row[1] ?? '';
}

/** The paragraphs, items and group cells of the Metrics section that hold `label` in double quotes. */
function mentions(label: string): string[] {
  const quoted = `"${label}"`;
  const cells = ['Storage', 'Activity', 'Write speed'].map(groupCell);
  return [...blocks(), ...cells].filter((text) => text.includes(quoted));
}

describe('HK-74: what the README says the storage count reads', () => {
  it('HK-74: says the count reads the end record of each zip, up to 65,557 bytes from its end', () => {
    const found = blocks().filter((block) => /\bend record\b/i.test(block) && block.includes('65,557 bytes'));
    assert.ok(found.length > 0, 'no paragraph or item names the end record and 65,557 bytes');
  });

  it('HK-74: says those bytes can include stored data of a small zip', () => {
    const found = blocks().filter((block) => block.includes('65,557 bytes') && /\bsmall zips?\b/i.test(block));
    assert.ok(found.length > 0, 'the paragraph on the 65,557 bytes does not say they can hold data of a small zip');
  });

  it('HK-74: says the count reads the central directory and extracts nothing', () => {
    const found = blocks().filter((block) => /\bcentral director(y|ies)\b/i.test(block) && /\b(extracts? nothing|never extracts?|nothing is extracted)\b/i.test(block));
    assert.ok(found.length > 0, 'no paragraph or item says the count reads the central directory and extracts nothing');
  });

  it('HK-74: says the count reads the first 4 bytes of a zip whose entries start past its beginning', () => {
    const found = blocks().filter((block) => /\bfirst 4 bytes\b/i.test(block) && /\bcentral director(y|ies)\b/i.test(block));
    assert.ok(found.length > 0, 'the paragraph on what the count reads does not name the first 4 bytes');
  });

  it('HK-74: says the count also covers the old place of a storage move that is not finished', () => {
    const found = blocks().filter((block) => /\bcount\b/i.test(block) && /\bmove\b/i.test(block) && /\b(unfinished|not finished|isn't finished)\b/i.test(block));
    assert.ok(found.length > 0, 'no paragraph or item says the count covers the old place of an unfinished move');
  });

  it('HK-74: no longer says the count reads the directories of zips only', () => {
    assert.equal(/\bdirectories of zips only\b/i.test(metrics()), false);
  });

  it('HK-74: says the Storage group counts the open projects and the shared _external', () => {
    const cell = groupCell('Storage');
    assert.match(cell, /\bopen projects?\b/i);
    assert.ok(cell.includes('`_external`'), cell);
    assert.match(cell, /\bshared\b/i);
  });
});

describe('HK-74: the rows of the metrics page, as the README names them', () => {
  const LABELS = [
    'Counted at',
    "Zips that couldn't be read",
    'Zips that need repair',
    'Saves skipped, file changed again before it was read',
    'Saves skipped, kept a protected version',
    'Saves skipped, file missing',
    'Saves skipped, settings changed',
  ];

  for (const label of LABELS) {
    it(`HK-74: names the row "${label}"`, () => {
      assert.ok(mentions(label).length > 0, `the Metrics section does not name "${label}"`);
    });
  }

  it('HK-74: says "Counted at" is the local time the last count finished', () => {
    assert.ok(mentions('Counted at').some((text) => /\blast count\b/i.test(text) && /\bfinish/i.test(text)));
  });

  it(`HK-74: says "Zips that couldn't be read" shows only above 0 and says nothing about the zip itself`, () => {
    assert.ok(mentions("Zips that couldn't be read").some((text) => /\bonly when\b/i.test(text) && /\bnothing about the zip\b/i.test(text)));
  });

  it('HK-74: says "Zips that need repair" counts only zips whose directory was read and found broken', () => {
    assert.ok(mentions('Zips that need repair').some((text) => /\bread and found broken\b/i.test(text)));
  });

  it('HK-69: says "Saves skipped, file changed again before it was read" covers a later save and another program', () => {
    assert.ok(
      mentions('Saves skipped, file changed again before it was read').some((text) => /\blater save\b/i.test(text) && /\banother program\b/i.test(text) && /\bbefore\b/i.test(text)),
    );
  });

  it('HK-69: says "Saves skipped, kept a protected version" and lists every kind of protected version', () => {
    assert.ok(
      mentions('Saves skipped, kept a protected version').some(
        (text) =>
          /\bheld\b/i.test(text) &&
          /\bisn't a plain save\b/i.test(text) &&
          ['checkpoints', 'notes', 'originals', 'copies kept before a restore', "agents' versions"].every((kind) => text.includes(kind)),
      ),
    );
  });

  it(`HK-72: says "Zips that couldn't be read" includes a directory larger than History Keeper reads`, () => {
    assert.ok(mentions("Zips that couldn't be read").some((text) => /\blarger than\b/i.test(text)));
  });

  it('HK-74: says "Saves skipped, file missing" also counts a file that was gone when it was read', () => {
    assert.ok(mentions('Saves skipped, file missing').some((text) => /\bgone\b/i.test(text)));
  });

  it('HK-74: says "Saves skipped, settings changed" is only for a change that maps to no other row', () => {
    assert.ok(mentions('Saves skipped, settings changed').some((text) => /\bonly\b/i.test(text) && /\bsetting's row\b|\bits own row\b|\bthat setting\b/i.test(text)));
  });

  it('HK-74: says the Refresh button reads "Counting..." and is disabled until the count ends', () => {
    const found = blocks().filter((block) => block.includes('"Counting..."') && /\bdisabled\b/i.test(block));
    assert.ok(found.length > 0, 'no paragraph or item says Refresh reads "Counting..." and is disabled');
  });
});
