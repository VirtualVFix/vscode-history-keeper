// Version file names: timestamps from local parts, splitting like path.parse, parsing back, sidecar and temp names.
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import {
  formatTimestamp,
  parseTimestamp,
  parseVersionFileName,
  sidecarFileName,
  splitName,
  tempFileName,
  TEMP_SUFFIX,
  versionFileName,
  versionNameOfSidecar,
} from '../../../src/core/storage/names';
import { localTime, plain } from './helpers';

const TS = '20261120090000';

describe('storage names: formatTimestamp', () => {
  it('writes yyyyMMddHHmmss from local date parts', () => {
    assert.equal(formatTimestamp(localTime(2026, 1, 2, 3, 4, 5)), '20260102030405');
  });

  it('pads every part to two digits', () => {
    assert.equal(formatTimestamp(localTime(2026, 9, 9, 9, 9, 9)), '20260909090909');
  });

  it('writes the last second of a year', () => {
    assert.equal(formatTimestamp(localTime(2026, 12, 31, 23, 59, 59)), '20261231235959');
  });

  it('drops milliseconds instead of rounding them', () => {
    assert.equal(formatTimestamp(localTime(2026, 12, 31, 23, 59, 59) + 999), '20261231235959');
  });
});

describe('storage names: parseTimestamp', () => {
  it('reads 14 digits as local time', () => {
    assert.equal(parseTimestamp('20260102030405'), localTime(2026, 1, 2, 3, 4, 5));
  });

  it('round trips with formatTimestamp', () => {
    const time = localTime(2026, 11, 29, 12, 5, 1);
    assert.equal(parseTimestamp(formatTimestamp(time)), time);
  });

  it('accepts the lowest value of every part', () => {
    assert.equal(parseTimestamp('20260101000000'), localTime(2026, 1, 1, 0, 0, 0));
  });

  for (const [label, value, parts] of [
    ['February 29 of a leap year', '20280229120000', [2028, 2, 29]],
    ['February 29 of a year divisible by 400', '20000229120000', [2000, 2, 29]],
    ['February 28', '20260228120000', [2026, 2, 28]],
    ['April 30', '20260430120000', [2026, 4, 30]],
    ['July 31', '20260731120000', [2026, 7, 31]],
  ] as const) {
    it(`accepts ${label}`, () => {
      assert.equal(parseTimestamp(value), localTime(parts[0], parts[1], parts[2], 12, 0, 0));
    });
  }

  it('accepts the highest value of every part', () => {
    assert.equal(parseTimestamp('20261231235959'), localTime(2026, 12, 31, 23, 59, 59));
  });

  for (const [label, value] of [
    ['13 digits', '2026010203040'],
    ['15 digits', '202601020304050'],
    ['an empty string', ''],
    ['a letter', '2026010203040a'],
    ['a leading space', ' 2026010203040'],
    ['a sign', '+2026010203040'],
    ['a decimal point', '2026010203040.'],
    ['full-width digits', '２０２６０１０２０３０４０５'],
    ['month 00', '20260002030405'],
    ['month 13', '20261302030405'],
    ['day 00', '20260100030405'],
    ['day 32', '20260132030405'],
    ['hour 24', '20260102240405'],
    ['minute 60', '20260102036005'],
    ['second 60', '20260102030460'],
    ['February 30', '20260230000000'],
    ['February 29 of a year that is not a leap year', '20260229000000'],
    ['February 29 of a century that is not a leap year', '19000229000000'],
    ['April 31', '20260431000000'],
    ['June 31', '20260631000000'],
    ['September 31', '20260931000000'],
    ['November 31', '20261131000000'],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.equal(parseTimestamp(value), undefined);
    });
  }
});

describe('storage names: splitName', () => {
  for (const [fileName, name, ext] of [
    ['a.ts', 'a', '.ts'],
    ['a.test.ts', 'a.test', '.ts'],
    ['.env', '.env', ''],
    ['.env.local', '.env', '.local'],
    ['LICENSE', 'LICENSE', ''],
    ['archive.tar.gz', 'archive.tar', '.gz'],
    ['file.', 'file', '.'],
    ['[id].tsx', '[id]', '.tsx'],
    ['файл.тест.ts', 'файл.тест', '.ts'],
    ['my_file_20250101010101.ts', 'my_file_20250101010101', '.ts'],
  ] as const) {
    it(`splits ${JSON.stringify(fileName)} into ${JSON.stringify(name)} and ${JSON.stringify(ext)}`, () => {
      assert.deepEqual(plain(splitName(fileName)), { name, ext });
    });
  }

  it('agrees with path.posix.parse on every sample name', () => {
    for (const fileName of ['a.ts', 'a.test.ts', '.env', '.env.local', 'LICENSE', 'archive.tar.gz', 'file.', '.a.b', 'a..b', '...']) {
      const parsed = path.posix.parse(fileName);
      assert.deepEqual(plain(splitName(fileName)), { name: parsed.name, ext: parsed.ext }, fileName);
    }
  });
});

describe('storage names: versionFileName', () => {
  for (const [name, ext, expected] of [
    ['main', '.ts', `main_${TS}.ts`],
    ['a.test', '.ts', `a.test_${TS}.ts`],
    ['.env', '', `.env_${TS}`],
    ['.env', '.local', `.env_${TS}.local`],
    ['LICENSE', '', `LICENSE_${TS}`],
    ['notes.v2', '.md', `notes.v2_${TS}.md`],
    ['file', '.', `file_${TS}.`],
  ] as const) {
    it(`names ${JSON.stringify(name + ext)} ${expected}`, () => {
      assert.equal(versionFileName({ name, ext }, TS), expected);
    });
  }
});

describe('storage names: parseVersionFileName', () => {
  it('reads name, extension, timestamp and local time', () => {
    assert.deepEqual(plain(parseVersionFileName(`main_${TS}.ts`)), {
      name: 'main',
      ext: '.ts',
      timestamp: TS,
      time: localTime(2026, 11, 20, 9, 0, 0),
    });
  });

  for (const fileName of ['main.ts', 'a.test.ts', '.env', '.env.local', '.gitignore', 'LICENSE', 'notes.v2.md', 'archive.tar.gz', 'file.', '[id].tsx', '(group).tsx', '{x}.ts', '*.ts', 'файл.ts', 'a b.ts']) {
    it(`round trips ${JSON.stringify(fileName)}`, () => {
      const parts = splitName(fileName);
      const parsed = parseVersionFileName(versionFileName(parts, TS));
      assert.ok(parsed);
      assert.equal(parsed.name, parts.name);
      assert.equal(parsed.ext, parts.ext);
      assert.equal(parsed.timestamp, TS);
    });
  }

  it('reads a dotfile version without extension', () => {
    const parsed = parseVersionFileName(`.gitignore_${TS}`);
    assert.ok(parsed);
    assert.equal(parsed.name, '.gitignore');
    assert.equal(parsed.ext, '');
  });

  it('keeps underscores that belong to the name', () => {
    const parsed = parseVersionFileName(`my_file_name_${TS}.ts`);
    assert.ok(parsed);
    assert.equal(parsed.name, 'my_file_name');
  });

  it('takes the last timestamp when the name itself ends in _ and 14 digits', () => {
    const parsed = parseVersionFileName(`snap_20250101010101_${TS}.ts`);
    assert.ok(parsed);
    assert.equal(parsed.name, 'snap_20250101010101');
    assert.equal(parsed.timestamp, TS);
  });

  for (const [label, fileName] of [
    ['a name whose extension would have split off (a.b_<ts>)', `a.b_${TS}`],
    ['a sidecar', `main_${TS}.ts.meta.json`],
    ['a dotfile sidecar', `.env_${TS}.meta.json`],
    ['a temp file', `main_${TS}.ts.k3j9.hk-tmp`],
    ['README.txt', 'README.txt'],
    ['README.md', 'README.md'],
    ['project.json', 'project.json'],
    ['13 digits', 'main_2026112009000.ts'],
    ['15 digits', 'main_202611200900001.ts'],
    ['no underscore before the digits', `main${TS}.ts`],
    ['nothing before the underscore', `_${TS}.ts`],
    ['a month out of range', 'main_20261320090000.ts'],
    ['an hour out of range', 'main_20261120240000.ts'],
    ['letters in the timestamp', 'main_2026112009000x.ts'],
    ['an empty string', ''],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.equal(parseVersionFileName(fileName), undefined);
    });
  }
});

describe('storage names: sidecar names', () => {
  it('appends .meta.json to the version file name', () => {
    assert.equal(sidecarFileName(`main_${TS}.ts`), `main_${TS}.ts.meta.json`);
  });

  it('gives the version name of a sidecar', () => {
    assert.equal(versionNameOfSidecar(`main_${TS}.ts.meta.json`), `main_${TS}.ts`);
  });

  it('gives the version name of a sidecar of a dotfile without extension', () => {
    assert.equal(versionNameOfSidecar(`.gitignore_${TS}.meta.json`), `.gitignore_${TS}`);
  });

  it('round trips with sidecarFileName for every sample version', () => {
    for (const fileName of ['main.ts', '.env.local', 'LICENSE', 'notes.v2.md', '[id].tsx']) {
      const versionName = versionFileName(splitName(fileName), TS);
      assert.equal(versionNameOfSidecar(sidecarFileName(versionName)), versionName, fileName);
    }
  });

  for (const [label, fileName] of [
    ['a version file', `main_${TS}.ts`],
    ['a .meta.json of a name that is not a version', 'main.ts.meta.json'],
    ['a bare .meta.json', '.meta.json'],
    ['project.json', 'project.json'],
    ['a sidecar of a sidecar', `main_${TS}.ts.meta.json.meta.json`],
    ['a temp file', `main_${TS}.ts.k3j9.hk-tmp`],
  ] as const) {
    it(`gives undefined for ${label}`, () => {
      assert.equal(versionNameOfSidecar(fileName), undefined);
    });
  }
});

describe('storage names: tempFileName', () => {
  it('is <version file>.<unique>.hk-tmp', () => {
    assert.equal(tempFileName(`main_${TS}.ts`, 'k3j9'), `main_${TS}.ts.k3j9${TEMP_SUFFIX}`);
  });

  it('gives different names for different unique parts', () => {
    assert.notEqual(tempFileName(`main_${TS}.ts`, 'a'), tempFileName(`main_${TS}.ts`, 'b'));
  });

  for (const fileName of ['main.ts', '.env', '.env.local', 'LICENSE', 'notes.v2.md', 'file.']) {
    it(`is never a version, sidecar or .meta.json name for ${JSON.stringify(fileName)}`, () => {
      const versionName = versionFileName(splitName(fileName), TS);
      for (const unique of ['k3j9', '1', '0f3a9c', `_${TS}`, 'meta']) {
        const temp = tempFileName(versionName, unique);
        assert.ok(temp.endsWith(TEMP_SUFFIX), temp);
        assert.equal(parseVersionFileName(temp), undefined, temp);
        assert.equal(versionNameOfSidecar(temp), undefined, temp);
        assert.ok(!temp.endsWith('.meta.json'), temp);
      }
    });
  }
});
