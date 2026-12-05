// The writing rules every doc shares (no em or en dash, none of the banned words, no other product),
// links that lead to real files, and the product guard over every text file of the repository.
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { bannedWords, brokenRelativeLinks, emDashLines, enDashLines, otherExtensionsAndAgents, otherProducts, readDoc, repoRoot, repoTextFiles } from './docText';

/** The docs the plugin ships or keeps for its users and maintainers. */
const DOCS: readonly string[] = ['README.md', 'CHANGELOG.md', 'docs/agents-history-keeper.md', 'docs/release-history-keeper.md'];

describe('doc style', () => {
  for (const doc of DOCS) {
    describe(doc, () => {
      it('has no em dash', () => {
        assert.deepEqual(emDashLines(readDoc(doc)), []);
      });

      it('has no en dash', () => {
        assert.deepEqual(enDashLines(readDoc(doc)), []);
      });

      it('uses none of the banned words', () => {
        assert.deepEqual(bannedWords(readDoc(doc)), []);
      });

      it('names no other extension, product or build tool', () => {
        assert.deepEqual(otherProducts(readDoc(doc)), []);
      });

      it('links only to files that exist', () => {
        assert.deepEqual(brokenRelativeLinks(doc), []);
      });
    });
  }

  it('names no other extension or agent product in any text file of the repository', () => {
    const found = repoTextFiles().flatMap((file) => {
      const names = otherExtensionsAndAgents(readFileSync(path.join(repoRoot(), file), 'utf8'));
      return names.length > 0 ? [`${file}: ${[...new Set(names)].join(', ')}`] : [];
    });
    assert.deepEqual(found, []);
  });
});
