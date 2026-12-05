// Used by the release workflow: the parts of a release that must survive an interrupted run and a re-run.
// Plain node with no dependencies, so the release job (the only one with write access) runs no npm and no
// package script or dependency sees its token. It runs `git` and `gh` without a shell.
//
// Usage:
//   node scripts/release-github.mjs record <vsix> <json>
//     Build job. Writes { "name", "sha256" } of the .vsix to <json>, so the release job can tell the file it
//     publishes from the file that was built and tested.
//   node scripts/release-github.mjs check-tag <version>
//     Release job, before the push. The .vsix here must match release-asset.json. When tag v<version> already
//     exists (an earlier attempt pushed and then failed), it must be ours: right on top of the tested commit
//     ($GITHUB_SHA), changing only package.json, package-lock.json and CHANGELOG.md, and holding exactly the
//     bytes the build made. Then it appends tagged=true to $GITHUB_OUTPUT, so the push is skipped.
//   node scripts/release-github.mjs github-release <version>
//     Release job, after the push. Makes sure GitHub Release v<version> holds the recorded .vsix and the notes
//     of release-notes.md (an existing release with other notes gets them replaced; one trailing newline more or
//     less doesn't count), then publishes it. Needs GH_TOKEN, release-notes.md and release-asset.json in the
//     working directory.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const RECORD_FILE = 'release-asset.json';
const NOTES_FILE = 'release-notes.md';
// The files the release commit changes, and the only ones a tag of ours may differ in.
const RELEASE_FILES = ['package.json', 'package-lock.json', 'CHANGELOG.md'];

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

/** Reads release-asset.json and checks the .vsix it names is here. */
function readRecord() {
  if (!existsSync(RECORD_FILE)) {
    fail(`${RECORD_FILE} is missing.`);
  }
  let record;
  try {
    record = JSON.parse(readFileSync(RECORD_FILE, 'utf8'));
  } catch {
    fail(`${RECORD_FILE} is not valid JSON.`);
  }
  const { name, sha256 } = record ?? {};
  // A plain .vsix name that can't be read as a gh option: it goes to `gh release upload` and `download` as an argument.
  if (typeof name !== 'string' || !/^[\w.-]+\.vsix$/.test(name) || name.startsWith('-')) {
    fail(`${RECORD_FILE} needs a "name" of letters, digits, "_", "." and "-" that ends in .vsix and doesn't start with "-".`);
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    fail(`${RECORD_FILE} needs a "sha256" of 64 lowercase hex digits.`);
  }
  if (!existsSync(name)) {
    fail(`${name} named in ${RECORD_FILE} is not in the working directory.`);
  }
  return { name, sha256 };
}

/** Fails unless the local .vsix is the file the record describes. */
function checkLocalAsset({ name, sha256 }) {
  if (sha256Of(readFileSync(name)) !== sha256) {
    fail(`${name} is not the .vsix recorded in ${RECORD_FILE}.`);
  }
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

/** Fails unless the tag commit is ours: on top of the tested commit, with only the release files changed as built. */
function checkTagIsOurs(tag, testedSha) {
  const ref = `refs/tags/${tag}`;
  const commit = `${ref}^{commit}`;
  const parent = resolveRef(`${commit}^`);
  if (parent === undefined) {
    fail(`Tag ${tag} doesn't point at a commit with a parent, so it is not on top of the tested commit ${testedSha}.`);
  }
  if (parent !== testedSha) {
    fail(`Tag ${tag} sits on ${parent}, not on the tested commit ${testedSha}.`);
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
  checkLocalAsset(readRecord());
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

/** Whether the asset on the release downloads to exactly the recorded bytes. */
function assetMatches(tag, { name, sha256 }, release, dir) {
  // A starter (an upload that never finished) is listed but can't be downloaded: that counts as wrong too.
  if (!release.assets.some((asset) => asset.name === name)) {
    return false;
  }
  const file = path.join(dir, name);
  rmSync(file, { force: true });
  try {
    gh('release', 'download', tag, '--pattern', name, '--dir', dir);
  } catch (error) {
    if (error instanceof CommandFailure) {
      return false;
    }
    throw error;
  }
  return existsSync(file) && sha256Of(readFileSync(file)) === sha256;
}

/** Makes the release hold the recorded .vsix, checking the download against the record, not the local file. */
function ensureAsset(tag, entry, release) {
  const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'release-asset-'));
  try {
    if (assetMatches(tag, entry, release, dir)) {
      return;
    }
    // --clobber replaces a truncated or half-uploaded asset of the same name.
    gh('release', 'upload', tag, entry.name, '--clobber');
    // The release view from before the upload is stale, so the asset is taken as listed and the download decides.
    if (!assetMatches(tag, entry, { assets: [{ name: entry.name }] }, dir)) {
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
  const entry = readRecord();
  // Before anything on GitHub changes: an upload of a file other than the recorded one must never start.
  checkLocalAsset(entry);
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
    case 'check-tag':
      return checkTag(args[0]);
    case 'github-release':
      return githubRelease(args[0]);
    default:
      return fail(`unknown command "${command ?? ''}". Use record, check-tag or github-release.`);
  }
}

try {
  main(process.argv[2], process.argv.slice(3));
} catch (error) {
  console.error(`release-github: ${error instanceof Failure ? error.message : String(error?.message ?? error)}`);
  process.exit(1);
}
