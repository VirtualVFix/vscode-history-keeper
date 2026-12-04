// Used by the release workflow: renames the "## Unreleased" section of CHANGELOG.md to the new
// version and writes that section to a notes file for the GitHub Release.
// Usage: node scripts/release-changelog.mjs <version> <notes-file>
import { readFileSync, writeFileSync } from 'node:fs';

const [version, notesFile] = process.argv.slice(2);
const fail = (message) => {
  console.error(`release-changelog: ${message}`);
  process.exit(1);
};

if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !notesFile) {
  fail('usage: node scripts/release-changelog.mjs <version> <notes-file>');
}

const path = 'CHANGELOG.md';
const text = readFileSync(path, 'utf8');
const heading = /^## Unreleased[ \t]*$/m;
const match = heading.exec(text);
if (!match) {
  fail('CHANGELOG.md has no "## Unreleased" section. Add one with the changes of this release.');
}

const bodyStart = match.index + match[0].length;
const next = text.slice(bodyStart).search(/^## /m);
const body = (next < 0 ? text.slice(bodyStart) : text.slice(bodyStart, bodyStart + next)).trim();
if (body === '') {
  fail('The "## Unreleased" section is empty. List the changes of this release first.');
}
if (new RegExp(`^## ${version.replace(/\./g, '\\.')}[ \\t]*$`, 'm').test(text)) {
  fail(`CHANGELOG.md already has a "## ${version}" section.`);
}

writeFileSync(path, text.slice(0, match.index) + `## ${version}` + text.slice(bodyStart));
writeFileSync(notesFile, `${body}\n`);
console.log(`CHANGELOG.md: "## Unreleased" is now "## ${version}".`);
