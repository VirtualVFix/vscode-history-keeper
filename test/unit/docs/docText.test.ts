// The doc helpers themselves: the product guards still catch what they are for after decoding, and the
// table and link readers parse what the doc tests rely on.
import * as assert from 'node:assert/strict';
import { codeSpans, docLinks, docTables, githubSlug, headingSlugs, otherExtensionsAndAgents, otherProducts, unquoteCell } from './docText';

/** A name from the guard's list, decoded here so the repo text holds none. */
function decoded(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf8');
}

describe('doc helpers (test/unit/docs/docText.ts)', () => {
  describe('otherProducts', () => {
    it('finds a product name and an extension author in a text', () => {
      const tool = decoded('Q29waWxvdA==');
      const author = decoded('YWxlZnJhZ25hbmk=');
      assert.deepEqual(otherProducts(`Ask ${tool} to read the list, as ${author}.bookmarks did.`).sort(), [tool, author].sort());
    });

    it('finds the extension History Keeper replaces, by its id and by its author', () => {
      const id = decoded('bG9jYWwtaGlzdG9yeQ==');
      const author = decoded('emFiZWw=');
      assert.deepEqual(otherProducts(`Like ${author}-xyz/${id} does.`).sort(), [author, id].sort());
    });

    it('finds a build tool in a doc', () => {
      const tool = decoded('ZXNidWlsZA==');
      assert.deepEqual(otherProducts(`The ${tool} bundle.`), [tool]);
    });

    it('finds nothing in a text that names only our own plugins and platforms', () => {
      assert.deepEqual(
        otherProducts('History Keeper keeps .history in VS Code and on GitHub, next to Task Bar and Bookmark Hub. Write CLAUDE.md and AGENTS.md.'),
        [],
      );
    });
  });

  describe('otherExtensionsAndAgents', () => {
    it('finds an agent product in any file', () => {
      const agent = decoded('Q29kZXg=');
      assert.deepEqual(otherExtensionsAndAgents(`// written for ${agent}`), [agent]);
    });

    it('leaves the build tool the repo uses alone', () => {
      assert.deepEqual(otherExtensionsAndAgents(`node ${decoded('ZXNidWlsZA==')}.js`), []);
    });
  });

  describe('docTables', () => {
    it('reads the header and the rows of a table, with an escaped pipe kept inside its cell', () => {
      const tables = docTables('Intro.\n\n| A | B |\n|---|---|\n| `x` | `a \\| b` |\n| y | z |\n\nAfter.');
      assert.deepEqual(tables, [{ header: ['A', 'B'], rows: [['`x`', '`a \\| b`'], ['y', 'z']] }]);
    });

    it('skips a table inside a code block', () => {
      assert.deepEqual(docTables('```md\n| A |\n|---|\n| x |\n```'), []);
    });
  });

  describe('codeSpans and unquoteCell', () => {
    it('unescapes a pipe in a code span', () => {
      assert.deepEqual(codeSpans('`a \\| b` and `c`'), ['a | b', 'c']);
    });

    it('takes the backticks off a cell that is one code span, and leaves other cells as written', () => {
      assert.deepEqual([unquoteCell('`30`'), unquoteCell('30'), unquoteCell('`a` or `b`')], ['30', '30', '`a` or `b`']);
    });
  });

  describe('githubSlug and headingSlugs', () => {
    it('drops the dot of .history and keeps the words', () => {
      assert.equal(githubSlug('Keeping .history out of git and search'), 'keeping-history-out-of-git-and-search');
    });

    it('drops the apostrophe and keeps the hyphen', () => {
      assert.equal(githubSlug("VS Code's built-in history"), 'vs-codes-built-in-history');
    });

    it('numbers a repeated heading -1, -2', () => {
      assert.deepEqual(headingSlugs(['Limits', 'Notes', 'Limits', 'Limits']), ['limits', 'notes', 'limits-1', 'limits-2']);
    });
  });

  describe('docLinks', () => {
    it('finds links and images outside code, without titles and angle brackets', () => {
      const text = '[a](docs/a.md) ![b](<docs/b c.png> "B")\n`[c](no.md)`\n```\n[d](no.md)\n```';
      assert.deepEqual(
        docLinks(text).map((link) => link.target),
        ['docs/a.md', 'docs/b c.png'],
      );
    });
  });
});
