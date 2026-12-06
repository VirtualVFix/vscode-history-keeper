// A fake `gh` for driving scripts/release-github.mjs in the unit tests. It keeps one GitHub Release in a JSON file
// and logs every call, so a test can set up what an earlier, interrupted attempt left behind and check what the
// script did about it. Shared by releaseScript.test.ts and workflows.test.ts; not a test file, so mocha skips it.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

/** The release script the fake serves. */
export const RELEASE_SCRIPT = path.resolve(__dirname, '../../../..', 'scripts', 'release-github.mjs');

/** One asset of the fake release. */
export interface FakeAsset {
  name: string;
  /** The stored bytes, base64. */
  content: string;
  /**
   * `uploaded` once complete. GitHub also reports `starter` and `open` for an upload that never finished; such an
   * asset can't be downloaded.
   */
  state?: 'uploaded' | 'starter' | 'open';
}

/** The one GitHub Release the fake knows. */
export interface FakeRelease {
  tag: string;
  isDraft: boolean;
  title: string;
  notes: string;
  assets: FakeAsset[];
}

/** How `gh release upload` behaves: store the file, store half of it and succeed, or store half and fail. */
export type UploadMode = 'ok' | 'truncate' | 'interrupt';

/** How `gh release edit` treats a notes change (`--notes-file` or `--notes`): apply it, or fail and change nothing. */
export type NotesEditMode = 'ok' | 'fail';

/** Everything the fake keeps between calls. */
export interface FakeGhState {
  release: FakeRelease | null;
  uploadMode: UploadMode;
  /** How a notes edit behaves. Defaults to `ok`. */
  notesEditMode?: NotesEditMode;
  /**
   * How many of the next `gh release download` calls fail with a network error before they reach the release, as
   * when GitHub is briefly unreachable. Each failure counts it down; -1 fails every download. Defaults to none.
   */
  downloadFailures?: number;
  /**
   * How many of the next downloads of an uploaded asset write half of its bytes to the destination and then fail, as
   * when the connection drops mid-body. Counted like `downloadFailures`; -1 for all. Defaults to none.
   */
  partialDownloadFailures?: number;
}

/** A fake gh installed in a folder. */
export interface FakeGh {
  /** The folder to put first on PATH. */
  bin: string;
  /** What the process running gh needs in its environment. */
  env: Record<string, string>;
  /** The state after the calls so far. */
  state(): FakeGhState;
  /** The arguments of every call, in order. */
  calls(): string[][];
}

// Plain CommonJS, run by the node that runs the tests. Supports `gh release view|create|upload|download|edit`
// with the flags gh has for them; anything else fails, so the script can't lean on a command the fake lacks.
const FAKE_GH_SOURCE = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\n');
const statePath = process.env.FAKE_GH_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
function save() {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
}
function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}
const SHORT = { '-q': '--jq', '-p': '--pattern', '-D': '--dir', '-O': '--output', '-t': '--title', '-F': '--notes-file', '-n': '--notes', '-R': '--repo', '-d': '--draft' };
const WITH_VALUE = new Set(['--json', '--jq', '--pattern', '--dir', '--output', '--title', '--notes-file', '--notes', '--repo', '--target', '--template']);
const positional = [];
const flags = new Map();
const patterns = [];
for (let i = 0; i < args.length; i++) {
  let arg = args[i];
  let value;
  const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
  if (eq > 0) {
    value = arg.slice(eq + 1);
    arg = arg.slice(0, eq);
  }
  if (!arg.startsWith('-') || arg === '-') {
    positional.push(arg);
    continue;
  }
  arg = SHORT[arg] || arg;
  if (value === undefined && WITH_VALUE.has(arg)) {
    i++;
    value = args[i];
    if (value === undefined) fail('flag needs an argument: ' + arg);
  }
  if (arg === '--pattern') patterns.push(value);
  else flags.set(arg, value === undefined ? true : value);
}
function bool(flag) {
  const value = flags.get(flag);
  return value === true || value === 'true';
}
function text(flag) {
  const value = flags.get(flag);
  return typeof value === 'string' ? value : undefined;
}
function bytesOf(asset) {
  return Buffer.from(asset.content, 'base64');
}
function globToRegExp(glob) {
  return new RegExp('^' + glob.replace(/[.+^$()|{}\[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
}
function upload(target, spec, clobber) {
  const file = spec.split('#')[0];
  if (!fs.existsSync(file)) fail('no such file: ' + file);
  const name = path.basename(file);
  const at = target.assets.findIndex((a) => a.name === name);
  if (at >= 0 && !clobber) fail('asset under the same name already exists: ' + name);
  const bytes = fs.readFileSync(file);
  const stored = state.uploadMode === 'ok' ? bytes : bytes.subarray(0, Math.floor(bytes.length / 2));
  if (at >= 0) target.assets.splice(at, 1);
  target.assets.push({ name, content: stored.toString('base64'), state: 'uploaded' });
  save();
  if (state.uploadMode === 'interrupt') fail('upload interrupted: ' + name);
}
const [group, command, tag, ...files] = positional;
if (group !== 'release') fail('fake gh: unsupported command: ' + args.join(' '));
if (flags.has('--jq')) fail('fake gh: --jq is not supported here, parse the --json output instead');
const found = state.release !== null && state.release.tag === tag ? state.release : null;
switch (command) {
  case 'view': {
    if (!found) fail('release not found');
    const json = text('--json');
    if (json === undefined) {
      process.stdout.write('title:\t' + found.title + '\ndraft:\t' + found.isDraft + '\n');
      break;
    }
    const fields = {
      isDraft: () => found.isDraft,
      tagName: () => found.tag,
      name: () => found.title,
      body: () => found.notes,
      isPrerelease: () => false,
      assets: () =>
        found.assets.map((a) => ({
          name: a.name,
          size: bytesOf(a).length,
          state: a.state || 'uploaded',
          contentType: 'application/octet-stream',
          url: 'https://example.invalid/' + a.name,
        })),
    };
    const out = {};
    for (const raw of json.split(',')) {
      const field = raw.trim();
      if (!Object.prototype.hasOwnProperty.call(fields, field)) fail('Unknown JSON field: "' + field + '"');
      out[field] = fields[field]();
    }
    process.stdout.write(JSON.stringify(out) + '\n');
    break;
  }
  case 'create': {
    if (state.release !== null) fail('a release with the same tag name already exists: ' + state.release.tag);
    let notes = text('--notes') || '';
    const notesFile = text('--notes-file');
    if (notesFile !== undefined) {
      if (!fs.existsSync(notesFile)) fail('no such file: ' + notesFile);
      notes = fs.readFileSync(notesFile, 'utf8');
    }
    state.release = { tag, isDraft: bool('--draft'), title: text('--title') || tag, notes, assets: [] };
    save();
    for (const file of files) upload(state.release, file, false);
    break;
  }
  case 'upload': {
    if (!found) fail('release not found');
    for (const file of files) upload(found, file, bool('--clobber'));
    break;
  }
  case 'download': {
    // A network failure: it says nothing about the asset, whatever its state.
    const failures = typeof state.downloadFailures === 'number' ? state.downloadFailures : 0;
    if (failures !== 0) {
      if (failures > 0) {
        state.downloadFailures = failures - 1;
        save();
      }
      fail('HTTP 502: Bad Gateway (https://api.github.com/repos/owner/repo/releases/assets/1)');
    }
    if (!found) fail('release not found');
    const matching = found.assets.filter((a) => patterns.length === 0 || patterns.some((p) => globToRegExp(p).test(a.name)));
    if (matching.length === 0) fail('no assets match the file pattern');
    const output = text('--output');
    for (const a of matching) {
      if ((a.state || 'uploaded') !== 'uploaded') fail('asset ' + a.name + ' is not ready to download');
      if (output === '-') {
        process.stdout.write(bytesOf(a));
        continue;
      }
      const dest = output !== undefined ? output : path.join(text('--dir') || '.', a.name);
      if (fs.existsSync(dest)) {
        if (bool('--skip-existing')) continue;
        if (!bool('--clobber')) fail(dest + ' already exists');
      }
      fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
      const partial = typeof state.partialDownloadFailures === 'number' ? state.partialDownloadFailures : 0;
      if (partial !== 0) {
        if (partial > 0) {
          state.partialDownloadFailures = partial - 1;
          save();
        }
        const bytes = bytesOf(a);
        fs.writeFileSync(dest, bytes.subarray(0, Math.floor(bytes.length / 2)));
        fail('unexpected EOF while downloading ' + a.name);
      }
      fs.writeFileSync(dest, bytesOf(a));
    }
    break;
  }
  case 'edit': {
    if (!found) fail('release not found');
    // Every check comes before any change, so a failed edit leaves the release as it was.
    let notes = text('--notes');
    const notesFile = text('--notes-file');
    if (notesFile !== undefined) {
      if (!fs.existsSync(notesFile)) fail('no such file: ' + notesFile);
      notes = fs.readFileSync(notesFile, 'utf8');
    }
    if (notes !== undefined && state.notesEditMode === 'fail') fail('HTTP 502: the notes of ' + tag + ' could not be updated');
    if (notes !== undefined) found.notes = notes;
    if (flags.has('--draft')) found.isDraft = bool('--draft');
    if (text('--title') !== undefined) found.title = text('--title');
    save();
    break;
  }
  default:
    fail('fake gh: unsupported command: ' + args.join(' '));
}
`;

/** Quotes a value for sh. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Installs a fake gh under `dir` (which must exist) with the given starting state. */
export function installFakeGh(dir: string, initial: FakeGhState): FakeGh {
  const bin = path.join(dir, 'fake-gh-bin');
  mkdirSync(bin, { recursive: true });
  const source = path.join(dir, 'fake-gh.cjs');
  const statePath = path.join(dir, 'fake-gh-state.json');
  const logPath = path.join(dir, 'fake-gh.log');
  writeFileSync(source, FAKE_GH_SOURCE);
  writeFileSync(statePath, `${JSON.stringify(initial, null, 2)}\n`);
  writeFileSync(logPath, '');
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(source)} "$@"\n`, { mode: 0o755 });
  return {
    bin,
    env: { FAKE_GH_STATE: statePath, FAKE_GH_LOG: logPath },
    state: () => JSON.parse(readFileSync(statePath, 'utf8')) as FakeGhState,
    calls: () =>
      readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as string[]),
  };
}

/** A fake asset holding `bytes`. */
export function fakeAsset(name: string, bytes: Buffer, state: FakeAsset['state'] = 'uploaded'): FakeAsset {
  return { name, content: bytes.toString('base64'), state };
}

/** The bytes a fake asset holds. */
export function assetBytes(asset: FakeAsset): Buffer {
  return Buffer.from(asset.content, 'base64');
}

/** Hex SHA-256 of some bytes. */
export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
