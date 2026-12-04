// ExpectedWrites tells the disk watcher which changes VS Code or History Keeper made in the last 2 s.
import * as assert from 'node:assert/strict';
import { EXPECTED_WRITE_MS, ExpectedWrites } from '../../../src/core/rules/expectedWrites';

describe('ExpectedWrites', () => {
  it('defaults to a 2 s window', () => {
    assert.equal(EXPECTED_WRITE_MS, 2000);
  });

  it('explains nothing before any write is expected', () => {
    assert.equal(new ExpectedWrites().explains('/p/a.ts', 1000), false);
  });

  it('explains a change of the same path within 2 s after expect', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 1000);
    assert.equal(writes.explains('/p/a.ts', 1000), true);
    assert.equal(writes.explains('/p/a.ts', 2999), true);
  });

  it('does not explain a change more than 2 s after expect', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 1000);
    assert.equal(writes.explains('/p/a.ts', 3001), false);
  });

  it('explains several change events for one write', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 1000);
    assert.equal(writes.explains('/p/a.ts', 1100), true);
    assert.equal(writes.explains('/p/a.ts', 1200), true);
  });

  it('does not explain a change of another path', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 1000);
    assert.equal(writes.explains('/p/b.ts', 1100), false);
  });

  it('compares paths as given, so a different case is another path', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 1000);
    assert.equal(writes.explains('/p/A.ts', 1100), false);
  });

  it('extends the window when the same path is expected again', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 0);
    writes.expect('/p/a.ts', 1500);
    assert.equal(writes.explains('/p/a.ts', 3000), true);
    assert.equal(writes.explains('/p/a.ts', 3501), false);
  });

  it('keeps the window of each path apart', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 0);
    writes.expect('/p/b.ts', 1500);
    assert.equal(writes.explains('/p/a.ts', 2500), false);
    assert.equal(writes.explains('/p/b.ts', 2500), true);
  });

  it('uses the window it was given', () => {
    const writes = new ExpectedWrites(500);
    writes.expect('/p/a.ts', 1000);
    assert.equal(writes.explains('/p/a.ts', 1499), true);
    assert.equal(writes.explains('/p/a.ts', 1501), false);
  });

  it('explains only the path itself after expect, not paths under it', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/src', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 1100), false);
  });
});

describe('ExpectedWrites.expectUnder', () => {
  it('explains a file directly under the marked folder', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 1100), true);
  });

  it('explains a file deep under the marked folder', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/src/core/rules/a.ts', 1100), true);
  });

  it('explains the marked folder itself', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/src', 1100), true);
  });

  it('explains a file path marked with expectUnder', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src/a.ts', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 1100), true);
  });

  it('does not explain a sibling whose name starts with the folder name', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/a/b', 1000);
    assert.equal(writes.explains('/a/bc', 1100), false);
    assert.equal(writes.explains('/a/bc/d.ts', 1100), false);
  });

  it('does not explain the parent of the marked folder', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p', 1100), false);
    assert.equal(writes.explains('/p/other.ts', 1100), false);
  });

  it('explains Windows paths under a folder marked with backslashes', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('C:\\p\\src', 1000);
    assert.equal(writes.explains('C:\\p\\src\\a.ts', 1100), true);
    assert.equal(writes.explains('C:\\p\\src\\core\\b.ts', 1100), true);
  });

  it('does not explain a Windows sibling whose name starts with the folder name', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('C:\\p\\src', 1000);
    assert.equal(writes.explains('C:\\p\\srcx\\a.ts', 1100), false);
  });

  it('treats a folder with a trailing slash like the folder without it', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src/', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 1100), true);
    assert.equal(writes.explains('/p/src', 1100), true);
    assert.equal(writes.explains('/p/srcx/a.ts', 1100), false);
  });

  it('treats a folder with a trailing backslash like the folder without it', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('C:\\p\\src\\', 1000);
    assert.equal(writes.explains('C:\\p\\src\\a.ts', 1100), true);
    assert.equal(writes.explains('C:\\p\\src', 1100), true);
    assert.equal(writes.explains('C:\\p\\srcx\\a.ts', 1100), false);
  });

  it('explains paths under the folder up to the end of the window', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 3000), true);
  });

  it('stops explaining paths under the folder after the window', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 3001), false);
    assert.equal(writes.explains('/p/src', 3001), false);
  });

  it('uses the window it was given for folders', () => {
    const writes = new ExpectedWrites(500);
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/src/a.ts', 1499), true);
    assert.equal(writes.explains('/p/src/a.ts', 1501), false);
  });

  it('extends the window when the same folder is marked again', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 0);
    writes.expectUnder('/p/src', 1500);
    assert.equal(writes.explains('/p/src/a.ts', 3000), true);
    assert.equal(writes.explains('/p/src/a.ts', 3501), false);
  });

  it('keeps explaining a fresh folder after a stale one was dropped', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/old', 0);
    writes.expectUnder('/p/new', 5000);
    assert.equal(writes.explains('/p/old/a.ts', 5100), false);
    assert.equal(writes.explains('/p/new/a.ts', 5100), true);
  });

  it('keeps files marked with expect working next to marked folders', () => {
    const writes = new ExpectedWrites();
    writes.expect('/p/a.ts', 1000);
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/a.ts', 1100), true);
    assert.equal(writes.explains('/p/src/b.ts', 1100), true);
    assert.equal(writes.explains('/p/c.ts', 1100), false);
  });

  it('compares folder paths as given, so a different case is another folder', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/src', 1000);
    assert.equal(writes.explains('/p/Src/a.ts', 1100), false);
  });

  it('explains every path when the root folder is marked', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/', 1000);
    assert.equal(writes.explains('/a.ts', 1100), true);
    assert.equal(writes.explains('/p/src/a.ts', 1100), true);
  });

  it('explains paths on a Windows drive when the drive root is marked', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('C:\\', 1000);
    assert.equal(writes.explains('C:\\p\\a.ts', 1100), true);
    assert.equal(writes.explains('D:\\p\\a.ts', 1100), false);
  });

  it('explains paths under a folder with non-ASCII letters and spaces', () => {
    const writes = new ExpectedWrites();
    writes.expectUnder('/p/заметки и café', 1000);
    assert.equal(writes.explains('/p/заметки и café/ünï.md', 1100), true);
  });
});
