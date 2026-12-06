// The mapping from VS Code's `FileType` bits to what storage sees, without VS Code: the bit values are passed in.
import * as assert from 'node:assert/strict';
import { listedEntryType, statEntryType, type FileTypeBits } from '../../../src/core/storage/fileTypes';

const BITS: FileTypeBits = { File: 1, Directory: 2, SymbolicLink: 64 };

describe('statEntryType', () => {
  it('sees a file', () => {
    assert.equal(statEntryType(BITS.File, BITS), 'file');
  });

  it('sees a folder', () => {
    assert.equal(statEntryType(BITS.Directory, BITS), 'directory');
  });

  it('sees a link to a file as a file and a link to a folder as a folder', () => {
    assert.equal(statEntryType(BITS.File | BITS.SymbolicLink, BITS), 'file');
    assert.equal(statEntryType(BITS.Directory | BITS.SymbolicLink, BITS), 'directory');
  });

  it('sees nothing at a link whose target is missing, as a stat on disk does', () => {
    assert.equal(statEntryType(BITS.SymbolicLink, BITS), undefined);
  });

  it('sees nothing at an unknown type', () => {
    assert.equal(statEntryType(0, BITS), undefined);
  });
});

describe('listedEntryType', () => {
  it('lists a file and a folder as they stat', () => {
    assert.equal(listedEntryType(BITS.File, BITS), 'file');
    assert.equal(listedEntryType(BITS.Directory, BITS), 'directory');
  });

  it('lists a link to a file as a fileLink, so it is never taken for a version and never read through', () => {
    assert.equal(listedEntryType(BITS.File | BITS.SymbolicLink, BITS), 'fileLink');
  });

  it('lists a link to a folder as a symlink', () => {
    assert.equal(listedEntryType(BITS.Directory | BITS.SymbolicLink, BITS), 'symlink');
  });

  it('lists a link whose target is missing as a symlink, so moves rename it and walks leave it alone', () => {
    assert.equal(listedEntryType(BITS.SymbolicLink, BITS), 'symlink');
  });
});
