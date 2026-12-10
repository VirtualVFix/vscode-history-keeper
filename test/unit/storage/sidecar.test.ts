// Version sidecars: lenient reading, the exact text written, and when a version needs one.
import * as assert from 'node:assert/strict';
import { needsSidecar, parseSidecar, sameMeta, serializeSidecar, type SidecarResult } from '../../../src/core/storage/sidecar';
import { VERSION_KINDS, type VersionMeta } from '../../../src/model';
import { plain } from './helpers';

/** The meta of a sidecar that parses, or a failed assertion. */
function parsedMeta(text: string): VersionMeta {
  const result: SidecarResult = parseSidecar(text);
  assert.ok(result.ok, `expected ok, got ${result.ok ? '' : result.error}`);
  return result.meta;
}

/** The error of a sidecar that doesn't parse, or a failed assertion. */
function parseError(text: string): string {
  const result: SidecarResult = parseSidecar(text);
  assert.ok(!result.ok, `expected an error, got ${JSON.stringify(result)}`);
  return result.error;
}

describe('storage sidecar: parseSidecar', () => {
  it('reads kind, note and source', () => {
    assert.deepEqual(plain(parsedMeta('{"kind":"checkpoint","note":"before refactor","source":"agent"}')), {
      kind: 'checkpoint',
      note: 'before refactor',
      source: 'agent',
    });
  });

  for (const kind of VERSION_KINDS) {
    it(`reads kind ${kind}`, () => {
      assert.equal(parsedMeta(JSON.stringify({ kind })).kind, kind);
    });
  }

  it('reads a missing kind as save', () => {
    assert.deepEqual(plain(parsedMeta('{"note":"hand-written"}')), { kind: 'save', note: 'hand-written' });
  });

  it('reads an empty object as a plain save', () => {
    assert.deepEqual(plain(parsedMeta('{}')), { kind: 'save' });
  });

  it('reads pretty JSON with a final newline', () => {
    assert.equal(parsedMeta('{\n  "kind": "disk"\n}\n').kind, 'disk');
  });

  for (const [label, text] of [
    ['text that is not JSON', 'kind: checkpoint'],
    ['an empty file', ''],
    ['truncated JSON', '{"kind":"checkpoint"'],
    ['a JSON array', '[{"kind":"checkpoint"}]'],
    ['JSON null', 'null'],
    ['a JSON string', '"checkpoint"'],
    ['a JSON number', '42'],
    ['an unknown kind', '{"kind":"snapshot"}'],
    ['a kind in the wrong case', '{"kind":"Checkpoint"}'],
    ['a kind that is a number', '{"kind":1}'],
  ] as const) {
    it(`gives an error for ${label}`, () => {
      const error = parseError(text);
      assert.equal(typeof error, 'string');
      assert.ok(error.length > 0);
    });
  }

  it('drops a note that is not a string', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","note":42}').note, undefined);
  });

  it('drops a blank note', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","note":"  \\t "}').note, undefined);
  });

  it('drops an empty note', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","note":""}').note, undefined);
  });

  it('trims a note', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","note":"  before refactor \\n"}').note, 'before refactor');
  });

  it('keeps a unicode note as written', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","note":"перед рефакторингом ✓"}').note, 'перед рефакторингом ✓');
  });

  it('keeps the kind when the note is dropped', () => {
    assert.equal(parsedMeta('{"kind":"beforeRestore","note":null}').kind, 'beforeRestore');
  });

  it('drops a source other than agent', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","source":"user"}').source, undefined);
  });

  it('drops a source that is not a string', () => {
    assert.equal(parsedMeta('{"kind":"checkpoint","source":true}').source, undefined);
  });

  it('ignores fields it does not know', () => {
    assert.deepEqual(plain(parsedMeta('{"kind":"disk","author":"x","created":1}')), { kind: 'disk' });
  });
});

describe('storage sidecar: serializeSidecar', () => {
  it('writes the kind as pretty JSON with a final newline', () => {
    assert.equal(serializeSidecar({ kind: 'checkpoint' }), '{\n  "kind": "checkpoint"\n}\n');
  });

  it('writes kind, note and source with two-space indentation', () => {
    const text = serializeSidecar({ kind: 'checkpoint', note: 'before refactor', source: 'agent' });
    assert.ok(text.endsWith('}\n'), text);
    assert.ok(text.includes('\n  "kind": "checkpoint"'), text);
    assert.ok(text.includes('\n  "note": "before refactor"'), text);
    assert.ok(text.includes('\n  "source": "agent"'), text);
    assert.deepEqual(JSON.parse(text), { kind: 'checkpoint', note: 'before refactor', source: 'agent' });
  });

  it('leaves out an empty note', () => {
    assert.deepEqual(JSON.parse(serializeSidecar({ kind: 'disk', note: '' })), { kind: 'disk' });
  });

  it('leaves out a missing note and source', () => {
    assert.deepEqual(JSON.parse(serializeSidecar({ kind: 'original' })), { kind: 'original' });
  });

  it('writes a unicode note so it reads back the same', () => {
    assert.equal(parsedMeta(serializeSidecar({ kind: 'checkpoint', note: 'заметка "в кавычках" ✓' })).note, 'заметка "в кавычках" ✓');
  });

  for (const meta of [
    { kind: 'save', note: 'kept by hand' },
    { kind: 'original' },
    { kind: 'disk', source: 'agent' },
    { kind: 'beforeRestore' },
    { kind: 'checkpoint', note: 'before refactor', source: 'agent' },
  ] as const satisfies readonly VersionMeta[]) {
    it(`round trips ${JSON.stringify(meta)}`, () => {
      assert.deepEqual(plain(parsedMeta(serializeSidecar(meta))), meta);
    });
  }
});

describe('storage sidecar: needsSidecar', () => {
  it('is false for a plain save', () => {
    assert.equal(needsSidecar('save'), false);
  });

  it('is false for a save with an empty note', () => {
    assert.equal(needsSidecar('save', ''), false);
  });

  it('is false for a save with a blank note', () => {
    assert.equal(needsSidecar('save', '   '), false);
  });

  it('is true for a save with a note', () => {
    assert.equal(needsSidecar('save', 'kept by hand'), true);
  });

  it('is true for a save with a source', () => {
    assert.equal(needsSidecar('save', undefined, 'agent'), true);
  });

  for (const kind of VERSION_KINDS.filter((k) => k !== 'save')) {
    it(`is true for kind ${kind}`, () => {
      assert.equal(needsSidecar(kind), true);
    });
  }
});

describe('storage sidecar: a note longer than the part that is shown (HK-35)', () => {
  /** 1,000 code points, the most of a note that is kept and shown. */
  const SHOWN = '𝒜'.repeat(500) + 'b'.repeat(500);

  /** The meta of a checkpoint sidecar with `note`. */
  function withNote(note: string): VersionMeta {
    return parsedMeta(JSON.stringify({ kind: 'checkpoint', note }));
  }

  /** The digest of the whole note a parsed meta carries, if any. */
  function digestOf(meta: VersionMeta): unknown {
    return (meta as { readonly noteDigest?: unknown }).noteDigest;
  }

  it('HK-35: gives a cut note the SHA-256 of the whole trimmed note', () => {
    assert.match(String(digestOf(withNote(`${SHOWN} and more`))), /^[0-9a-f]{64}$/);
  });

  it('HK-35: gives a note of exactly 1,000 code points no digest', () => {
    assert.equal(digestOf(withNote(SHOWN)), undefined);
  });

  it('HK-35: gives a short note no digest', () => {
    assert.equal(digestOf(withNote('before refactor')), undefined);
  });

  it('HK-35: calls two notes different when they differ only after 1,000 code points', () => {
    assert.equal(sameMeta(withNote(`${SHOWN} one`), withNote(`${SHOWN} two`)), false);
  });

  it('HK-35: calls a note of exactly 1,000 code points different from a longer one that starts with it', () => {
    assert.equal(sameMeta(withNote(SHOWN), withNote(`${SHOWN} more`)), false);
  });

  it('HK-35: calls two long notes the same when the whole notes are', () => {
    assert.equal(sameMeta(withNote(`${SHOWN} same`), withNote(`  ${SHOWN} same \n`)), true);
  });

  // JSON reads `\ud800` as a lone surrogate, which UTF-8 can only write as U+FFFD: the digest must see the string as it is.
  it('HK-35: calls two long notes different when their tails differ only as a lone surrogate and U+FFFD', () => {
    const replacement = String.fromCodePoint(0xfffd);
    assert.equal(sameMeta(withNote(`${SHOWN} x\ud800y`), withNote(`${SHOWN} x${replacement}y`)), false);
  });

  it('HK-35: calls two long notes different when their tails differ only as two different lone surrogates', () => {
    assert.equal(sameMeta(withNote(`${SHOWN} x\ud800y`), withNote(`${SHOWN} x\udc00y`)), false);
  });

  it('HK-35: calls two long notes with the same lone surrogate in their tails the same', () => {
    assert.equal(sameMeta(withNote(`${SHOWN} x\ud800y`), withNote(`${SHOWN} x\ud800y`)), true);
  });
});
