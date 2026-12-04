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

  it('gives undefined when the ignoring line has spaces around it', () => {
    assert.equal(withHistoryIgnored('node_modules/\n  .history/  \n'), undefined);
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
