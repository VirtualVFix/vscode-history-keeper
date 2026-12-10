// HK-48: what a `historykeeper:` document was served, and the version a document stands for. `ServedVersions` keeps the
// size and CRC-32 of the bytes last served per URI, for the newest 500 URIs. `versionOfDocument` finds the version: the
// one at the document's path, else the archived version that plain file became, which the provider may take on trust
// while it served nothing yet. A command or Current File takes either only when it holds the bytes the document shows.
import * as assert from 'node:assert/strict';
import type { ContentIdentity, HistoryStore } from '../../../src/contracts';
import { ServedVersions, versionOfDocument } from '../../../src/documents/servedVersions';
import type { Version } from '../../../src/model';

const encoder = new TextEncoder();

/** The check value of CRC-32: the bytes of "123456789" give 0xCBF43926, an unsigned number with the top bit set. */
const CHECK_BYTES = encoder.encode('123456789');
const CHECK_IDENTITY: ContentIdentity = { size: 9, crc32: 0xcbf43926 };

const PLAIN_PATH = '/storage/alpha-1a2b3c4d/src/main_20261201120000.ts';
const ARCHIVED_PATH = '/storage/alpha-1a2b3c4d/history-2026-12.zip/src/main_20261201120000.ts';
const DOCUMENT_URI = 'historykeeper:/storage/alpha-1a2b3c4d/src/main_20261201120000.ts';
const OTHER_URI = 'historykeeper:/storage/alpha-1a2b3c4d/src/main_20261201113000.ts';

function versionAtPath(versionPath: string): Version {
  return { sourcePath: '/work/alpha/src/main.ts', versionPath, timestamp: '20261201120000', time: Date.UTC(2026, 11, 1, 12), kind: 'checkpoint' };
}

/** A `versionMovedFrom` call the fake store got. */
interface MovedCall {
  readonly versionPath: string;
  readonly expected: ContentIdentity | undefined;
}

/** How the fake store behaves apart from its versions. */
interface FakeStoreOptions {
  /** Like a store that takes no `expected`: `versionMovedFrom` gives the entry whatever bytes it holds. */
  readonly ignoresExpected?: boolean;
  /** What `readVersion` gives, by version path. Defaults to `CHECK_BYTES` for the archived version, the bytes its `CHECK_IDENTITY` stands for. */
  readonly bytes?: Readonly<Record<string, Uint8Array>>;
}

/**
 * A store with versions at plain paths (`at`) and archived versions that plain paths became (`moved`, each with the
 * identity of its bytes). `versionMovedFrom` honors `expected` unless told to ignore it: with one, only an entry of that
 * size and CRC-32 counts. `readVersion` gives the bytes of `options.bytes` and rejects for a version without any.
 */
function fakeStore(
  at: Readonly<Record<string, Version>>,
  moved: Readonly<Record<string, { version: Version; identity: ContentIdentity }>>,
  options: FakeStoreOptions = {},
) {
  const atCalls: string[] = [];
  const movedCalls: MovedCall[] = [];
  const readCalls: string[] = [];
  const bytes = options.bytes ?? { [ARCHIVED_PATH]: CHECK_BYTES };
  const store: Pick<HistoryStore, 'versionAt' | 'versionMovedFrom' | 'readVersion'> = {
    versionAt: (versionPath) => {
      atCalls.push(versionPath);
      return Promise.resolve(at[versionPath]);
    },
    versionMovedFrom: (versionPath, expected) => {
      movedCalls.push({ versionPath, expected });
      const entry = moved[versionPath];
      if (entry === undefined) {
        return Promise.resolve(undefined);
      }
      const fits = options.ignoresExpected === true || expected === undefined || (expected.size === entry.identity.size && expected.crc32 === entry.identity.crc32);
      return Promise.resolve(fits ? entry.version : undefined);
    },
    readVersion: (version) => {
      readCalls.push(version.versionPath);
      const found = bytes[version.versionPath];
      return found === undefined ? Promise.reject(new Error(`no bytes for ${version.versionPath}`)) : Promise.resolve(found);
    },
  };
  return { store, atCalls, movedCalls, readCalls };
}

describe('ServedVersions', () => {
  it('HK-48: knows nothing for a URI that was never served', () => {
    const served = new ServedVersions();

    assert.equal(served.servedFor(DOCUMENT_URI), undefined);
  });

  it('HK-48: keeps the size and the CRC-32 of the bytes served for a URI', () => {
    const served = new ServedVersions();

    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.deepEqual(served.servedFor(DOCUMENT_URI), CHECK_IDENTITY);
  });

  it('HK-48: keeps the CRC-32 as an unsigned number when its top bit is set', () => {
    const served = new ServedVersions();

    served.remember(DOCUMENT_URI, CHECK_BYTES);

    const crc = served.servedFor(DOCUMENT_URI)?.crc32;
    assert.ok(crc !== undefined && crc > 0x7fffffff, `the CRC-32 is ${String(crc)}`);
  });

  it('HK-48: keeps size 0 and CRC-32 0 for empty bytes', () => {
    const served = new ServedVersions();

    served.remember(DOCUMENT_URI, new Uint8Array(0));

    assert.deepEqual(served.servedFor(DOCUMENT_URI), { size: 0, crc32: 0 });
  });

  it('HK-48: counts bytes, not characters, for text with characters beyond ASCII', () => {
    const served = new ServedVersions();
    const bytes = encoder.encode('café ✓ π\n');

    served.remember(DOCUMENT_URI, bytes);

    assert.equal(served.servedFor(DOCUMENT_URI)?.size, bytes.byteLength);
  });

  it('HK-48: keeps what was served last when a URI is served again with other bytes', () => {
    const served = new ServedVersions();

    served.remember(DOCUMENT_URI, encoder.encode('first\n'));
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.deepEqual(served.servedFor(DOCUMENT_URI), CHECK_IDENTITY);
  });

  it('HK-48: keeps the identity of the bytes as they were served when the caller changes its buffer afterwards', () => {
    const served = new ServedVersions();
    const bytes = encoder.encode('123456789');

    served.remember(DOCUMENT_URI, bytes);
    bytes.fill(0x41);

    assert.deepEqual(served.servedFor(DOCUMENT_URI), CHECK_IDENTITY);
  });

  it('HK-48: keeps each URI apart', () => {
    const served = new ServedVersions();

    served.remember(DOCUMENT_URI, CHECK_BYTES);
    served.remember(OTHER_URI, encoder.encode('other\n'));

    assert.deepEqual(served.servedFor(DOCUMENT_URI), CHECK_IDENTITY);
    assert.equal(served.servedFor(OTHER_URI)?.size, 6);
  });

  it('HK-48: tells URIs apart by their exact string', () => {
    const served = new ServedVersions();

    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.equal(served.servedFor(DOCUMENT_URI.toUpperCase()), undefined);
    assert.equal(served.servedFor(`${DOCUMENT_URI}/`), undefined);
  });

  it('HK-48: keeps a URI with escaped characters beyond ASCII under its own string', () => {
    const served = new ServedVersions();
    const uri = 'historykeeper:/storage/alpha-1a2b3c4d/src/caf%C3%A9_20261201120000.ts';

    served.remember(uri, CHECK_BYTES);

    assert.deepEqual(served.servedFor(uri), CHECK_IDENTITY);
  });

  it('HK-48: keeps all of the newest 500 URIs', () => {
    const served = new ServedVersions();
    const uris = Array.from({ length: 500 }, (_, index) => `historykeeper:/v/${index}.ts`);

    uris.forEach((uri, index) => served.remember(uri, encoder.encode(`${index}`)));

    assert.deepEqual(
      uris.filter((uri) => served.servedFor(uri) === undefined),
      [],
    );
  });

  it('HK-48: drops the oldest URI when a 501st is served', () => {
    const served = new ServedVersions();
    const uris = Array.from({ length: 501 }, (_, index) => `historykeeper:/v/${index}.ts`);

    uris.forEach((uri, index) => served.remember(uri, encoder.encode(`${index}`)));

    assert.deepEqual(
      uris.filter((uri) => served.servedFor(uri) === undefined),
      [uris[0]],
    );
  });

  it('HK-48: makes a URI served again the newest, so the next one dropped is the oldest of the others', () => {
    const served = new ServedVersions();
    const uris = Array.from({ length: 500 }, (_, index) => `historykeeper:/v/${index}.ts`);
    uris.forEach((uri, index) => served.remember(uri, encoder.encode(`${index}`)));

    served.remember(uris[0] ?? '', encoder.encode('again'));
    served.remember('historykeeper:/v/new.ts', encoder.encode('new'));

    assert.deepEqual(
      uris.filter((uri) => served.servedFor(uri) === undefined),
      [uris[1]],
    );
    assert.equal(served.servedFor(uris[0] ?? '')?.size, 5);
  });
});

describe('versionOfDocument', () => {
  const plain = versionAtPath(PLAIN_PATH);
  const archived = versionAtPath(ARCHIVED_PATH);

  for (const purpose of ['serve', 'command'] as const) {
    it(`HK-48: gives the version at the document's path, and looks for no moved one, when there is one (${purpose})`, async () => {
      const { store, movedCalls } = fakeStore(
        { [PLAIN_PATH]: plain },
        { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } },
        { bytes: { [PLAIN_PATH]: CHECK_BYTES, [ARCHIVED_PATH]: CHECK_BYTES } },
      );
      const served = new ServedVersions();
      served.remember(DOCUMENT_URI, CHECK_BYTES);

      const version = await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, purpose);

      assert.equal(version, plain);
      assert.deepEqual(movedCalls, []);
    });

    it(`HK-48: gives the archived version the plain file became when it holds the bytes served for the document (${purpose})`, async () => {
      const { store, movedCalls } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } });
      const served = new ServedVersions();
      served.remember(DOCUMENT_URI, CHECK_BYTES);

      const version = await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, purpose);

      assert.equal(version, archived);
      assert.deepEqual(movedCalls, [{ versionPath: PLAIN_PATH, expected: CHECK_IDENTITY }]);
    });

    it(`HK-48: gives nothing when the archive holds the name with other bytes than the ones served for the document (${purpose})`, async () => {
      const { store } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: { size: 9, crc32: 0x12345678 } } });
      const served = new ServedVersions();
      served.remember(DOCUMENT_URI, CHECK_BYTES);

      assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, purpose), undefined);
    });

    it(`HK-48: gives nothing when there is neither a version at the path nor a moved one (${purpose})`, async () => {
      const { store } = fakeStore({}, {});
      const served = new ServedVersions();
      served.remember(DOCUMENT_URI, CHECK_BYTES);

      assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, purpose), undefined);
    });

    it(`HK-48: asks the store about the document's own path, with characters beyond ASCII as they are (${purpose})`, async () => {
      const path = '/storage/alpha-1a2b3c4d/src/café ✓_20261201120000.ts';
      const { store, atCalls, movedCalls } = fakeStore({}, {});
      const served = new ServedVersions();
      served.remember(DOCUMENT_URI, CHECK_BYTES);

      await versionOfDocument(store, served, DOCUMENT_URI, path, purpose);

      assert.deepEqual(atCalls, [path]);
      assert.deepEqual(
        movedCalls.map((call) => call.versionPath),
        [path],
      );
    });
  }

  it("HK-48: serves the version found at the document's path without reading its bytes, whatever was served before", async () => {
    const { store, readCalls } = fakeStore({ [PLAIN_PATH]: plain }, {}, { bytes: { [PLAIN_PATH]: encoder.encode('other bytes\n') } });
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    const version = await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'serve');

    assert.equal(version, plain);
    assert.deepEqual(readCalls, []);
  });

  // The sweep moved the served plain version into the archive, and a new version took its name at the old path before
  // the editor was served again: a command on that editor stands for the bytes it shows, not for the newcomer.
  it("HK-48: gives a command the moved version that holds the served bytes when the document's path now holds other bytes", async () => {
    const { store } = fakeStore(
      { [PLAIN_PATH]: plain },
      { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } },
      { bytes: { [PLAIN_PATH]: encoder.encode('a new version\n'), [ARCHIVED_PATH]: CHECK_BYTES } },
    );
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command'), archived);
  });

  it("HK-48: gives a command nothing when the document's path now holds other bytes and no moved version holds the served ones", async () => {
    const { store } = fakeStore({ [PLAIN_PATH]: plain }, {}, { bytes: { [PLAIN_PATH]: encoder.encode('a new version\n') } });
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command'), undefined);
  });

  it("HK-48: gives a command nothing when the document's path now holds other bytes and the moved version holds others too", async () => {
    const { store } = fakeStore(
      { [PLAIN_PATH]: plain },
      { [PLAIN_PATH]: { version: archived, identity: { size: 9, crc32: 0x12345678 } } },
      { ignoresExpected: true, bytes: { [PLAIN_PATH]: encoder.encode('a new version\n'), [ARCHIVED_PATH]: encoder.encode('987654321') } },
    );
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command'), undefined);
  });

  it("HK-48: gives a command the version at the document's path when it holds the served bytes, and looks for no moved one", async () => {
    const { store, movedCalls } = fakeStore(
      { [PLAIN_PATH]: plain },
      { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } },
      { bytes: { [PLAIN_PATH]: CHECK_BYTES, [ARCHIVED_PATH]: CHECK_BYTES } },
    );
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command'), plain);
    assert.deepEqual(movedCalls, []);
  });

  it("HK-48: gives a command the version at the document's path when nothing was served for the document, as before", async () => {
    const { store } = fakeStore({ [PLAIN_PATH]: plain }, {}, { bytes: { [PLAIN_PATH]: encoder.encode('a new version\n') } });

    assert.equal(await versionOfDocument(store, new ServedVersions(), DOCUMENT_URI, PLAIN_PATH, 'command'), plain);
  });

  it('HK-48: serves the moved version with no expected bytes when nothing was served for the document yet, as for an editor restored after a reload', async () => {
    const { store, movedCalls } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } });

    const version = await versionOfDocument(store, new ServedVersions(), DOCUMENT_URI, PLAIN_PATH, 'serve');

    assert.equal(version, archived);
    assert.deepEqual(movedCalls, [{ versionPath: PLAIN_PATH, expected: undefined }]);
  });

  it('HK-48: gives a command nothing when nothing was served for the document, even though the archive holds its name', async () => {
    const { store } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } });

    assert.equal(await versionOfDocument(store, new ServedVersions(), DOCUMENT_URI, PLAIN_PATH, 'command'), undefined);
  });

  it('HK-48: never asks the store for a moved version without expected bytes for a command', async () => {
    const { store, movedCalls } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } });

    await versionOfDocument(store, new ServedVersions(), DOCUMENT_URI, PLAIN_PATH, 'command');

    assert.deepEqual(
      movedCalls.filter((call) => call.expected === undefined),
      [],
    );
  });

  it('HK-48: gives a command nothing when only another document was served', async () => {
    const { store } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } });
    const served = new ServedVersions();
    served.remember(OTHER_URI, CHECK_BYTES);

    assert.equal(await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command'), undefined);
  });

  it('HK-48: gives a command nothing when the store returns a moved version with other bytes than the ones served, though it was asked for the served ones', async () => {
    const { store, movedCalls } = fakeStore(
      {},
      { [PLAIN_PATH]: { version: archived, identity: { size: 9, crc32: 0x12345678 } } },
      { ignoresExpected: true, bytes: { [ARCHIVED_PATH]: encoder.encode('987654321') } },
    );
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    const version = await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command');

    assert.deepEqual(movedCalls, [{ versionPath: PLAIN_PATH, expected: CHECK_IDENTITY }], 'setup: the store was not asked for the served bytes');
    assert.equal(version, undefined);
  });

  it('HK-48: gives a command the moved version a store that ignores the expected bytes returns when its bytes are the ones served', async () => {
    const { store, readCalls } = fakeStore(
      {},
      { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } },
      { ignoresExpected: true, bytes: { [ARCHIVED_PATH]: encoder.encode('123456789') } },
    );
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    const version = await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'command');

    assert.equal(version, archived);
    assert.ok(readCalls.includes(ARCHIVED_PATH), `the moved version's bytes were not read: ${JSON.stringify(readCalls)}`);
  });

  it('HK-48: serves with the bytes served last for the document when it was served twice', async () => {
    const { store, movedCalls } = fakeStore({}, { [PLAIN_PATH]: { version: archived, identity: CHECK_IDENTITY } });
    const served = new ServedVersions();
    served.remember(DOCUMENT_URI, encoder.encode('older text\n'));
    served.remember(DOCUMENT_URI, CHECK_BYTES);

    const version = await versionOfDocument(store, served, DOCUMENT_URI, PLAIN_PATH, 'serve');

    assert.equal(version, archived);
    assert.deepEqual(movedCalls, [{ versionPath: PLAIN_PATH, expected: CHECK_IDENTITY }]);
  });
});
