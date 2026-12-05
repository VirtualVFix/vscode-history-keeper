// Keeps CHANGELOG.md ready for the first release: the release script turns `## Unreleased` into 0.1.0,
// so that section must be on top and hold the notes, with no version section yet.
import * as assert from 'node:assert/strict';
import { headingTexts, proseBlocks, readDoc, sectionText } from './docText';

/** The CHANGELOG's text, read fresh for each caller. */
function changelog(): string {
  return readDoc('CHANGELOG.md');
}

describe('CHANGELOG (CHANGELOG.md)', () => {
  it('starts with # Changelog', () => {
    assert.equal(changelog().split('\n')[0], '# Changelog');
  });

  it('has ## Unreleased as its first section after Links', () => {
    assert.equal(headingTexts(changelog(), 2).filter((name) => name !== 'Links')[0], 'Unreleased');
  });

  it('lists the changes of the first release under ## Unreleased', () => {
    const items = proseBlocks(sectionText(changelog(), 'Unreleased')).filter((block) => /^[-*] \S/.test(block));
    assert.ok(items.length > 0, '## Unreleased has no list items');
  });

  it('has no version section yet', () => {
    assert.deepEqual(
      headingTexts(changelog(), 2).filter((name) => /^\[?v?\d+\.\d+\.\d+/.test(name)),
      [],
    );
  });
});
