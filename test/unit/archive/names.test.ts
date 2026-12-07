// Entry name checks (raw bytes on read, strings on write), the printable form of a raw name, archive file names with
// their parts, and the names of an archive's lock, staged lock, temp and damaged copies and how leftovers are told apart.
import * as assert from 'node:assert/strict';
import {
  archiveFileName,
  checkEntryName,
  checkNewName,
  damagedPathOf,
  escapeName,
  leftoverOf,
  lockPathOf,
  MAX_ENTRY_DEPTH,
  MAX_NAME_BYTES,
  parseArchiveFileName,
  stagedLockPath,
  tempPathOf,
} from '../../../src/core/archive/names';
import type { NameCheck, NameProblem } from '../../../src/core/archive/names';
import { utf8 } from './zipBytes';

const TOKEN = '0123456789abcdef';

/** A name with this many folder levels above the file. */
function nameWithLevels(levels: number): string {
  return `${'d/'.repeat(levels)}f.txt`;
}

function assertAccepted(check: NameCheck, name: string): void {
  assert.deepEqual(check, { ok: true, name });
}

function assertRefused(check: NameCheck, problem: NameProblem): void {
  assert.deepEqual(check, { ok: false, problem });
}

describe('archive names: limits', () => {
  it('allows 64 folder levels', () => {
    assert.equal(MAX_ENTRY_DEPTH, 64);
  });

  it('allows names of up to 65535 bytes', () => {
    assert.equal(MAX_NAME_BYTES, 0xffff);
  });
});

describe('archive names: checkEntryName accepts', () => {
  for (const name of [
    'a.txt',
    'src/app/main_20261207103000.ts',
    '_external/home/me/notes/todo_20261207103000.md',
    'my file (1).txt',
    '.hidden',
    '..a',
    'a..',
    'a.b.c',
    '[x]#~%.ts',
  ]) {
    it(`accepts the flagged name ${JSON.stringify(name)}`, () => {
      assertAccepted(checkEntryName(utf8(name), true), name);
    });
  }

  it('accepts and decodes a flagged UTF-8 name', () => {
    assertAccepted(checkEntryName(utf8('日本/テスト.md'), true), '日本/テスト.md');
  });

  it('accepts a name with 4-byte UTF-8 characters', () => {
    assertAccepted(checkEntryName(utf8('emoji/😀.txt'), true), 'emoji/😀.txt');
  });

  it('keeps an NFD name as given, without normalizing it', () => {
    const nfd = 'cafe\u0301/re\u0301sume\u0301.txt';
    const check = checkEntryName(utf8(nfd), true);
    assertAccepted(check, nfd);
    assert.notEqual(check.ok && check.name, nfd.normalize('NFC'));
  });

  it('accepts an unflagged ASCII name', () => {
    assertAccepted(checkEntryName(utf8('src/a.ts'), false), 'src/a.ts');
  });

  it('accepts an unflagged name that is valid UTF-8, decoded as UTF-8', () => {
    assertAccepted(checkEntryName(utf8('папка/файл.txt'), false), 'папка/файл.txt');
  });

  it('accepts exactly 64 folder levels', () => {
    const name = nameWithLevels(64);
    assertAccepted(checkEntryName(utf8(name), true), name);
  });

  it('accepts a name of exactly 65535 bytes', () => {
    const name = 'a'.repeat(0xffff);
    assertAccepted(checkEntryName(utf8(name), true), name);
  });

  it('accepts a space, the lowest printable byte', () => {
    assertAccepted(checkEntryName(utf8(' '), true), ' ');
  });

  it('accepts a tilde, the highest printable ASCII byte', () => {
    assertAccepted(checkEntryName(utf8('~'), true), '~');
  });
});

describe('archive names: checkEntryName refuses', () => {
  it('refuses an empty name as empty', () => {
    assertRefused(checkEntryName(new Uint8Array(0), true), 'empty');
  });

  it('refuses a leading slash as absolute', () => {
    assertRefused(checkEntryName(utf8('/etc/passwd'), true), 'absolute');
  });

  for (const name of ['a\\b.txt', '\\server\\share.txt', 'src\\']) {
    it(`refuses the backslash in ${JSON.stringify(name)} as backslash`, () => {
      assertRefused(checkEntryName(utf8(name), true), 'backslash');
    });
  }

  for (const name of ['C:/x.txt', 'c:x.txt', 'notes.txt:secret', 'a/b:c/d.txt', ':']) {
    it(`refuses the colon in ${JSON.stringify(name)} as drive`, () => {
      assertRefused(checkEntryName(utf8(name), true), 'drive');
    });
  }

  for (const name of ['.', '..', './a.txt', '../a.txt', 'a/./b.txt', 'a/../b.txt', 'a/.', 'a/..']) {
    it(`refuses the dot segment in ${JSON.stringify(name)} as dotSegment`, () => {
      assertRefused(checkEntryName(utf8(name), true), 'dotSegment');
    });
  }

  it('refuses a double slash as emptySegment', () => {
    assertRefused(checkEntryName(utf8('a//b.txt'), true), 'emptySegment');
  });

  for (const [label, byte] of [
    ['NUL', 0x00],
    ['a tab', 0x09],
    ['a newline', 0x0a],
    ['a carriage return', 0x0d],
    ['byte 0x1F', 0x1f],
    ['DEL', 0x7f],
  ] as const) {
    it(`refuses ${label} as control`, () => {
      assertRefused(checkEntryName(Uint8Array.of(0x61, byte, 0x62), true), 'control');
    });
  }

  it('refuses 65 folder levels as tooDeep', () => {
    assertRefused(checkEntryName(utf8(nameWithLevels(65)), true), 'tooDeep');
  });

  for (const [label, bytes] of [
    ['a lone continuation byte', [0x61, 0x80]],
    ['byte 0xFF', [0x61, 0xff]],
    ['an overlong slash', [0x61, 0xc0, 0xaf, 0x62]],
    ['a truncated sequence', [0x61, 0xe2, 0x82]],
    ['an encoded surrogate', [0xed, 0xa0, 0x80]],
    ['a code point above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
  ] as const) {
    it(`refuses ${label} in a flagged name as invalidUtf8`, () => {
      assertRefused(checkEntryName(Uint8Array.from(bytes), true), 'invalidUtf8');
    });
  }

  it('refuses an unflagged name with a Latin-1 byte as invalidUtf8', () => {
    assertRefused(checkEntryName(Uint8Array.of(0x63, 0x61, 0x66, 0xe9), false), 'invalidUtf8');
  });

  it('refuses an unflagged name with a code page 437 byte as invalidUtf8', () => {
    assertRefused(checkEntryName(Uint8Array.of(0x82, 0x2e, 0x74), false), 'invalidUtf8');
  });
});

describe('archive names: checkNewName', () => {
  it('accepts a plain relative name and returns it as given', () => {
    assertAccepted(checkNewName('src/app/main_20261207103000.ts'), 'src/app/main_20261207103000.ts');
  });

  it('returns an NFD name unchanged', () => {
    const nfd = 'cafe\u0301.txt';
    assertAccepted(checkNewName(nfd), nfd);
  });

  it('accepts exactly 64 folder levels', () => {
    assertAccepted(checkNewName(nameWithLevels(64)), nameWithLevels(64));
  });

  it('accepts exactly 65535 bytes', () => {
    assertAccepted(checkNewName('a'.repeat(0xffff)), 'a'.repeat(0xffff));
  });

  for (const [name, problem] of [
    ['', 'empty'],
    ['/a.txt', 'absolute'],
    ['a\\b.txt', 'backslash'],
    ['C:/a.txt', 'drive'],
    ['a.txt:stream', 'drive'],
    ['..', 'dotSegment'],
    ['a/../b.txt', 'dotSegment'],
    ['a/./b.txt', 'dotSegment'],
    ['a//b.txt', 'emptySegment'],
    ['src/', 'emptySegment'],
    ['a\u0000b', 'control'],
    ['a\nb', 'control'],
    ['a\u007fb', 'control'],
  ] as const) {
    it(`refuses ${JSON.stringify(name)} as ${problem}`, () => {
      assertRefused(checkNewName(name), problem);
    });
  }

  it('refuses 65 folder levels as tooDeep', () => {
    assertRefused(checkNewName(nameWithLevels(65)), 'tooDeep');
  });

  it('refuses 65536 bytes as tooLong', () => {
    assertRefused(checkNewName('a'.repeat(0x10000)), 'tooLong');
  });

  it('counts UTF-8 bytes, not characters, against the length limit', () => {
    // 32768 two-byte characters: 65536 bytes.
    assertRefused(checkNewName('é'.repeat(0x8000)), 'tooLong');
  });

  it('refuses a lone surrogate as invalidUtf8', () => {
    assertRefused(checkNewName('a\ud800b.txt'), 'invalidUtf8');
  });
});

describe('archive names: escapeName', () => {
  it('leaves an ASCII name as it is', () => {
    assert.equal(escapeName(utf8('src/a.ts')), 'src/a.ts');
  });

  it('leaves valid UTF-8 as text', () => {
    assert.equal(escapeName(utf8('папка/файл.txt')), 'папка/файл.txt');
  });

  it('writes a control byte as \\xNN', () => {
    assert.equal(escapeName(Uint8Array.of(0x61, 0x01, 0x62)), 'a\\x01b');
  });

  it('writes NUL as \\x00', () => {
    assert.equal(escapeName(Uint8Array.of(0x61, 0x00, 0x62)), 'a\\x00b');
  });

  it('writes DEL as \\x7F, in either case', () => {
    assert.match(escapeName(Uint8Array.of(0x61, 0x7f)), /^a\\x7f$/i);
  });

  it('writes an invalid UTF-8 byte as \\xNN', () => {
    assert.equal(escapeName(Uint8Array.of(0x61, 0x80, 0x62)), 'a\\x80b');
  });

  it('writes every byte of an overlong sequence as \\xNN', () => {
    assert.match(escapeName(Uint8Array.of(0x61, 0xc0, 0xaf, 0x62)), /^a\\xc0\\xafb$/i);
  });

  it('keeps valid characters around an invalid byte', () => {
    assert.match(escapeName(Uint8Array.of(...utf8('é'), 0xff, ...utf8('ü'))), /^é\\xffü$/i);
  });

  it('gives an empty string for an empty name', () => {
    assert.equal(escapeName(new Uint8Array(0)), '');
  });
});

describe('archive names: archiveFileName', () => {
  it('names part 1 history-YYYY-MM.zip when no part is given', () => {
    assert.equal(archiveFileName('2026-12'), 'history-2026-12.zip');
  });

  it('names part 1 with the plain name', () => {
    assert.equal(archiveFileName('2026-12', 1), 'history-2026-12.zip');
  });

  it('names part 2 history-YYYY-MM.2.zip', () => {
    assert.equal(archiveFileName('2026-12', 2), 'history-2026-12.2.zip');
  });

  it('names part 10 with two digits', () => {
    assert.equal(archiveFileName('2026-01', 10), 'history-2026-01.10.zip');
  });

  for (const month of ['2026-13', '2026-00', '2026-1', '26-12', '2026-12-01', '2026/12', '', 'abcd-ef']) {
    it(`throws on the month ${JSON.stringify(month)}`, () => {
      assert.throws(() => archiveFileName(month));
    });
  }

  for (const part of [0, -1, 1.5, Number.NaN]) {
    it(`throws on part ${part}`, () => {
      assert.throws(() => archiveFileName('2026-12', part));
    });
  }
});

describe('archive names: parseArchiveFileName', () => {
  it('reads the plain name as part 1', () => {
    assert.deepEqual(parseArchiveFileName('history-2026-12.zip'), { month: '2026-12', part: 1 });
  });

  it('reads .2.zip as part 2', () => {
    assert.deepEqual(parseArchiveFileName('history-2026-12.2.zip'), { month: '2026-12', part: 2 });
  });

  it('reads .12.zip as part 12', () => {
    assert.deepEqual(parseArchiveFileName('history-2026-01.12.zip'), { month: '2026-01', part: 12 });
  });

  for (const part of [1, 2, 3, 99]) {
    it(`round trips part ${part} with archiveFileName`, () => {
      assert.deepEqual(parseArchiveFileName(archiveFileName('2027-03', part)), { month: '2027-03', part });
    });
  }

  for (const name of [
    'history-2026-12.zip.hk-lock',
    `history-2026-12.zip.${TOKEN}.hk-tmp`,
    `history-2026-12.zip.${TOKEN}.hk-damaged`,
    `history-2026-12.zip.hk-lock.${TOKEN}.hk-stale`,
    'history-2026-13.zip',
    'history-2026-00.zip',
    'history-2026-1.zip',
    'history-2026-12.0.zip',
    'history-2026-12.1.zip',
    'history-2026-12.02.zip',
    'history-2026-12.-2.zip',
    'history-2026-12.x.zip',
    'history-2026-12',
    'history-2026-12.ZIP',
    'History-2026-12.zip',
    'xhistory-2026-12.zip',
    'history-2026-12.zip.zip',
    'main_20261207103000.ts',
    '',
  ]) {
    it(`gives undefined for ${JSON.stringify(name)}`, () => {
      assert.equal(parseArchiveFileName(name), undefined);
    });
  }
});

describe('archive names: paths next to an archive', () => {
  const archive = '/store/project/history-2026-12.zip';

  it('puts the lock at <archive>.hk-lock', () => {
    assert.equal(lockPathOf(archive), '/store/project/history-2026-12.zip.hk-lock');
  });

  it('puts a staged lock at <archive>.hk-lock.<token>.hk-stale', () => {
    assert.equal(stagedLockPath(archive, TOKEN), `/store/project/history-2026-12.zip.hk-lock.${TOKEN}.hk-stale`);
  });

  it('puts a temp file at <archive>.<token>.hk-tmp', () => {
    assert.equal(tempPathOf(archive, TOKEN), `/store/project/history-2026-12.zip.${TOKEN}.hk-tmp`);
  });

  it('puts a damaged copy at <archive>.<token>.hk-damaged', () => {
    assert.equal(damagedPathOf(archive, TOKEN), `/store/project/history-2026-12.zip.${TOKEN}.hk-damaged`);
  });
});

describe('archive names: leftoverOf', () => {
  const archive = 'history-2026-12.zip';

  /** The last path segment. */
  function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }

  it('finds a temp file of the archive', () => {
    assert.deepEqual(leftoverOf(archive, `history-2026-12.zip.${TOKEN}.hk-tmp`), { kind: 'tmp', token: TOKEN });
  });

  it('finds a damaged copy of the archive', () => {
    assert.deepEqual(leftoverOf(archive, `history-2026-12.zip.${TOKEN}.hk-damaged`), { kind: 'damaged', token: TOKEN });
  });

  it('finds a staged lock of the archive', () => {
    assert.deepEqual(leftoverOf(archive, `history-2026-12.zip.hk-lock.${TOKEN}.hk-stale`), { kind: 'stale', token: TOKEN });
  });

  it('finds the names tempPathOf, damagedPathOf and stagedLockPath make', () => {
    const path = `/store/${archive}`;
    assert.deepEqual(leftoverOf(archive, baseName(tempPathOf(path, TOKEN))), { kind: 'tmp', token: TOKEN });
    assert.deepEqual(leftoverOf(archive, baseName(damagedPathOf(path, TOKEN))), { kind: 'damaged', token: TOKEN });
    assert.deepEqual(leftoverOf(archive, baseName(stagedLockPath(path, TOKEN))), { kind: 'stale', token: TOKEN });
  });

  it('finds the leftovers of a part 2 archive', () => {
    assert.deepEqual(leftoverOf('history-2026-12.2.zip', `history-2026-12.2.zip.${TOKEN}.hk-tmp`), { kind: 'tmp', token: TOKEN });
  });

  for (const [label, sibling] of [
    ['the archive itself', 'history-2026-12.zip'],
    ['the live lock', 'history-2026-12.zip.hk-lock'],
    ['a token with uppercase hex', 'history-2026-12.zip.0123456789ABCDEF.hk-tmp'],
    ['a 15-character token', 'history-2026-12.zip.0123456789abcde.hk-tmp'],
    ['a 17-character token', 'history-2026-12.zip.0123456789abcdef0.hk-tmp'],
    ['a token that is not hex', 'history-2026-12.zip.0123456789abcdeg.hk-damaged'],
    ['an empty token', 'history-2026-12.zip..hk-tmp'],
    ['a stale name with a bad token', 'history-2026-12.zip.hk-lock.xyz.hk-stale'],
    ['an unknown suffix', `history-2026-12.zip.${TOKEN}.hk-old`],
    ['another month', `history-2026-11.zip.${TOKEN}.hk-tmp`],
    ['part 2 of the same month', `history-2026-12.2.zip.${TOKEN}.hk-tmp`],
    ['part 2 of the same month, damaged', `history-2026-12.2.zip.${TOKEN}.hk-damaged`],
    ['part 2 of the same month, staged lock', `history-2026-12.2.zip.hk-lock.${TOKEN}.hk-stale`],
    ['a name where a dot of the archive name is another character', `history-2026-12xzip.${TOKEN}.hk-tmp`],
    ['a name with a prefix before the archive name', `old-history-2026-12.zip.${TOKEN}.hk-tmp`],
    ['an unrelated file', 'notes.txt'],
  ] as const) {
    it(`gives undefined for ${label}`, () => {
      assert.equal(leftoverOf(archive, sibling), undefined);
    });
  }

  it('gives undefined for part 1 leftovers when asked about part 2', () => {
    assert.equal(leftoverOf('history-2026-12.2.zip', `history-2026-12.zip.${TOKEN}.hk-tmp`), undefined);
  });
});
