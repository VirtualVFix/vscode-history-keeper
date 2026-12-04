// The History view's filters: the stored value, the Specific File pattern and the view's description.
import * as assert from 'node:assert/strict';
import { filterDescription, parseStoredFilter, patternMatcher, relativeToProject } from '../../../src/core/tree/filters';

describe('parseStoredFilter', () => {
  it('keeps Current File', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'currentFile' }), { kind: 'currentFile' });
  });

  it('keeps All', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'all' }), { kind: 'all' });
  });

  it('keeps Specific File with its pattern', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'specificFile', pattern: 'src/**/*.ts' }), {
      kind: 'specificFile',
      pattern: 'src/**/*.ts',
    });
  });

  it('keeps a unicode pattern as it is', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'specificFile', pattern: 'заметки-ü.md' }), {
      kind: 'specificFile',
      pattern: 'заметки-ü.md',
    });
  });

  it('keeps Deleted Files', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'deletedFiles' }), { kind: 'deletedFiles' });
  });

  it('gives Current File for Specific File without a pattern', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'specificFile' }), { kind: 'currentFile' });
  });

  it('gives Current File for Specific File with a number as pattern', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'specificFile', pattern: 42 }), { kind: 'currentFile' });
  });

  it('gives Current File for Specific File with null as pattern', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'specificFile', pattern: null }), { kind: 'currentFile' });
  });

  it('gives Current File for an unknown kind', () => {
    assert.deepEqual(parseStoredFilter({ kind: 'everything' }), { kind: 'currentFile' });
  });

  it('gives Current File for a kind that is not a string', () => {
    assert.deepEqual(parseStoredFilter({ kind: 1 }), { kind: 'currentFile' });
  });

  it('gives Current File for an object without a kind', () => {
    assert.deepEqual(parseStoredFilter({ pattern: '*.ts' }), { kind: 'currentFile' });
  });

  it('gives Current File for a string', () => {
    assert.deepEqual(parseStoredFilter('garbage'), { kind: 'currentFile' });
  });

  it('gives Current File for a number', () => {
    assert.deepEqual(parseStoredFilter(7), { kind: 'currentFile' });
  });

  it('gives Current File for null', () => {
    assert.deepEqual(parseStoredFilter(null), { kind: 'currentFile' });
  });

  it('gives Current File for an array', () => {
    assert.deepEqual(parseStoredFilter([{ kind: 'all' }]), { kind: 'currentFile' });
  });

  it('gives Current File for undefined', () => {
    assert.deepEqual(parseStoredFilter(undefined), { kind: 'currentFile' });
  });
});

describe('relativeToProject', () => {
  it('gives the path inside the project', () => {
    assert.equal(relativeToProject('/w/alpha', '/w/alpha/src/main.ts'), 'src/main.ts');
  });

  it('gives a deeply nested path with forward slashes', () => {
    assert.equal(relativeToProject('/w/alpha', '/w/alpha/src/core/tree/model.ts'), 'src/core/tree/model.ts');
  });

  it('gives the base name of a file at the project root', () => {
    assert.equal(relativeToProject('/w/alpha', '/w/alpha/README.md'), 'README.md');
  });

  it('keeps unicode and spaces in names', () => {
    assert.equal(relativeToProject('/w/alpha', '/w/alpha/docs/my notes/заметки.md'), 'docs/my notes/заметки.md');
  });
});

describe('patternMatcher', () => {
  describe('plain text', () => {
    it('matches a path that contains it', () => {
      assert.equal(patternMatcher('main')('src/main.ts'), true);
    });

    it('ignores case in the path', () => {
      assert.equal(patternMatcher('main')('src/Main.ts'), true);
    });

    it('ignores case in the pattern', () => {
      assert.equal(patternMatcher('MAIN')('src/main.ts'), true);
    });

    it('matches text in a folder name', () => {
      assert.equal(patternMatcher('core')('src/core/tree/model.ts'), true);
    });

    it('matches text with a slash across folders', () => {
      assert.equal(patternMatcher('src/ma')('src/main.ts'), true);
    });

    it('does not match a path without it', () => {
      assert.equal(patternMatcher('main')('src/other.ts'), false);
    });

    it('matches unicode text', () => {
      assert.equal(patternMatcher('заметки')('docs/заметки.md'), true);
    });

    it('ignores leading and trailing spaces', () => {
      assert.equal(patternMatcher('  main  ')('src/main.ts'), true);
    });

    it('matches a path typed with backslashes', () => {
      assert.equal(patternMatcher('src\\main.ts')('src/main.ts'), true);
    });

    it('matches part of a path typed with backslashes', () => {
      assert.equal(patternMatcher('core\\tree')('src/core/tree/model.ts'), true);
    });

    it('does not match a backslash path in another folder', () => {
      assert.equal(patternMatcher('lib\\main.ts')('src/main.ts'), false);
    });

    it('treats a dot as plain text', () => {
      assert.equal(patternMatcher('.ts')('src/main.ts'), true);
      assert.equal(patternMatcher('.ts')('src/maints'), false);
    });
  });

  describe('globs without a slash', () => {
    it('match a base name at the project root', () => {
      assert.equal(patternMatcher('*.ts')('main.ts'), true);
    });

    it('match a base name in nested folders', () => {
      assert.equal(patternMatcher('*.ts')('src/core/tree/model.ts'), true);
    });

    it('do not match another extension', () => {
      assert.equal(patternMatcher('*.ts')('src/main.tsx'), false);
    });

    it('do not match a folder name only', () => {
      assert.equal(patternMatcher('*.ts')('src.ts/readme.md'), false);
    });

    it('match dotfiles', () => {
      assert.equal(patternMatcher('.env*')('.env'), true);
      assert.equal(patternMatcher('.env*')('.env.local'), true);
    });

    it('match dotfiles in nested folders', () => {
      assert.equal(patternMatcher('.env*')('config/.env.production'), true);
    });

    it('match dotfiles with a star', () => {
      assert.equal(patternMatcher('*')('.gitignore'), true);
    });

    it('match braces', () => {
      const matches = patternMatcher('*.{ts,js}');
      assert.equal(matches('src/a.ts'), true);
      assert.equal(matches('src/b.js'), true);
      assert.equal(matches('src/c.md'), false);
    });

    it('match a question mark as one character', () => {
      const matches = patternMatcher('a?.ts');
      assert.equal(matches('src/ab.ts'), true);
      assert.equal(matches('src/abc.ts'), false);
    });

    it('match a character class', () => {
      const matches = patternMatcher('[ab].ts');
      assert.equal(matches('lib/a.ts'), true);
      assert.equal(matches('lib/c.ts'), false);
    });

    it('ignore leading and trailing spaces', () => {
      assert.equal(patternMatcher('  *.ts ')('src/main.ts'), true);
    });
  });

  describe('globs with a slash', () => {
    it('match the full relative path', () => {
      assert.equal(patternMatcher('src/**/*.ts')('src/core/tree/model.ts'), true);
    });

    it('match a file right in the first folder', () => {
      assert.equal(patternMatcher('src/**/*.ts')('src/main.ts'), true);
    });

    it('do not match a file in another folder', () => {
      assert.equal(patternMatcher('src/**/*.ts')('lib/main.ts'), false);
    });

    it('do not match by base name alone', () => {
      assert.equal(patternMatcher('src/*.ts')('main.ts'), false);
    });

    it('do not match deeper folders with a single star', () => {
      assert.equal(patternMatcher('src/*.ts')('src/core/main.ts'), false);
    });

    it('match dotfiles inside the path', () => {
      assert.equal(patternMatcher('config/**/*')('config/.hidden/.env'), true);
    });
  });

  describe('empty patterns', () => {
    it('match nothing when empty', () => {
      const matches = patternMatcher('');
      assert.equal(matches('src/main.ts'), false);
      assert.equal(matches('a'), false);
    });

    it('match nothing when only spaces', () => {
      assert.equal(patternMatcher('   ')('src/main.ts'), false);
    });

    it('match nothing when only a tab and a newline', () => {
      assert.equal(patternMatcher('\t\n')('src/main.ts'), false);
    });
  });
});

describe('filterDescription', () => {
  it('shows the file name under Current File', () => {
    assert.equal(filterDescription({ kind: 'currentFile' }, 'main.ts'), 'main.ts');
  });

  it('shows nothing under Current File without a file', () => {
    assert.equal(filterDescription({ kind: 'currentFile' }, undefined), undefined);
  });

  it('says All files under All', () => {
    assert.equal(filterDescription({ kind: 'all' }, 'main.ts'), 'All files');
  });

  it('names the pattern under Specific File', () => {
    assert.equal(filterDescription({ kind: 'specificFile', pattern: '*.ts' }, 'main.ts'), 'Files matching *.ts');
  });

  it('says Deleted files under Deleted Files', () => {
    assert.equal(filterDescription({ kind: 'deletedFiles' }, undefined), 'Deleted files');
  });
});
