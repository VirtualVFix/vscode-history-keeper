// withHistoryIgnored adds `.history/` to `.gitignore` text, unless a line already ignores `.history`.
import * as assert from 'node:assert/strict';
import { HISTORY_EXCLUDE_GLOB, HISTORY_IGNORE_LINE, withHistoryIgnored } from '../../../src/core/rules/gitignore';

describe('withHistoryIgnored', () => {
  it('uses .history/ as the line and **/.history/** as the exclude glob', () => {
    assert.equal(HISTORY_IGNORE_LINE, '.history/');
    assert.equal(HISTORY_EXCLUDE_GLOB, '**/.history/**');
  });

  it('gives a new file with only the line when the file is missing', () => {
    assert.equal(withHistoryIgnored(undefined), '.history/\n');
  });

  it('gives only the line for an empty file', () => {
    assert.equal(withHistoryIgnored(''), '.history/\n');
  });

  it('appends the line to text that ends with a newline', () => {
    assert.equal(withHistoryIgnored('node_modules/\nout/\n'), 'node_modules/\nout/\n.history/\n');
  });

  it('adds a newline first when the text lacks a final one', () => {
    assert.equal(withHistoryIgnored('node_modules/\nout/'), 'node_modules/\nout/\n.history/\n');
  });

  it('keeps CRLF line endings when the file uses them', () => {
    assert.equal(withHistoryIgnored('node_modules/\r\nout/\r\n'), 'node_modules/\r\nout/\r\n.history/\r\n');
  });

  it('adds a CRLF first when a CRLF file lacks a final line ending', () => {
    assert.equal(withHistoryIgnored('node_modules/\r\nout/'), 'node_modules/\r\nout/\r\n.history/\r\n');
  });

  for (const line of ['.history', '.history/', '/.history', '/.history/', '**/.history', '**/.history/']) {
    it(`gives undefined when the line ${line} already ignores .history`, () => {
      assert.equal(withHistoryIgnored(`node_modules/\n${line}\nout/\n`), undefined);
    });
  }

  // Git drops trailing spaces of a pattern but keeps leading ones, and only spaces: a tab stays part of the pattern.
  it('gives undefined when the ignoring line has trailing spaces', () => {
    assert.equal(withHistoryIgnored('node_modules/\n.history/  \n'), undefined);
  });

  it('gives undefined when the ignoring line without a slash has trailing spaces and no final newline', () => {
    assert.equal(withHistoryIgnored('node_modules/\n.history   '), undefined);
  });

  it('does not count a line with leading spaces, which git keeps as part of the pattern', () => {
    assert.equal(withHistoryIgnored('node_modules/\n  .history/\n'), 'node_modules/\n  .history/\n.history/\n');
  });

  it('does not count a line with spaces on both sides', () => {
    assert.equal(withHistoryIgnored('node_modules/\n  .history/  \n'), 'node_modules/\n  .history/  \n.history/\n');
  });

  it('does not count a line with a leading tab', () => {
    assert.equal(withHistoryIgnored('node_modules/\n\t.history/\n'), 'node_modules/\n\t.history/\n.history/\n');
  });

  it('does not count a line with a trailing tab, which git keeps as part of the pattern', () => {
    assert.equal(withHistoryIgnored('node_modules/\n.history/\t\n'), 'node_modules/\n.history/\t\n.history/\n');
  });

  it('gives undefined when the ignoring line is the last one without a newline', () => {
    assert.equal(withHistoryIgnored('node_modules/\n.history'), undefined);
  });

  it('gives undefined when the ignoring line is in a CRLF file', () => {
    assert.equal(withHistoryIgnored('node_modules/\r\n.history/\r\nout/\r\n'), undefined);
  });

  it('does not count a commented line', () => {
    assert.equal(withHistoryIgnored('# .history\n'), '# .history\n.history/\n');
  });

  it('does not count a line that only starts with .history', () => {
    assert.equal(withHistoryIgnored('.history-old\n'), '.history-old\n.history/\n');
  });

  it('does not count a .history line under another folder', () => {
    assert.equal(withHistoryIgnored('src/.history/\n'), 'src/.history/\n.history/\n');
  });
});

describe('withHistoryIgnored: the last matching rule decides', () => {
  for (const negation of ['!.history/', '!/.history', '!.history', '!/.history/', '!**/.history', '!**/.history/']) {
    it(`appends .history/ when a later ${negation} takes back an earlier .history/, keeping every line in order`, () => {
      const content = `node_modules/\n.history/\nout/\n${negation}\ndist/\n`;
      assert.equal(withHistoryIgnored(content), `${content}.history/\n`);
    });
  }

  it('appends .history/ with CRLF when a CRLF file takes back an earlier exclusion', () => {
    assert.equal(withHistoryIgnored('.history/\r\n!.history/\r\nout/\r\n'), '.history/\r\n!.history/\r\nout/\r\n.history/\r\n');
  });

  it('adds a line ending first when the taking-back line is the last one without a newline', () => {
    assert.equal(withHistoryIgnored('.history/\n!.history'), '.history/\n!.history\n.history/\n');
  });

  it('appends .history/ when the taking-back line has trailing spaces', () => {
    assert.equal(withHistoryIgnored('.history/\n!.history/  \n'), '.history/\n!.history/  \n.history/\n');
  });

  it('does not count a taking-back line with leading spaces, which git reads as another pattern', () => {
    assert.equal(withHistoryIgnored('.history/\n  !.history/\n'), undefined);
  });

  it('does not count a taking-back line with spaces on both sides', () => {
    assert.equal(withHistoryIgnored('.history/\n  !.history/  \n'), undefined);
  });

  it('appends .history/ when the file only takes .history back and never ignores it', () => {
    assert.equal(withHistoryIgnored('!.history/\n'), '!.history/\n.history/\n');
  });

  it('gives undefined when an exclusion after a taking-back line is already the last rule', () => {
    assert.equal(withHistoryIgnored('!.history/\nnode_modules/\n.history/\n'), undefined);
  });

  it('gives undefined for an exclusion, a taking-back line, then another exclusion', () => {
    assert.equal(withHistoryIgnored('.history/\n!.history/\n/.history\n'), undefined);
  });

  it('gives undefined when applied to its own output, so applying it again changes nothing', () => {
    const once = withHistoryIgnored('.history/\n!.history/\n');
    assert.ok(once !== undefined, 'the first application changed nothing');
    assert.equal(withHistoryIgnored(once), undefined);
  });

  it('gives undefined when applied to its own output for a CRLF file without a final line ending', () => {
    const once = withHistoryIgnored('.history/\r\n!.history');
    assert.ok(once !== undefined, 'the first application changed nothing');
    assert.equal(withHistoryIgnored(once), undefined);
  });

  it('ignores a commented taking-back line', () => {
    assert.equal(withHistoryIgnored('.history/\n# !.history/\n'), undefined);
  });

  it('ignores blank lines after the exclusion', () => {
    assert.equal(withHistoryIgnored('.history/\n\n   \n'), undefined);
  });

  it('does not count a taking-back line for another folder', () => {
    assert.equal(withHistoryIgnored('.history/\n!src/.history/\n'), undefined);
  });

  it('does not count a taking-back line for a name that only starts with .history', () => {
    assert.equal(withHistoryIgnored('.history/\n!.history-old\n'), undefined);
  });
});
