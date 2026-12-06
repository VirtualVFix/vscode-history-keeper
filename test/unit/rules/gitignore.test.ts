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

// HK-18: whether the root `.gitignore` ignores the `.history` folder at the project root is decided the way git decides
// it, wildcards included. Each expectation below was checked against `git ls-files -o -i --directory` and
// `git check-ignore`; the tests themselves don't run git. Case: a `!` line takes the folder back whatever its case, as git
// does with core.ignorecase on (the default for repos made on macOS and Windows), while a line that ignores must match
// the case, as git does with core.ignorecase off. So the check never misses a taking-back line: an extra `.history/` line
// is harmless, a missing one leaves the history trackable.
describe('withHistoryIgnored: wildcard patterns decide like git (HK-18)', () => {
  // Each of these takes the root `.history` folder back after an earlier literal `.history/`.
  const wildcardNegations = ['!.hist*', '!*', '!**/.history', '!.h?story/', '![.]history', '!*.history', '!/.h*', '!**', '!.h*y', '!.hist[!x]ry'];

  for (const negation of wildcardNegations) {
    it(`HK-18: appends .history/ at the end when a later ${negation} takes the folder back, keeping every line in order`, () => {
      const content = `node_modules/\n.history/\nout/\n${negation}\ndist/\n`;
      assert.equal(withHistoryIgnored(content), `${content}.history/\n`);
    });

    it(`HK-18: gives undefined when applied again to its own result after ${negation}`, () => {
      const once = withHistoryIgnored(`node_modules/\n.history/\nout/\n${negation}\ndist/\n`);
      assert.ok(once !== undefined, `the first application did not append .history/ after ${negation}`);
      assert.equal(withHistoryIgnored(once), undefined);
    });
  }

  it('HK-18: appends .history/ with CRLF when a CRLF file takes the folder back with a wildcard', () => {
    assert.equal(withHistoryIgnored('.history/\r\n!.h*\r\nout/\r\n'), '.history/\r\n!.h*\r\nout/\r\n.history/\r\n');
  });

  it('HK-18: appends .history/ when a wildcard taking-back line is the last one without a newline', () => {
    assert.equal(withHistoryIgnored('.history/\n!.hist*'), '.history/\n!.hist*\n.history/\n');
  });

  it('HK-18: appends .history/ when a wildcard taking-back line has trailing spaces, which git drops', () => {
    assert.equal(withHistoryIgnored('.history/\n!.hist*  \n'), '.history/\n!.hist*  \n.history/\n');
  });

  it('HK-18: appends .history/ when a wildcard exclusion is taken back by the same wildcard', () => {
    assert.equal(withHistoryIgnored('.h*/\n!.h*/\n'), '.h*/\n!.h*/\n.history/\n');
  });

  it('HK-18: gives undefined when a wildcard exclusion comes after a literal taking-back line', () => {
    assert.equal(withHistoryIgnored('!.history/\n.hist*/\n'), undefined);
  });

  it('HK-18: gives undefined when a literal exclusion comes after a wildcard taking-back line', () => {
    assert.equal(withHistoryIgnored('!.hist*\n.history/\n'), undefined);
  });

  it('HK-18: gives undefined when * comes after a wildcard taking-back line', () => {
    assert.equal(withHistoryIgnored('!.hist*\n*\n'), undefined);
  });

  it('HK-18: gives undefined for an exclusion, a taking-back line, then a wildcard exclusion', () => {
    assert.equal(withHistoryIgnored('.history/\n!.history\n.h*\n'), undefined);
  });

  // Negations that name something else than the root folder itself: the earlier literal exclusion stays in force.
  for (const negation of ['!src/.history', '!.history/**', '!.history/keep.txt', '!/sub/.history/', '!.history/*', '!*/.history']) {
    it(`HK-18: gives undefined when ${negation}, which does not match the root folder itself, follows .history/`, () => {
      assert.equal(withHistoryIgnored(`.history/\n${negation}\n`), undefined);
    });
  }

  it('HK-18: does not count #!.history, which is a comment, as taking the folder back', () => {
    assert.equal(withHistoryIgnored('.history/\n#!.history\n'), undefined);
  });

  it('HK-18: does not count \\!.history, a literal name that starts with !, as taking the folder back', () => {
    assert.equal(withHistoryIgnored('.history/\n\\!.history\n'), undefined);
  });

  // Wildcard exclusions alone already ignore the folder.
  for (const exclusion of ['.h*/', '*', '**', '.hist*', '?history/', '/.h*/', '**/.h*/', '.hist[aeiou]ry']) {
    it(`HK-18: gives undefined when the wildcard line ${exclusion} alone already ignores .history`, () => {
      assert.equal(withHistoryIgnored(`node_modules/\n${exclusion}\n`), undefined);
    });
  }

  // Lines that look close but don't match the root `.history` folder: the folder is not ignored yet.
  for (const line of ['*/.history', 'x/.h*', 'a/**/.history', '.hist[!o]ry', '\\#.history']) {
    it(`HK-18: appends .history/ when the only line is ${line}, which does not match the root folder`, () => {
      assert.equal(withHistoryIgnored(`${line}\n`), `${line}\n.history/\n`);
    });
  }

  it('HK-18: appends .history/ when the line has a trailing space escaped with a backslash, which stays part of the name', () => {
    assert.equal(withHistoryIgnored('.history\\ \n'), '.history\\ \n.history/\n');
  });
});

// HK-18: a range that runs backwards inside a bracket set, such as `z-a`, drops only that range, as git's wildmatch does.
// Its start character and the other members of the set still count. Checked with `git check-ignore -v -n --no-index`.
describe('withHistoryIgnored: a backwards range drops only itself from a bracket set (HK-18)', () => {
  it('HK-18: appends .history/ after !.histor[y-a], whose backwards range still leaves y in the set', () => {
    assert.equal(withHistoryIgnored('.history/\n!.histor[y-a]\n'), '.history/\n!.histor[y-a]\n.history/\n');
  });

  it('HK-18: appends .history/ after ![.z-a]history, whose dot still counts next to the backwards range', () => {
    assert.equal(withHistoryIgnored('.history/\n![.z-a]history\n'), '.history/\n![.z-a]history\n.history/\n');
  });

  it('HK-18: appends .history/ after ![!z-a]history, whose negated set holds only z and so matches the dot', () => {
    assert.equal(withHistoryIgnored('.history/\n![!z-a]history\n'), '.history/\n![!z-a]history\n.history/\n');
  });

  it('HK-18: gives undefined after !.histor[z-a], whose set holds only z, which does not match y', () => {
    assert.equal(withHistoryIgnored('.history/\n!.histor[z-a]\n'), undefined);
  });
});

// HK-18: git with core.ignorecase on takes the folder back for a `!` line in another case, so such a line counts. A line
// that ignores keeps its case: it only counts when the case matches.
describe('withHistoryIgnored: a taking-back line matches the folder in any case (HK-18)', () => {
  for (const negation of ['!.HISTORY', '!.History/']) {
    it(`HK-18: appends .history/ after ${negation}, which takes the folder back when git ignores case`, () => {
      assert.equal(withHistoryIgnored(`.history/\n${negation}\n`), `.history/\n${negation}\n.history/\n`);
    });

    it(`HK-18: gives undefined when applied again to its own result after ${negation}`, () => {
      const once = withHistoryIgnored(`.history/\n${negation}\n`);
      assert.ok(once !== undefined, `the first application did not append .history/ after ${negation}`);
      assert.equal(withHistoryIgnored(once), undefined);
    });
  }

  it('HK-18: appends .history/ when the only line is .HISTORY/, since a line that ignores keeps its case', () => {
    assert.equal(withHistoryIgnored('.HISTORY/\n'), '.HISTORY/\n.history/\n');
  });
});
