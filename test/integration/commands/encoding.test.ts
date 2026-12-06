// Versions that are not UTF-8: history documents show them decoded, and Restore Version keeps the file's encoding and
// byte order mark, or stops before writing anything when the open document and the version differ in encoding. An
// empty version fits any encoding, the version's line endings reach the disk as they are, and closing the file is the
// way to restore a version in another encoding. A UTF-16 mark in front of a body that does not decode without loss
// counts as an unknown encoding.
import * as assert from 'node:assert/strict';
import { commands, Range, Uri, window, workspace, type TextDocument } from 'vscode';
import { COMMANDS } from '../../../src/constants';
import type { HistoryStore } from '../../../src/contracts';
import { formatVersionTime } from '../../../src/core/rules/timeFormat';
import type { HooksTestHooks } from '../../../src/hooks';
import type { Version } from '../../../src/model';
import { historyUri } from '../../../src/shared/historyUri';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, waitFor, type UiCall } from '../hooks/helpers';
import {
  addVersionBytes,
  baseName,
  commandFileBytes,
  diskHex,
  hex,
  stubConfirm,
  TEST_LOCALE,
  uniqueName,
  utf16be,
  utf16le,
  versionTarget,
  waitForDiff,
} from './helpers';

/** Non-ASCII text outside Latin-1 too, so a wrong decoding can't pass by chance. */
const VERSION_TEXT = 'héllo ✓ wörld\n';
const CURRENT_TEXT = 'current café ✓\n';
const UNSAVED_TEXT = 'unsaved ñandú ✓\n';
/** The byte order mark as a character, which a decoder that keeps the mark leaves at the start of the text. */
const BOM_CHAR = String.fromCharCode(0xfeff);
/** U+FFFD, what a decoder puts in place of bytes it can't read. */
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);

describe('restore and history documents of versions that are not UTF-8', () => {
  const cleanup = new Cleanup();
  let store: HistoryStore;
  let hooks: HooksTestHooks;
  let messages: UiCall[];

  beforeEach(async () => {
    ({ store, hooks } = await hooksFixture());
    await closeAllEditors();
    await cleanup.setting('dateLocale', TEST_LOCALE);
    // Node writes in these tests must not turn into `disk` versions.
    await cleanup.setting('captureExternalChanges', 'off');
    messages = recordMessages(cleanup, hooks);
  });

  afterEach(async () => {
    try {
      await closeAllEditors();
      await hooks.idle();
    } finally {
      await cleanup.run();
    }
  });

  /** A file in `alpha/commands` holding `current`, with one older version holding `version`, both as given. */
  async function fileWithVersion(prefix: string, current: Uint8Array, version: Uint8Array): Promise<{ path: string; version: Version }> {
    const path = commandFileBytes(cleanup, store, 'alpha', uniqueName(prefix, '.txt'), current);
    const [kept] = await addVersionBytes(store, path, [version]);
    assert.ok(kept);
    return { path, version: kept };
  }

  /** Opens `path` in the active editor and checks VS Code decoded it to `text`. */
  async function openAs(path: string, text: string): Promise<TextDocument> {
    const document = await workspace.openTextDocument(Uri.file(path));
    await window.showTextDocument(document);
    assert.equal(document.getText(), text, 'setup: VS Code did not decode the file as expected');
    return document;
  }

  async function restore(version: Version): Promise<void> {
    await commands.executeCommand(COMMANDS.restore, versionTarget(version));
    await hooks.idle();
  }

  async function beforeRestoreVersions(path: string): Promise<Version[]> {
    return (await store.listVersions(path)).filter((version) => version.kind === 'beforeRestore');
  }

  function warnings(): string[] {
    return messages.filter((call) => call.method === 'warn').map((call) => call.message);
  }

  /** Text without a byte order mark and without NUL characters, so a raw UTF-16 decode shows up in the message. */
  function assertDecoded(actual: string, expected: string): void {
    assert.equal(actual, expected, `the text was not decoded: ${JSON.stringify(actual)}`);
    assert.ok(!actual.includes(BOM_CHAR) && !actual.includes(String.fromCharCode(0)), `the text keeps a byte order mark or NULs: ${JSON.stringify(actual)}`);
  }

  describe('history documents', () => {
    it('shows the decoded text of a UTF-16 LE version with a byte order mark', async () => {
      const { version } = await fileWithVersion('encoding-open-le', utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));

      const document = await workspace.openTextDocument(historyUri(version.versionPath));

      assertDecoded(document.getText(), VERSION_TEXT);
    });

    it('shows the decoded text of a UTF-16 BE version with a byte order mark', async () => {
      const { version } = await fileWithVersion('encoding-open-be', utf16be(CURRENT_TEXT), utf16be(VERSION_TEXT));

      const document = await workspace.openTextDocument(historyUri(version.versionPath));

      assertDecoded(document.getText(), VERSION_TEXT);
    });

    it('shows the decoded text of a UTF-16 LE version on the left of Compare with Current Version', async () => {
      const { version } = await fileWithVersion('encoding-compare-le', utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));

      await commands.executeCommand(COMMANDS.compareToCurrent, versionTarget(version));
      const diff = await waitForDiff();
      const left = await workspace.openTextDocument(diff.original);

      assertDecoded(left.getText(), VERSION_TEXT);
    });
  });

  describe('Restore Version... to an open UTF-16 LE file', () => {
    it('shows the text of a UTF-16 LE version in the open document', async () => {
      const { path, version } = await fileWithVersion('encoding-restore-text', utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));
      const document = await openAs(path, CURRENT_TEXT);
      stubConfirm(cleanup, hooks, true);

      await restore(version);

      assert.equal(document.getText(), VERSION_TEXT);
      assert.equal(document.isDirty, false, 'the document is left unsaved');
    });

    it('saves the version bytes exactly, keeping UTF-16 LE and the byte order mark', async () => {
      const { path, version } = await fileWithVersion('encoding-restore-bytes', utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));
      await openAs(path, CURRENT_TEXT);
      stubConfirm(cleanup, hooks, true);

      await restore(version);

      assert.equal(diskHex(path), hex(utf16le(VERSION_TEXT)));
    });

    it('brings the old text back with one undo', async () => {
      const { path, version } = await fileWithVersion('encoding-restore-undo', utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));
      const document = await openAs(path, CURRENT_TEXT);
      stubConfirm(cleanup, hooks, true);
      await restore(version);
      assert.equal(document.getText(), VERSION_TEXT, 'setup: restore did not replace the text');

      await window.showTextDocument(document);
      await commands.executeCommand('undo');

      await waitFor(() => document.getText() === CURRENT_TEXT, 'undo to bring back the old text', 4000);
    });

    it('keeps the disk bytes of a clean UTF-16 LE document as the beforeRestore version', async () => {
      const { path, version } = await fileWithVersion('encoding-safety-clean', utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));
      await openAs(path, CURRENT_TEXT);
      stubConfirm(cleanup, hooks, true);

      await restore(version);

      const [kept] = await beforeRestoreVersions(path);
      assert.ok(kept, 'no beforeRestore version');
      assert.equal(hex(await store.readVersion(kept)), hex(utf16le(CURRENT_TEXT)));
    });

    /** An open UTF-16 LE file with `UNSAVED_TEXT` typed over its text, restored to its older version. */
    async function restoreDirtyUtf16(prefix: string): Promise<{ path: string; document: TextDocument }> {
      const { path, version } = await fileWithVersion(prefix, utf16le(CURRENT_TEXT), utf16le(VERSION_TEXT));
      const document = await openAs(path, CURRENT_TEXT);
      const editor = window.activeTextEditor;
      assert.ok(editor);
      const whole = new Range(document.positionAt(0), document.positionAt(document.getText().length));
      assert.ok(await editor.edit((builder) => builder.replace(whole, UNSAVED_TEXT)), 'setup: edit failed');
      assert.ok(document.isDirty, 'setup: the document is not dirty');
      stubConfirm(cleanup, hooks, true);
      await restore(version);
      return { path, document };
    }

    it('keeps the unsaved text of a dirty UTF-16 LE document as UTF-16 LE with a byte order mark', async () => {
      const { path } = await restoreDirtyUtf16('encoding-safety-dirty');

      const [kept] = await beforeRestoreVersions(path);
      assert.ok(kept, 'no beforeRestore version');
      assert.equal(hex(await store.readVersion(kept)), hex(utf16le(UNSAVED_TEXT)));
    });

    // The editor stays open between the two restores: the second one goes through the open-document path too.
    it('gets the unsaved text back as the same bytes by restoring its beforeRestore version', async () => {
      const { path, document } = await restoreDirtyUtf16('encoding-safety-roundtrip');
      const safety = await beforeRestoreVersions(path);
      assert.equal(safety.length, 1, 'setup: no single beforeRestore version');
      const [kept] = safety;
      assert.ok(kept);

      await restore(kept);

      assert.equal(document.getText(), UNSAVED_TEXT);
      assert.equal(diskHex(path), hex(utf16le(UNSAVED_TEXT)));
    });
  });

  describe('Restore Version... when the open document and the version differ in encoding', () => {
    /** An open UTF-8 file holding `CURRENT_TEXT` and a version holding `versionBytes`, after Restore Version... of it. */
    async function restoreToOpenUtf8(prefix: string, versionBytes: Uint8Array): Promise<{ path: string; version: Version; document: TextDocument }> {
      const { path, version } = await fileWithVersion(prefix, new TextEncoder().encode(CURRENT_TEXT), versionBytes);
      const document = await openAs(path, CURRENT_TEXT);
      stubConfirm(cleanup, hooks, true);
      await restore(version);
      return { path, version, document };
    }

    /** The warning Restore gives when the open file and the version differ in encoding. */
    function mismatchWarning(path: string, version: Version, versionEncoding: string): string {
      const name = baseName(path);
      const time = formatVersionTime(version.time, TEST_LOCALE);
      return (
        `${name} is open as UTF-8, and its version from ${time} is ${versionEncoding}. Nothing was restored. ` +
        `Close ${name} and run Restore again to write the version's bytes as they are.`
      );
    }

    it('leaves an open UTF-8 document and its file alone when the version is UTF-16 LE', async () => {
      const { path, document } = await restoreToOpenUtf8('encoding-mismatch-file', utf16le(VERSION_TEXT));

      assert.equal(document.getText(), CURRENT_TEXT);
      assert.equal(document.isDirty, false, 'the document was changed');
      assert.equal(diskHex(path), hex(new TextEncoder().encode(CURRENT_TEXT)));
    });

    it('keeps no beforeRestore version when the open document and the version differ in encoding', async () => {
      const { path } = await restoreToOpenUtf8('encoding-mismatch-history', utf16le(VERSION_TEXT));

      assert.deepEqual(await beforeRestoreVersions(path), []);
    });

    it('warns that a UTF-16 LE version was not restored to a file open as UTF-8 and says to close it first', async () => {
      const { path, version } = await restoreToOpenUtf8('encoding-mismatch-warn', utf16le(VERSION_TEXT));

      assert.deepEqual(warnings(), [mismatchWarning(path, version, 'UTF-16 LE')], `messages: ${JSON.stringify(messages)}`);
    });

    it('calls a version that is neither valid UTF-8 nor marked by a byte order mark an unknown encoding', async () => {
      // "café" in Latin-1: 0xE9 alone is not valid UTF-8.
      const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
      const { path, version } = await restoreToOpenUtf8('encoding-mismatch-unknown', latin1);

      assert.deepEqual(warnings(), [mismatchWarning(path, version, 'an unknown encoding')], `messages: ${JSON.stringify(messages)}`);
    });

    it('leaves an open UTF-8 document alone when the version is in an unknown encoding', async () => {
      const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
      const { path, document } = await restoreToOpenUtf8('encoding-mismatch-unknown-file', latin1);

      assert.equal(document.getText(), CURRENT_TEXT);
      assert.equal(diskHex(path), hex(new TextEncoder().encode(CURRENT_TEXT)));
    });
  });

  describe('Restore Version... of an empty version to an open file with a byte order mark', () => {
    const cases: readonly { readonly label: string; readonly encode: (text: string) => Uint8Array; readonly mark: string }[] = [
      { label: 'UTF-16 LE', encode: utf16le, mark: 'fffe' },
      { label: 'UTF-8 with BOM', encode: (text) => new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]), mark: 'efbbbf' },
    ];

    for (const { label, encode, mark } of cases) {
      /** An open file in this case's encoding holding `CURRENT_TEXT`, after Restore Version... of an empty version. */
      async function restoreEmpty(prefix: string): Promise<{ path: string; document: TextDocument }> {
        const { path, version } = await fileWithVersion(prefix, encode(CURRENT_TEXT), new Uint8Array(0));
        const document = await openAs(path, CURRENT_TEXT);
        stubConfirm(cleanup, hooks, true);
        await restore(version);
        return { path, document };
      }

      it(`empties an open ${label} document and saves it when the version is empty`, async () => {
        const { path, document } = await restoreEmpty(`encoding-empty-${mark}`);

        assert.equal(document.getText(), '', `the document was not emptied, messages: ${JSON.stringify(messages)}`);
        assert.equal(document.isDirty, false, 'the document is left unsaved');
        assert.ok(['', mark].includes(diskHex(path)), `the file on disk still holds text: ${diskHex(path)}`);
      });

      it(`gives no warning when an empty version is restored to an open ${label} file`, async () => {
        await restoreEmpty(`encoding-empty-warn-${mark}`);

        assert.deepEqual(warnings(), [], `messages: ${JSON.stringify(messages)}`);
      });
    }
  });

  describe("Restore Version... gives the version the open file's line ending", () => {
    const LF_TEXT = 'first line ✓\nsecond line\n';
    const CRLF_TEXT = 'first line ✓\r\nsecond line\r\n';
    const OLD_LF = 'old café\nold line\n';
    const OLD_CRLF = 'old café\r\nold line\r\n';

    /** An open UTF-8 file holding `current`, after Restore Version... of a UTF-8 version holding `version`. */
    async function restoreText(prefix: string, current: string, version: string): Promise<{ path: string; document: TextDocument }> {
      const encoder = new TextEncoder();
      const file = await fileWithVersion(prefix, encoder.encode(current), encoder.encode(version));
      const document = await openAs(file.path, current);
      stubConfirm(cleanup, hooks, true);
      await restore(file.version);
      return { path: file.path, document };
    }

    it('saves a CRLF version with LF into a document open with LF', async () => {
      const { path } = await restoreText('eol-crlf-bytes', OLD_LF, CRLF_TEXT);

      assert.equal(diskHex(path), hex(new TextEncoder().encode(LF_TEXT)));
    });

    it('saves an LF version with CRLF into a document open with CRLF', async () => {
      const { path } = await restoreText('eol-lf-bytes', OLD_CRLF, LF_TEXT);

      assert.equal(diskHex(path), hex(new TextEncoder().encode(CRLF_TEXT)));
    });

    it('brings the old LF text back with one undo after a CRLF version was restored', async () => {
      const { document } = await restoreText('eol-crlf-undo', OLD_LF, CRLF_TEXT);
      assert.equal(document.getText().replace(/\r\n/g, '\n'), LF_TEXT, 'setup: restore did not replace the text');

      await window.showTextDocument(document);
      await commands.executeCommand('undo');

      await waitFor(() => document.getText() === OLD_LF, 'undo to bring back the old LF text', 4000).catch(() => {
        assert.equal(JSON.stringify(document.getText()), JSON.stringify(OLD_LF), 'the text after one undo');
      });
    });

    it('brings the old CRLF text back with one undo after an LF version was restored', async () => {
      const { document } = await restoreText('eol-lf-undo', OLD_CRLF, LF_TEXT);
      assert.equal(document.getText().replace(/\r\n/g, '\n'), LF_TEXT, 'setup: restore did not replace the text');

      await window.showTextDocument(document);
      await commands.executeCommand('undo');

      await waitFor(() => document.getText() === OLD_CRLF, 'undo to bring back the old CRLF text', 4000).catch(() => {
        assert.equal(JSON.stringify(document.getText()), JSON.stringify(OLD_CRLF), 'the text after one undo');
      });
    });
  });

  describe('Restore Version... again after closing a file open in another encoding', () => {
    /** Whether VS Code still holds a text document of `path`, which makes Restore take the open-document path. */
    function documentOpen(path: string): boolean {
      return workspace.textDocuments.some((document) => document.uri.scheme === 'file' && document.uri.fsPath === path && !document.isClosed);
    }

    /**
     * A UTF-8 file opened the way a user opens it, a UTF-16 LE version refused because of the encoding, then the editor
     * closed and Restore Version... run again on the same version, as the warning says.
     */
    async function restoreAfterClosing(prefix: string): Promise<{ path: string }> {
      const { path, version } = await fileWithVersion(prefix, new TextEncoder().encode(CURRENT_TEXT), utf16le(VERSION_TEXT));
      await commands.executeCommand('vscode.open', Uri.file(path));
      await waitFor(() => window.activeTextEditor?.document.uri.fsPath === path, 'the file to open in an editor', 4000);
      stubConfirm(cleanup, hooks, true);
      await restore(version);
      assert.equal(warnings().length, 1, `setup: the first Restore did not warn once, messages: ${JSON.stringify(messages)}`);
      assert.equal(diskHex(path), hex(new TextEncoder().encode(CURRENT_TEXT)), 'setup: the first Restore changed the file');

      await closeAllEditors();
      await waitFor(() => !documentOpen(path), 'VS Code to let go of the closed document', 8000);
      await restore(version);
      return { path };
    }

    it('writes the bytes of the UTF-16 LE version as they are once the UTF-8 file is closed', async () => {
      const { path } = await restoreAfterClosing('encoding-recover-bytes');

      assert.equal(diskHex(path), hex(utf16le(VERSION_TEXT)));
    });

    it('keeps the old UTF-8 bytes as the beforeRestore version once the UTF-8 file is closed', async () => {
      const { path } = await restoreAfterClosing('encoding-recover-safety');

      const safety = await beforeRestoreVersions(path);
      assert.equal(safety.length, 1, 'no single beforeRestore version');
      const [kept] = safety;
      assert.ok(kept);
      assert.equal(hex(await store.readVersion(kept)), hex(new TextEncoder().encode(CURRENT_TEXT)));
    });
  });

  describe('Restore Version... to a file that is not open', () => {
    it('writes the bytes of a UTF-16 LE version as they are', async () => {
      const { path, version } = await fileWithVersion('encoding-closed', new TextEncoder().encode(CURRENT_TEXT), utf16le(VERSION_TEXT));
      stubConfirm(cleanup, hooks, true);

      await restore(version);

      assert.equal(diskHex(path), hex(utf16le(VERSION_TEXT)));
    });
  });

  // A byte order mark names the encoding only when the body after it decodes without loss. A UTF-16 body of odd length
  // or with an unpaired surrogate would come back with U+FFFD in it, so such a version counts as an unknown encoding.
  describe('Restore Version... of a version with a UTF-16 LE mark whose body does not decode without loss', () => {
    const ODD_TEXT = 'hi ünïcode';
    /** `FF FE`, the UTF-16 LE units of `ODD_TEXT`, then one byte `21` that is half a code unit. */
    const ODD_LENGTH = new Uint8Array([...utf16le(ODD_TEXT), 0x21]);
    /** `FF FE`, "hi", a lone high surrogate D800, then "!": the surrogate has no low half after it. */
    const UNPAIRED_SURROGATE = new Uint8Array([...utf16le('hi'), 0x00, 0xd8, 0x21, 0x00]);

    /** The warning Restore gives when a file open as UTF-16 LE gets a version in an unknown encoding. */
    function unknownWarning(path: string, version: Version): string {
      const name = baseName(path);
      const time = formatVersionTime(version.time, TEST_LOCALE);
      return (
        `${name} is open as UTF-16 LE, and its version from ${time} is an unknown encoding. Nothing was restored. ` +
        `Close ${name} and run Restore again to write the version's bytes as they are.`
      );
    }

    /** An open UTF-16 LE file holding `CURRENT_TEXT` and a version holding `versionBytes`, after Restore Version... of it. */
    async function restoreToOpenUtf16(prefix: string, versionBytes: Uint8Array): Promise<{ path: string; version: Version; document: TextDocument }> {
      const { path, version } = await fileWithVersion(prefix, utf16le(CURRENT_TEXT), versionBytes);
      const document = await openAs(path, CURRENT_TEXT);
      stubConfirm(cleanup, hooks, true);
      await restore(version);
      return { path, version, document };
    }

    it('leaves an open UTF-16 LE document and its file alone when the version has an odd byte after its UTF-16 LE body', async () => {
      const { path, document } = await restoreToOpenUtf16('encoding-lossy-odd-file', ODD_LENGTH);

      assert.equal(diskHex(path), hex(utf16le(CURRENT_TEXT)), 'the file on disk was changed');
      assert.equal(document.getText(), CURRENT_TEXT, 'the document text was changed');
      assert.equal(document.isDirty, false, 'the document was left dirty');
    });

    it('keeps no beforeRestore version when the version has an odd byte after its UTF-16 LE body', async () => {
      const { path } = await restoreToOpenUtf16('encoding-lossy-odd-history', ODD_LENGTH);

      assert.deepEqual(await beforeRestoreVersions(path), []);
    });

    it('warns that a version with an odd byte after its UTF-16 LE body is an unknown encoding and says to close the file and restore again', async () => {
      const { path, version } = await restoreToOpenUtf16('encoding-lossy-odd-warn', ODD_LENGTH);

      assert.deepEqual(warnings(), [unknownWarning(path, version)], `messages: ${JSON.stringify(messages)}`);
    });

    it('leaves an open UTF-16 LE document and its file alone when the version has an unpaired surrogate', async () => {
      const { path, document } = await restoreToOpenUtf16('encoding-lossy-surrogate-file', UNPAIRED_SURROGATE);

      assert.equal(diskHex(path), hex(utf16le(CURRENT_TEXT)), 'the file on disk was changed');
      assert.equal(document.getText(), CURRENT_TEXT, 'the document text was changed');
      assert.equal(document.isDirty, false, 'the document was left dirty');
    });

    it('writes the bytes of a version with an odd byte after its UTF-16 LE body as they are when the file is not open', async () => {
      const { path, version } = await fileWithVersion('encoding-lossy-odd-closed', utf16le(CURRENT_TEXT), ODD_LENGTH);
      stubConfirm(cleanup, hooks, true);

      await restore(version);

      assert.equal(diskHex(path), hex(ODD_LENGTH));
    });

    it('shows a version with an odd byte after its UTF-16 LE body decoded as UTF-16 LE, with U+FFFD for the odd byte', async () => {
      const { version } = await fileWithVersion('encoding-lossy-odd-document', utf16le(CURRENT_TEXT), ODD_LENGTH);

      const document = await workspace.openTextDocument(historyUri(version.versionPath));

      assertDecoded(document.getText(), ODD_TEXT + REPLACEMENT_CHAR);
    });
  });
});
