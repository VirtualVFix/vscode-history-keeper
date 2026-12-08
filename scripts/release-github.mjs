// Used by the release workflow: the parts of a release that must survive an interrupted run and a re-run.
// Plain node with no dependencies, so the release job (the only one with write access) runs no npm and no
// package script or dependency sees its token. It runs `git` and `gh` without a shell.
//
// Usage:
//   node scripts/release-github.mjs record <vsix> <json>
//     Build job. Writes { "name", "sha256" } of the .vsix to <json>, so the release job can tell the file it
//     publishes from the file that was built and tested.
//   node scripts/release-github.mjs verify <version> [<record>]
//     Release job and publish job, before they use the .vsix. <record> (default release-asset.json) must name
//     <name>-<version>.vsix, with <name> from ./package.json and <version> as given. That must be the only .vsix in
//     the working directory, and its SHA-256 must be the recorded one. Then the extension/package.json inside the
//     .vsix must have <version> and hold the same name, publisher, main, engines and contributes as ./package.json.
//     Runs no git and no gh.
//   node scripts/release-github.mjs check-tag <version>
//     Release job, before the push. Runs the same check as verify first. When tag v<version> already exists (an
//     earlier attempt pushed and then failed), it must be ours: a commit on main (reachable from the fetched
//     refs/remotes/origin/main) with exactly one parent, the tested commit ($GITHUB_SHA), changing only
//     package.json, package-lock.json and CHANGELOG.md, and holding exactly the bytes the build made. Then it
//     appends tagged=true to $GITHUB_OUTPUT, so the push is skipped.
//   node scripts/release-github.mjs github-release <version>
//     Release job, after the push. Runs the same check as verify before any gh call. Makes sure GitHub Release
//     v<version> holds the recorded .vsix and the notes of release-notes.md (an existing release with other notes
//     gets them replaced; one trailing newline more or less doesn't count), then publishes it. Needs GH_TOKEN,
//     release-notes.md and release-asset.json in the working directory. A failed download of the listed asset is
//     retried, then the run stops without replacing the asset or publishing: only a missing or unfinished asset or
//     confirmed wrong bytes are replaced.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inflateRawSync } from 'node:zlib';

const RECORD_FILE = 'release-asset.json';
const NOTES_FILE = 'release-notes.md';
// A listed asset that won't download gets this many attempts, with pauses of 1 s, 2 s, ... between them.
const DOWNLOAD_ATTEMPTS = 3;
// The files the release commit changes, and the only ones a tag of ours may differ in.
const RELEASE_FILES = ['package.json', 'package-lock.json', 'CHANGELOG.md'];
// The branch a release commit must be on, as the release job's checkout fetches it.
const MAIN_REF = 'refs/remotes/origin/main';
// The manifest the packager embeds in the .vsix.
const MANIFEST_ENTRY = 'extension/package.json';
// The fields of the embedded manifest that a release depends on, and that must be the ones of ./package.json: who the
// extension is, what it runs and what it adds to VS Code. The packager's only rewrite of the embedded package.json is
// the version, which is why the version is compared with the candidate <version> and not with ./package.json (in the
// publish job that file is the tested commit's, one version behind). Fields the packager adds are not compared.
const MANIFEST_FIELDS = ['name', 'publisher', 'main', 'engines', 'contributes'];

/** An expected failure: its message is the whole report, with no stack trace. */
class Failure extends Error {}

/** A failed git or gh call. `stderr` lets a caller tell "not found" from other errors. */
class CommandFailure extends Failure {
  constructor(message, stderr) {
    super(message);
    this.stderr = stderr;
  }
}

function fail(message) {
  throw new Failure(message);
}

function sha256Of(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Runs a program with an argument array, never through a shell. Returns stdout as a Buffer. */
function run(program, args) {
  try {
    return execFileSync(program, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (error.code === 'ENOENT') {
      fail(`${program} is not installed.`);
    }
    const stderr = String(error.stderr ?? '').trim();
    const command = [program, ...args.slice(0, 3)].join(' ');
    throw new CommandFailure(`${command} failed${stderr ? `: ${stderr}` : '.'}`, stderr);
  }
}

const git = (...args) => run('git', args).toString('utf8').trim();
const gh = (...args) => run('gh', args).toString('utf8');

/** Reads the record file and checks its name and digest are well formed. */
function readRecord(recordFile) {
  if (!existsSync(recordFile)) {
    fail(`${recordFile} is missing.`);
  }
  let record;
  try {
    record = JSON.parse(readFileSync(recordFile, 'utf8'));
  } catch {
    fail(`${recordFile} is not valid JSON.`);
  }
  const { name, sha256 } = record ?? {};
  // A plain .vsix name that can't be read as a gh option: it goes to `gh release upload` and `download` as an argument.
  if (typeof name !== 'string' || !/^[\w.-]+\.vsix$/.test(name) || name.startsWith('-')) {
    fail(`${recordFile} needs a "name" of letters, digits, "_", "." and "-" that ends in .vsix and doesn't start with "-".`);
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    fail(`${recordFile} needs a "sha256" of 64 lowercase hex digits.`);
  }
  return { name, sha256 };
}

/** Whether a parsed JSON value is an object: not null, not an array. */
function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** ./package.json as an object. In the publish job its version is the tested commit's, so only the other fields count. */
function readPackageJson() {
  if (!existsSync('package.json')) {
    fail('package.json is missing.');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  } catch {
    fail('package.json is not valid JSON.');
  }
  if (!isJsonObject(manifest)) {
    fail('package.json is not a JSON object.');
  }
  return manifest;
}

/** The "name" of ./package.json. */
function packageName() {
  const { name } = readPackageJson();
  if (typeof name !== 'string' || name === '') {
    fail('package.json has no "name".');
  }
  return name;
}

/** The names of the .vsix files in the working directory, sorted. */
function localVsixFiles() {
  return readdirSync('.', { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.vsix'))
    .map((entry) => entry.name)
    .sort();
}

const ZIP_END_OF_DIRECTORY = 0x06054b50;
const ZIP_DIRECTORY_ENTRY = 0x02014b50;
const ZIP_LOCAL_ENTRY = 0x04034b50;
// The fixed sizes of the three records, before their variable-length fields.
const ZIP_END_OF_DIRECTORY_SIZE = 22;
const ZIP_DIRECTORY_ENTRY_SIZE = 46;
const ZIP_LOCAL_ENTRY_SIZE = 30;

/**
 * The entries called `entryName` in a zip archive, as { method, compressedSize, offset } from its central directory.
 * The local headers can't be trusted for sizes: the packager leaves them 0 and writes the real ones after the data.
 * Throws a plain Error when the bytes are not a zip archive this reader handles.
 */
function findZipEntries(archive, entryName) {
  // The end record is the last bytes of the archive, or sits before a comment of up to 65535 bytes.
  const last = archive.length - ZIP_END_OF_DIRECTORY_SIZE;
  let end = -1;
  for (let at = last; at >= Math.max(0, last - 0xffff); at -= 1) {
    if (archive.readUInt32LE(at) === ZIP_END_OF_DIRECTORY) {
      end = at;
      break;
    }
  }
  if (end < 0) {
    throw new Error('no zip end record');
  }
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) {
    throw new Error('zip64 archives are not supported');
  }
  const found = [];
  for (let i = 0; i < count; i += 1) {
    if (archive.readUInt32LE(at) !== ZIP_DIRECTORY_ENTRY) {
      throw new Error('bad zip directory');
    }
    const nameLength = archive.readUInt16LE(at + 28);
    const nameStart = at + ZIP_DIRECTORY_ENTRY_SIZE;
    const name = archive.toString('utf8', nameStart, nameStart + nameLength);
    if (name === entryName) {
      found.push({ method: archive.readUInt16LE(at + 10), compressedSize: archive.readUInt32LE(at + 20), offset: archive.readUInt32LE(at + 42) });
    }
    at = nameStart + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
  }
  return found;
}

/** The uncompressed bytes of a zip entry found by findZipEntries: stored or deflated. */
function readZipEntry(archive, { method, compressedSize, offset }) {
  if (archive.readUInt32LE(offset) !== ZIP_LOCAL_ENTRY) {
    throw new Error('bad zip entry header');
  }
  const start = offset + ZIP_LOCAL_ENTRY_SIZE + archive.readUInt16LE(offset + 26) + archive.readUInt16LE(offset + 28);
  const data = archive.subarray(start, start + compressedSize);
  if (data.length !== compressedSize) {
    throw new Error('zip entry is cut off');
  }
  if (method === 0) {
    return data;
  }
  if (method === 8) {
    return inflateRawSync(data);
  }
  throw new Error(`zip method ${method} is not supported`);
}

/** The parsed extension/package.json of the .vsix `name`, as the packager embedded it. */
function readEmbeddedManifest(name) {
  const archive = readFileSync(name);
  let entries;
  try {
    entries = findZipEntries(archive, MANIFEST_ENTRY);
  } catch (error) {
    fail(`${name} is not a readable zip archive: ${error.message}.`);
  }
  if (entries.length === 0) {
    fail(`${name} has no ${MANIFEST_ENTRY}.`);
  }
  // Two entries of one name leave it open which one a reader takes.
  if (entries.length > 1) {
    fail(`${name} holds ${MANIFEST_ENTRY} ${entries.length} times.`);
  }
  // The directory can be fine while the entry it points at is broken: that is a broken archive, not a bad manifest.
  let text;
  try {
    text = readZipEntry(archive, entries[0]).toString('utf8');
  } catch (error) {
    fail(`${name} is not a readable zip archive: ${error.message}.`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    fail(`${MANIFEST_ENTRY} in ${name} can't be read as JSON: ${error.message}.`);
  }
  if (!isJsonObject(manifest)) {
    fail(`${MANIFEST_ENTRY} in ${name} is not a JSON object.`);
  }
  return manifest;
}

/** Fails unless the manifest inside the .vsix is the one of the release: <version> and the approved fields. */
function checkEmbeddedManifest(name, version) {
  const embedded = readEmbeddedManifest(name);
  if (embedded.version !== version) {
    fail(`${MANIFEST_ENTRY} in ${name} has version ${JSON.stringify(embedded.version)}, not ${version}.`);
  }
  const approved = readPackageJson();
  for (const field of MANIFEST_FIELDS) {
    // JSON values, so key order and formatting are free. A field missing on both sides is equal.
    if (!isDeepStrictEqual(embedded[field], approved[field])) {
      fail(`${MANIFEST_ENTRY} in ${name} differs from package.json in "${field}".`);
    }
  }
}

/**
 * Fails unless the record names <package name>-<version>.vsix, that is the only .vsix here, its SHA-256 is the
 * recorded one and the manifest inside it is the release's. Without this, a wildcard upload or a stray file could put
 * another package next to the tested one. Returns the record.
 */
function verifyVsix(version, recordFile) {
  const entry = readRecord(recordFile);
  const expected = `${packageName()}-${version}.vsix`;
  if (entry.name !== expected) {
    fail(`${recordFile} names ${entry.name}, but version ${version} has the .vsix ${expected}.`);
  }
  const files = localVsixFiles();
  if (files.length !== 1 || files[0] !== entry.name) {
    const found = files.length === 0 ? 'none' : files.join(', ');
    fail(`Expected exactly one .vsix here, ${entry.name} (named in ${recordFile}). Found ${files.length}: ${found}.`);
  }
  if (sha256Of(readFileSync(entry.name)) !== entry.sha256) {
    fail(`${entry.name} is not the .vsix recorded in ${recordFile}.`);
  }
  checkEmbeddedManifest(entry.name, version);
  return entry;
}

/** The verify command: prints one line when the .vsix is the recorded one. */
function verify(version, recordFile = RECORD_FILE) {
  if (!version) {
    fail('usage: verify <version> [<record>]');
  }
  const { name } = verifyVsix(version, recordFile);
  console.log(`${name} is the .vsix recorded in ${recordFile}.`);
}

function record(vsix, jsonFile) {
  if (!vsix || !jsonFile) {
    fail('usage: record <vsix> <json>');
  }
  if (!existsSync(vsix)) {
    fail(`${vsix} does not exist.`);
  }
  const entry = { name: path.basename(vsix), sha256: sha256Of(readFileSync(vsix)) };
  writeFileSync(jsonFile, `${JSON.stringify(entry, null, 2)}\n`);
}

/** Runs `git rev-parse -q --verify <ref>`. Returns undefined when the ref doesn't resolve, which -q leaves silent. */
function resolveRef(ref) {
  try {
    return git('rev-parse', '-q', '--verify', ref);
  } catch (error) {
    if (error instanceof CommandFailure && error.stderr === '') {
      return undefined;
    }
    throw error;
  }
}

/** Whether tag `tag` exists. The match is exact: `v1.0.0/x` is not `v1.0.0`. */
function tagExists(tag) {
  return resolveRef(`refs/tags/${tag}`) !== undefined;
}

/** Whether `commit` is `ref` or one of its ancestors. `git merge-base --is-ancestor` says no with exit 1 and no output. */
function isAncestor(commit, ref) {
  try {
    git('merge-base', '--is-ancestor', commit, ref);
    return true;
  } catch (error) {
    if (error instanceof CommandFailure && error.stderr === '') {
      return false;
    }
    throw error;
  }
}

/**
 * Fails unless the tag commit is ours: the commit the atomic push put on main, with the tested commit as its one parent
 * and only the release files changed as built. The push is skipped for a tag that passes, so a tag made by hand that only
 * looks like ours (a merge, or a commit that never reached main) must stop the run here.
 */
function checkTagIsOurs(tag, testedSha) {
  const ref = `refs/tags/${tag}`;
  const commit = `${ref}^{commit}`;
  const [, ...parents] = git('rev-list', '--parents', '-n', '1', commit).split(' ');
  if (parents.length === 0) {
    fail(`Tag ${tag} doesn't point at a commit with a parent, so it is not on top of the tested commit ${testedSha}.`);
  }
  if (parents.length > 1) {
    fail(`Tag ${tag} points at a commit with ${parents.length} parents, not a release commit with the one parent ${testedSha}.`);
  }
  if (parents[0] !== testedSha) {
    fail(`Tag ${tag} sits on ${parents[0]}, not on the tested commit ${testedSha}.`);
  }
  if (resolveRef(MAIN_REF) === undefined) {
    fail(`Tag ${tag} can't be checked: ${MAIN_REF} is not fetched, so there is no telling whether the tag is on main.`);
  }
  if (!isAncestor(commit, MAIN_REF)) {
    fail(`Tag ${tag} is not on main: its commit is not reachable from ${MAIN_REF}.`);
  }
  // -z keeps names with unusual characters exact. --no-renames lists both sides of a rename, whatever git config says.
  const changed = git('diff', '--name-only', '--no-renames', '-z', testedSha, commit).split('\0').filter(Boolean);
  const other = changed.filter((file) => !RELEASE_FILES.includes(file));
  if (other.length > 0) {
    fail(`Tag ${tag} changes other files than the release files: ${other.join(', ')}`);
  }
  // Byte for byte, so a version, a script or a CHANGELOG section nobody built can't ride along.
  for (const file of RELEASE_FILES) {
    if (!run('git', ['show', `${commit}:${file}`]).equals(readFileSync(file))) {
      fail(`${file} at tag ${tag} is not the file the build made.`);
    }
  }
}

function checkTag(version) {
  if (!version) {
    fail('usage: check-tag <version>');
  }
  verifyVsix(version, RECORD_FILE);
  const tag = `v${version}`;
  if (!tagExists(tag)) {
    return;
  }
  const testedSha = process.env.GITHUB_SHA;
  if (!testedSha) {
    fail(`Tag ${tag} exists and GITHUB_SHA is not set, so it can't be checked.`);
  }
  if (!process.env.GITHUB_OUTPUT) {
    fail(`Tag ${tag} exists and GITHUB_OUTPUT is not set.`);
  }
  checkTagIsOurs(tag, testedSha);
  console.log(`Tag ${tag} is from an earlier attempt: skipping the push, finishing the release.`);
  appendFileSync(process.env.GITHUB_OUTPUT, 'tagged=true\n');
}

/** The release of a tag as { isDraft, assets, body }, or null when there is none. */
function viewRelease(tag) {
  try {
    return JSON.parse(gh('release', 'view', tag, '--json', 'isDraft,assets,body'));
  } catch (error) {
    if (error instanceof CommandFailure && /release not found/i.test(error.stderr)) {
      return null;
    }
    throw error;
  }
}

/** Pauses the whole script. The script is synchronous, so this blocks instead of awaiting a timer. */
function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Downloads the asset into `file`, making up to DOWNLOAD_ATTEMPTS attempts with growing pauses. A failed download can
 * be a network error that says nothing about the asset, so after the last attempt the run stops instead of guessing:
 * replacing a good published asset because GitHub was briefly unreachable would be the worse mistake. `outcome` tells
 * what the stop leaves behind, since that depends on whether the run has uploaded yet. `advice` is an extra sentence
 * for the way out when every re-run would stop here too.
 */
function downloadAsset(tag, name, file, { outcome, advice = '' }) {
  let lastError;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    // A download that broke off can leave a partial file, and gh refuses to write over an existing one.
    rmSync(file, { force: true });
    try {
      gh('release', 'download', tag, '--pattern', name, '--dir', path.dirname(file));
      return;
    } catch (error) {
      if (!(error instanceof CommandFailure)) {
        throw error;
      }
      lastError = error;
      if (attempt < DOWNLOAD_ATTEMPTS) {
        sleep(attempt * 1000);
      }
    }
  }
  fail(`Downloading ${name} from ${tag} failed ${DOWNLOAD_ATTEMPTS} times, so it can't be checked. ${outcome} Re-run the failed jobs.${advice} Last error: ${lastError.message}`);
}

/**
 * Whether the asset on the release downloads to exactly the recorded bytes. Stops the run when it can't be downloaded,
 * with `messages` ({ outcome, advice }, see downloadAsset) for the report.
 */
function assetMatches(tag, { name, sha256 }, release, dir, messages) {
  const listed = release.assets.find((asset) => asset.name === name);
  // GitHub reports `uploaded` for a finished asset and `starter` or `open` for an upload that never finished. Such an
  // asset can't be downloaded and the upload replaces it. A missing state counts as uploaded.
  if (listed === undefined || (listed.state !== undefined && listed.state !== 'uploaded')) {
    return false;
  }
  const file = path.join(dir, name);
  downloadAsset(tag, name, file, messages);
  return existsSync(file) && sha256Of(readFileSync(file)) === sha256;
}

/** Makes the release hold the recorded .vsix, checking the download against the record, not the local file. */
function ensureAsset(tag, entry, release) {
  const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'release-asset-'));
  try {
    const beforeUpload = {
      outcome: `The asset on ${tag} was not replaced.`,
      // A listed asset that can never be downloaded would stop every re-run here, so the way out is to remove it.
      advice: ' If it keeps failing, delete the asset on the release page and re-run: the next run uploads it again.',
    };
    if (assetMatches(tag, entry, release, dir, beforeUpload)) {
      return;
    }
    // --clobber replaces a truncated or half-uploaded asset of the same name.
    gh('release', 'upload', tag, entry.name, '--clobber');
    // The release view from before the upload is stale, so the asset is taken as listed and the download decides.
    const afterUpload = `The asset was uploaded, but the uploaded file couldn't be checked, so this run doesn't publish ${tag}.`;
    if (!assetMatches(tag, entry, { assets: [{ name: entry.name }] }, dir, { outcome: afterUpload })) {
      fail(`${entry.name} on ${tag} is not the recorded .vsix after the upload.`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Reads release-notes.md as text. */
function readNotes() {
  if (!existsSync(NOTES_FILE)) {
    fail(`${NOTES_FILE} is missing.`);
  }
  return readFileSync(NOTES_FILE, 'utf8');
}

/** Drops one trailing newline: GitHub may store the notes with or without it. Nothing else is normalized. */
function withoutFinalNewline(text) {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/** Makes the notes of an existing release the text of release-notes.md, editing only when they differ. */
function ensureNotes(tag, release) {
  const notes = readNotes();
  if (withoutFinalNewline(String(release.body ?? '')) !== withoutFinalNewline(notes)) {
    gh('release', 'edit', tag, '--notes-file', NOTES_FILE);
  }
}

function githubRelease(version) {
  if (!version) {
    fail('usage: github-release <version>');
  }
  // Before anything on GitHub changes: an upload of a file other than the recorded one must never start.
  const entry = verifyVsix(version, RECORD_FILE);
  const tag = `v${version}`;
  let release = viewRelease(tag);
  if (release === null) {
    // A draft without files: the .vsix is uploaded and checked below, and only a verified release goes public.
    // Its notes come from the file here, so they need no check.
    gh('release', 'create', tag, '--draft', '--verify-tag', '--title', version, '--notes-file', NOTES_FILE);
    release = { isDraft: true, assets: [] };
  } else {
    ensureNotes(tag, release);
  }
  ensureAsset(tag, entry, release);
  if (release.isDraft) {
    gh('release', 'edit', tag, '--draft=false');
  }
}

function main(command, args) {
  switch (command) {
    case 'record':
      return record(...args);
    case 'verify':
      return verify(...args);
    case 'check-tag':
      return checkTag(args[0]);
    case 'github-release':
      return githubRelease(args[0]);
    default:
      return fail(`unknown command "${command ?? ''}". Use record, verify, check-tag or github-release.`);
  }
}

try {
  main(process.argv[2], process.argv.slice(3));
} catch (error) {
  console.error(`release-github: ${error instanceof Failure ? error.message : String(error?.message ?? error)}`);
  process.exit(1);
}
