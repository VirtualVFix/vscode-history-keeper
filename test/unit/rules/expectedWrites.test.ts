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
});
