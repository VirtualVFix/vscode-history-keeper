// The shell blocks of the agents guide, run with a POSIX `sh` against disposable folders and checked against the
// storage code, so a block that stops matching the code fails a test. The harness is in guideShell.ts; the blocks that
// read and write monthly archives have their own tests in agentsGuideArchives.test.ts.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { folderRootName, projectStorageRoot, storageTarget } from '../../../src/core/storage/layout';
import {
  formatTimestamp,
  parseVersionFileName,
  sidecarFileName,
  splitName,
  tempFileName,
  TEMP_SUFFIX,
  versionFileName,
  versionNameOfSidecar,
} from '../../../src/core/storage/names';
import { parseSidecar, serializeSidecar } from '../../../src/core/storage/sidecar';
import { DEFAULT_SETTINGS, META_SUFFIX, PROJECT_FILE, type ProjectInfo, type StorageMode, type VersionMeta } from '../../../src/model';
import { localTime } from '../storage/helpers';
import {
  assertRaceOutcome,
  assign,
  block,
  blockWithLine,
  byteSorted,
  cleanStdout,
  codeLocation,
  commandText,
  COVERED,
  coreFor,
  covers,
  defaultStorageFolder,
  fakeCommand,
  fakeLink,
  fences,
  GUIDE,
  GUIDE_NOTE,
  guidePart,
  guideSection,
  keep,
  layoutPath,
  linesOf,
  linkTargets,
  makeBox,
  MARKER,
  MB,
  messyStore,
  output,
  past,
  posix,
  racedFor,
  rawPart,
  realCommand,
  removeBoxes,
  requireAnyZipTool,
  run,
  SEARCH_TEXT,
  setAndLocate,
  SHELL_LANGS,
  shFences,
  shQuote,
  shells,
  show,
  showAs,
  snapshot,
  storeVersions,
  tempFilesUnder,
  todayAt,
  treeOf,
  unview,
  userStorageFolder,
  vars,
  viewParts,
  viewVars,
  writeFile,
  zipParts,
  type Box,
  type CoreOptions,
  type RunResult,
} from './guideShell';

/** Makes the extension's storage folder of the VS Code build `host` under the box's HOME, as that build does when it runs. Returns it. */
function hostFolder(box: Box, host: string): string {
  const folder = defaultStorageFolder(box.dir, host);
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** Makes the extension's storage folder of a remote VS Code server under `~/.vscode-server/data`. Returns it. */
function serverFolder(box: Box): string {
  const folder = userStorageFolder(posix.join(box.dir, '.vscode-server', 'data'));
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** The text of `part` on stdout and stderr together, for a message whose stream the guide leaves open. */
function printedText(result: RunResult, part: string): string {
  const found = output(result, part);
  return `${found.stdout}${found.stderr}`;
}

/** Fails unless the block publishes files with the two-argument `link` utility and never runs `ln` or `mv` (HK-01). */
function assertPublishesWithLink(body: string): void {
  const commands = commandText(body);
  // The one mv allowed is own_aside's (HK-45): it moves a public name aside onto the session's own .hk-aside name, never
  // onto a public name, so it publishes nothing.
  const others = commands.replace(/(^|[\s;&|(!])mv -- "\$1" "\$do_aside"/gm, '$1');
  assert.doesNotMatch(others, /(^|[\s;&|(!])mv\s/m, 'the block runs mv onto a name other than its private aside name');
  if (others !== commands) {
    assert.match(commands, /(^|\s)do_aside="\$1\.\$\$\.hk-aside"/m, 'the aside name of own_aside is not a private .hk-aside name');
  }
  assert.doesNotMatch(commands, /(^|[\s;&|(!])ln\s/m, 'the block runs ln');
  assert.match(commands, /(^|[\s;&|(!])link\s/m, 'the block never runs link');
  assert.doesNotMatch(commands, /(^|[\s;&|(!])link\s+-/m, 'the block gives link an option, which the two-argument form has none of');
}

/**
 * A shell function that stands in for `rm`: right before the `nth` removal of anything but the staged files `$stmp` and
 * `$vtmp`, it gives `target` a new file with `content`, as an independent writer would (`mv -f`). That is after the block's
 * last look at the name and before it removes what it found there. A large `nth` swaps nothing.
 */
function swapBeforeRemoval(nth: number, target: string, content: string): string {
  return [
    'hk_removals=0',
    'rm() {',
    '  for hk_last in "$@"; do :; done',
    '  case $hk_last in',
    '    "$stmp"|"$vtmp") ;;',
    '    *) hk_removals=$((hk_removals + 1))',
    `       if [ "$hk_removals" -eq ${nth} ]; then`,
    `         printf '%s' ${shQuote(content)} > "${target}.swap" && command mv -f -- "${target}.swap" "${target}"`,
    '       fi ;;',
    '  esac',
    '  command rm "$@"',
    '}',
  ].join('\n');
}

/** The first two fields of a `cksum` line, the CRC and the size, which the guide's `vsum` starts with. */
function cksumFields(line: string): string[] {
  return line.trim().split(/\s+/).slice(0, 2);
}

// Tests

describe('agents guide: the shell blocks and their markers', () => {
  it('marks every sh block with a <!-- sh: NAME --> line right above its fence', () => {
    const unmarked = shFences()
      .filter((fence) => fence.marker === undefined)
      .map((fence) => fence.line);
    assert.deepEqual(unmarked, [], `sh blocks without a marker at lines ${unmarked.join(', ')}`);
  });

  it('puts every marker line right above an sh fence', () => {
    const lines = GUIDE.split('\n');
    const stray = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line, index }) => MARKER.test(line) && !/^\s*```sh\s*$/.test(lines[index + 1] ?? ''))
      .map(({ index }) => index + 1);
    assert.deepEqual(stray, [], `markers not followed by an sh fence at lines ${stray.join(', ')}`);
  });

  it('gives every sh block its own name', () => {
    const names = shFences().map((fence) => fence.marker ?? '');
    assert.deepEqual(
      names.filter((name, index) => names.indexOf(name) !== index),
      [],
    );
  });

  // COVERED holds the blocks of every spec file that uses guideShell.ts: mocha loads them all before any test runs.
  it('runs every named sh block in some test below', () => {
    const names = shFences().flatMap((fence) => (fence.marker === undefined ? [] : [fence.marker]));
    assert.ok(names.length > 0, 'no named sh blocks in the guide');
    assert.deepEqual(
      names.filter((name) => !COVERED.has(name)),
      [],
      'sh blocks that no test runs',
    );
  });

  it('runs no block name the guide does not have', () => {
    const names = new Set(shFences().map((fence) => fence.marker));
    assert.deepEqual(
      [...COVERED].filter((name) => !names.has(name)),
      [],
    );
  });

  it('has no shell block in another language than sh', () => {
    const others = fences(GUIDE)
      .filter((fence) => SHELL_LANGS.includes(fence.lang) && fence.lang !== 'sh')
      .map((fence) => `${fence.lang} at line ${fence.line}`);
    assert.deepEqual(others, []);
  });

  it('starts every block but set and example with a # needs: line', () => {
    const missing = shFences()
      .filter((fence) => fence.marker !== 'set' && fence.marker !== 'example' && !fence.body.startsWith('# needs: '))
      .map((fence) => fence.marker ?? `line ${fence.line}`);
    assert.deepEqual(missing, []);
  });

  it('puts every block a # needs: line names before the block that needs it', () => {
    const blocks = shFences();
    const order = new Map(blocks.map((fence, index) => [fence.marker ?? '', index]));
    const late: string[] = [];
    blocks.forEach((fence, index) => {
      const needs = /^# needs: (.*)$/m.exec(fence.body)?.[1] ?? '';
      for (const word of needs.split(/[\s,]+/)) {
        const at = order.get(word);
        if (at !== undefined && word !== fence.marker && at >= index) {
          late.push(`${fence.marker ?? ''} needs ${word}`);
        }
      }
    });
    assert.deepEqual(late, []);
  });

  it('gives the folder mode names in the Rule 4 examples that the code gives', () => {
    const examples = [...GUIDE.matchAll(/`(\/[^`]*)` gives `([^`]+)`/g)];
    assert.ok(examples.length >= 2, `expected the Rule 4 examples, found ${examples.length}`);
    for (const [, root, name] of examples) {
      assert.equal(folderRootName(root ?? '', posix), name, `the guide's name for ${root ?? ''}`);
    }
  });

  it('names the example version and sidecar the way the code does', () => {
    const section = guideSection('Example');
    const listing = fences(section).find((fence) => fence.lang === 'text');
    assert.ok(listing, 'no text block with the files in the Example section');
    const version = versionFileName(splitName('parse.ts'), '20261205103000');
    assert.deepEqual(linesOf(listing.body), [`.history/src/${version}`, `.history/src/${sidecarFileName(version)}`]);
    assert.ok(parseVersionFileName(version), 'the example version name does not parse');
  });

  it('says in Rule 11 that a version written into .history may need a Refresh where the watcher follows files.watcherExclude', () => {
    const rule = /^11\. .*$/m.exec(GUIDE)?.[0] ?? '';
    assert.ok(rule !== '', 'no Rule 11');
    assert.ok(rule.includes('files.watcherExclude'), 'Rule 11 does not name files.watcherExclude');
    assert.ok(rule.includes('**/.history/**'), 'Rule 11 does not name the **/.history/** pattern');
    assert.match(rule, /Refresh/);
    assert.ok(!rule.includes('No refresh is needed.'), 'Rule 11 still says no refresh is needed, without the limit');
  });

  it('says in scenario 4 step 3 that mergeWindow keeps the first and the end state of a window, and a checkpoint keeps a step in between', () => {
    const start = GUIDE.indexOf('### 4. ');
    const end = GUIDE.indexOf('### 5. ', start);
    assert.ok(start >= 0 && end > start, 'no scenario 4');
    const step = /^3\. .*$/m.exec(GUIDE.slice(start, end))?.[0] ?? '';
    assert.ok(step.includes('mergeWindow'), `step 3 does not mention mergeWindow: ${step}`);
    assert.match(step, /first state and its end state, not every step/, `step 3 does not say that a window gives the first and the end state: ${step}`);
    assert.match(step, /checkpoint/, `step 3 does not name a checkpoint for the state in between: ${step}`);
    assert.match(step, /`mergeWindow` to `0`/, `step 3 does not name mergeWindow 0 as the way to keep every change: ${step}`);
  });

  it('shows the example sidecar exactly as the code writes it', () => {
    const json = fences(guideSection('Example')).find((fence) => fence.lang === 'json');
    assert.ok(json, 'no json block in the Example section');
    assert.equal(`${json.body}\n`, serializeSidecar({ kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' }));
  });
});

for (const shell of shells()) {
  describe(`agents guide: shell blocks run with ${shell}`, function () {
    this.timeout(60_000);

    before(function () {
      if (process.platform === 'win32') {
        this.skip();
      }
    });

    afterEach(removeBoxes);

    describe('set', () => {
      covers('set');

      it('sets the example project, a file in it, project mode and an empty folder, as the defaults are', () => {
        const box = makeBox();
        const result = run(box, [guidePart('set'), show('root', 'file', 'mode', 'folder')], { shell });
        assert.equal(cleanStdout(result, 'set'), '');
        const values = vars(result);
        assert.ok(posix.isAbsolute(values['root'] ?? ''), 'root is not absolute');
        assert.ok(!(values['root'] ?? '').endsWith('/'), 'root ends with a slash');
        assert.equal(values['file'], `${values['root'] ?? ''}/src/a.test.ts`);
        assert.equal(values['mode'], DEFAULT_SETTINGS.storageMode);
        assert.equal(values['folder'], DEFAULT_SETTINGS.storageFolder);
      });
    });

    describe('locate', () => {
      covers('locate');

      /** Runs set and locate for `file` and returns what locate printed and set. */
      function located(box: Box, file: string, options: CoreOptions = {}): { printed: string; values: Record<string, string> } {
        const result = run(
          box,
          [
            ...setAndLocate({ root: box.root, file, mode: options.mode ?? 'project', folder: options.folder ?? '' }),
            show('hist', 'vdir', 'name', 'ext', 'folder', 'sf'),
          ],
          { shell },
        );
        return { printed: cleanStdout(result, 'locate'), values: vars(result) };
      }

      /** Checks that locate found the storage root, version folder and name parts the code finds. */
      function assertLocatesLikeCode(box: Box, file: string, options: CoreOptions = {}): Record<string, string> {
        const { printed, values } = located(box, file, options);
        const expected = codeLocation(box, file, options);
        assert.equal(values['hist'], expected.storageRoot, 'hist');
        assert.equal(values['vdir'], expected.versionDir, 'vdir');
        assert.equal(values['name'], expected.name, 'name');
        assert.equal(values['ext'], expected.ext, 'ext');
        assert.equal(printed, `${expected.versionDir}\n`, 'what it prints');
        return values;
      }

      it('finds <root>/.history/<folder> in project mode for a root with a space in its name', () => {
        const box = makeBox('my app');
        assertLocatesLikeCode(box, path.join(box.root, 'src', 'a.test.ts'));
      });

      it('finds <root>/.history itself for a file directly in the root, in project mode', () => {
        const box = makeBox();
        const values = assertLocatesLikeCode(box, path.join(box.root, 'README.md'));
        assert.equal(values['vdir'], path.join(box.root, '.history'));
      });

      it('mirrors a deep folder with spaces under the storage root', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'src', 'sub dir', 'deep', 'notes file.md'));
      });

      for (const fileName of ['main.ts', 'a.test.ts', '.env', '.env.local', 'Makefile', 'my file [1].ts']) {
        it(`splits ${fileName} into name and extension as the code does`, () => {
          const box = makeBox();
          assertLocatesLikeCode(box, path.join(box.root, 'src', fileName));
        });
      }

      const folderRoots: readonly (readonly [string, string])[] = [
        ['a space in its name', 'my app'],
        ['a non-ASCII name', 'café 日本 app'],
        ['a name of only replaced characters', '日本'],
        ['a name longer than 50 characters', 'a project name that is much longer than fifty characters in all'],
        ['quotes, percent signs and brackets', "it's 100% [app]"],
        ['dashes it already has', '-my--app-'],
      ];
      for (const [what, rootName] of folderRoots) {
        it(`finds <folder>/<name>-<hash> in folder mode for a root with ${what}`, () => {
          const box = makeBox(rootName);
          const options: CoreOptions = { mode: 'folder', folder: path.join(box.dir, 'store dir') };
          const values = assertLocatesLikeCode(box, path.join(box.root, 'src', 'a.test.ts'), options);
          assert.equal(posix.basename(values['hist'] ?? ''), folderRootName(box.root, posix));
        });
      }

      for (const [root, name] of [
        ['/w/alpha', 'alpha-afcf74e2'],
        ['/Users/dev/projects/my app', 'my-app-4d8d9df6'],
      ] as const) {
        it(`computes ${name} for the root ${root}, as Rule 4 says`, () => {
          const box = makeBox();
          const folder = path.join(box.dir, 'store dir');
          const result = run(box, [...setAndLocate({ root, file: `${root}/src/x.ts`, mode: 'folder', folder }), show('hist')], { shell });
          assert.equal(vars(result)['hist'], posix.join(folder, name));
          assert.equal(name, folderRootName(root, posix));
        });
      }

      it('expands a storage folder of ~ to HOME', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: '~' });
      });

      it('expands a storage folder that starts with ~/ under HOME', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: '~/hk store' });
      });

      /**
       * Checks locate against the code for an empty or relative storage folder, with VS Code's own storage folder the
       * only one under HOME (HK-55): the values must match, and the version folder is the last line it prints.
       */
      function assertLocatesInGlobalStorage(box: Box, file: string, options: CoreOptions): Record<string, string> {
        hostFolder(box, 'Code');
        const { printed, values } = located(box, file, options);
        const expected = codeLocation(box, file, options);
        assert.equal(values['hist'], expected.storageRoot, 'hist');
        assert.equal(values['vdir'], expected.versionDir, 'vdir');
        assert.equal(linesOf(printed).at(-1), expected.versionDir, 'the last line it prints');
        return values;
      }

      it("uses the extension's global storage folder under HOME when the storage folder is empty", () => {
        const box = makeBox();
        const values = assertLocatesInGlobalStorage(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: '' });
        assert.equal(values['sf'], defaultStorageFolder(box.dir), 'sf');
        assert.equal(values['folder'], '', 'locate wrote the folder it found into folder, which would count as confirmed');
      });

      it('uses the global storage folder for a relative storage folder, as the code does (Rule 5)', () => {
        const box = makeBox();
        assertLocatesInGlobalStorage(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder: 'relative/history' });
      });

      it('gives the same folder as the code for a storage folder with a trailing slash', () => {
        const box = makeBox();
        const folder = `${path.join(box.dir, 'store dir')}/`;
        const { values } = located(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder });
        const expected = codeLocation(box, path.join(box.root, 'a.ts'), { mode: 'folder', folder });
        assert.equal(posix.normalize(values['vdir'] ?? ''), expected.versionDir);
      });

      for (const mode of ['project', 'folder'] as const) {
        it(`puts a file outside the project under <folder>/_external/<its full folder> in ${mode} mode`, () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          assertLocatesLikeCode(box, path.join(box.dir, 'elsewhere dir', 'notes', 'todo.md'), options);
        });
      }

      it('puts a file outside the project under _external in the global storage folder when the folder is empty', () => {
        const box = makeBox();
        assertLocatesInGlobalStorage(box, path.join(box.dir, 'elsewhere', 'todo.md'), { mode: 'project', folder: '' });
      });

      it('treats a sibling folder whose name starts with the root name as outside the project', () => {
        const box = makeBox('my app');
        assertLocatesLikeCode(box, path.join(box.dir, 'my app 2', 'x.ts'), { mode: 'project', folder: path.join(box.dir, 'store') });
      });

      it('puts a file at the file system root straight into _external', () => {
        const box = makeBox();
        assertLocatesLikeCode(box, '/todo.md', { mode: 'project', folder: path.join(box.dir, 'store') });
      });

      // A workspace opened at the file system root. Project mode would put the history in /.history, so these tests
      // only compare computed paths there; nothing is written outside the box.
      const rootProject: ProjectInfo = { name: '/', root: '/' };
      const rootFiles: readonly (readonly [string, (box: Box) => string])[] = [
        ['a file in a folder with spaces', (box) => path.join(box.dir, 'x dir', 'y file.ts')],
        ['a file directly in /', () => '/todo.md'],
      ];
      for (const mode of ['project', 'folder'] as const) {
        for (const [what, fileOf] of rootFiles) {
          it(`finds the code's storage root and version folder for ${what} of a workspace at / in ${mode} mode`, () => {
            const box = makeBox();
            const file = fileOf(box);
            const folder = path.join(box.dir, 'store dir');
            const expected = codeLocation(box, file, { mode, folder, projects: [rootProject] });
            const result = run(box, [...setAndLocate({ root: '/', file, mode, folder }), show('hist', 'vdir')], { shell });
            const values = vars(result);
            assert.equal(values['hist'], expected.storageRoot, 'hist');
            assert.equal(values['vdir'], expected.versionDir, 'vdir');
            assert.equal(cleanStdout(result, 'locate'), `${expected.versionDir}\n`, 'what it prints');
          });

          it(`gives back the source path exactly from a snapshot path of ${what} of a workspace at / in ${mode} mode`, () => {
            const box = makeBox();
            const file = fileOf(box);
            const folder = path.join(box.dir, 'store dir');
            const expected = codeLocation(box, file, { mode, folder, projects: [rootProject] });
            const versionPath = posix.join(expected.versionDir, versionFileName(expected, '20261120090000'));
            const result = run(box, [...setAndLocate({ root: '/', file, mode, folder }), rawPart('source', `source_of ${shQuote(versionPath)}`)], {
              shell,
            });
            assert.equal(cleanStdout(result, 'source'), `${file}\n`);
          });
        }
      }

      it('lists the versions the code keeps for a file of a workspace at / in folder mode, and source_of gives each back', async () => {
        const box = makeBox();
        const folder = path.join(box.dir, 'store dir');
        const options: CoreOptions = { mode: 'folder', folder, projects: [rootProject] };
        const file = path.join(box.dir, 'x dir', 'y file.ts');
        writeFile(file, 'now\n');
        const core = coreFor(box, options);
        await keep(core, file, past(0), 'one\n');
        await keep(core, file, past(1), 'two\n');
        const expected = (await core.listVersions(file)).map((version) => version.versionPath);
        assert.equal(expected.length, 2);
        assert.ok(
          expected.every((versionPath) => versionPath.startsWith(`${folder}/`)),
          'the code wrote outside the disposable storage folder',
        );
        const result = run(
          box,
          [
            ...setAndLocate({ root: '/', file, mode: 'folder', folder }),
            rawPart('versions', 'versions'),
            rawPart('sources', 'versions | while IFS= read -r v; do source_of "$v"; done'),
          ],
          { shell },
        );
        assert.equal(cleanStdout(result, 'versions'), expected.map((versionPath) => `${versionPath}\n`).join(''));
        assert.equal(cleanStdout(result, 'sources'), expected.map(() => `${file}\n`).join(''));
      });
    });

    describe('recover', () => {
      covers('recover');
      covers('recover-replace');

      /** A project file with three versions made by the code, a sidecar, a temp file and a sibling's version. */
      async function history(box: Box): Promise<{ file: string; versions: string[]; withText: string[] }> {
        const file = path.join(box.root, 'src', 'my file [1].ts');
        writeFile(file, 'const config = load();\n');
        const core = coreFor(box);
        const oldest = await keep(core, file, past(0), 'function parseConfig() {}\n');
        const middle = await keep(core, file, past(10), 'export function parseConfig() {}\n', { kind: 'checkpoint', note: 'parseConfig moved' });
        const newest = await keep(core, file, past(20), 'const config = {};\n');
        await keep(core, path.join(box.root, 'src', 'my file.ts'), past(30), 'parseConfig();\n');
        const vdir = path.dirname(newest);
        writeFile(path.join(vdir, tempFileName(versionFileName(splitName('my file [1].ts'), '20261120093000'), '42')), 'parseConfig\n');
        const listed = (await core.listVersions(file)).map((version) => version.versionPath);
        assert.deepEqual(listed, [newest, middle, oldest], 'the code lists the versions newest first');
        return { file, versions: listed, withText: [middle, oldest] };
      }

      it('lists the versions of the file newest first, without sidecars, temp files or other files', async () => {
        const box = makeBox();
        const { file, versions } = await history(box);
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('versions', 'versions')], { shell });
        assert.equal(cleanStdout(result, 'versions'), versions.map((v) => `${v}\n`).join(''));
      });

      it('prints the versions, then those with the text, newest first, then the diff of the newest matching version with the file, through the view', async () => {
        const box = makeBox();
        const { file, versions, withText } = await history(box);
        assert.notEqual(withText[0], versions[0], 'the fixture needs a newest version without the text');
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('recover'), show('v'), viewVars()], { shell });
        const recover = output(result, 'recover');
        assert.equal(recover.stderr, '');
        assert.equal(recover.status, 1, 'diff reports that the newest matching version and the file differ');
        const stdout = unview(result, recover.stdout);
        const listed = [...versions, ...withText].map((v) => `${v}\n`).join('');
        assert.ok(stdout.startsWith(listed), `expected the lists first:\n${stdout}`);
        const diff = stdout.slice(listed.length).split('\n');
        assert.ok(diff[0]?.startsWith(`--- ${withText[0] ?? ''}`), `expected the newest version with the text as the old side: ${diff[0] ?? ''}`);
        assert.ok(diff[1]?.startsWith(`+++ ${file}`), `expected the file as the new side: ${diff[1] ?? ''}`);
        assert.equal(unview(result, vars(result)['v'] ?? ''), withText[0], 'v is not the newest version with the text');
      });

      // Some diffs quote a path with spaces or brackets in the headers and add a time, others don't. The headers name
      // exactly the paths an agent then reads, whatever diff the system has.
      it('heads the diff with the bare paths of the version and the file, without quotes or a time', async () => {
        const box = makeBox();
        const { file, withText } = await history(box);
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('recover'), viewVars()], { shell });
        const stdout = unview(result, output(result, 'recover').stdout);
        const headers = linesOf(stdout).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        assert.deepEqual(headers, [`--- ${withText[0] ?? ''}`, `+++ ${file}`]);
      });

      it('sets v empty, diffs nothing and prints no diff when versions exist but none has the text', async () => {
        const box = makeBox();
        const { file, versions } = await history(box);
        const recover = blockWithLine('recover', /^text='parseConfig'.*$/m, "text='notInAnyVersion'");
        const result = run(box, [...viewParts({ root: box.root, file }), rawPart('recover', recover), show('v'), viewVars()], { shell });
        const printed = output(result, 'recover');
        assert.equal(printed.stderr, '', 'the block wrote to stderr, as diff does for a missing version');
        const stdout = unview(result, printed.stdout);
        assert.ok(stdout.startsWith(versions.map((v) => `${v}\n`).join('')), `expected the versions first:\n${stdout}`);
        const diffLines = linesOf(stdout).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        assert.deepEqual(diffLines, [], 'the block diffed the file against a version without the text');
        assert.equal(vars(result)['v'], '', 'v names a version without the text');
      });

      it('finds a text that starts with a dash', async () => {
        const box = makeBox();
        const { file, versions } = await history(box);
        writeFile(versions[1] ?? '', '--verbose\n');
        const recover = blockWithLine('recover', /^text='parseConfig'.*$/m, "text='--verbose'");
        const result = run(box, [...viewParts({ root: box.root, file }), rawPart('recover', recover), viewVars()], { shell });
        assert.equal(output(result, 'recover').stderr, '');
        const stdout = unview(result, output(result, 'recover').stdout);
        assert.ok(stdout.startsWith([...versions, versions[1] ?? ''].map((v) => `${v}\n`).join('')), stdout);
      });

      it('lists nothing for a file with no history, not even when its version folder is missing', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'new.ts');
        writeFile(file, 'x\n');
        const result = run(box, [...setAndLocate({ root: box.root, file }), rawPart('versions', 'versions')], { shell });
        assert.equal(cleanStdout(result, 'versions'), '');
      });

      it('replaces the file with the newest version that has the text, not the newest one, and leaves the history as it was', async () => {
        const box = makeBox();
        const { file, versions, withText } = await history(box);
        const before = snapshot(path.join(box.root, '.history'));
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('recover'), guidePart('recover-replace')], { shell });
        assert.equal(cleanStdout(result, 'recover-replace'), '');
        assert.equal(output(result, 'recover-replace').status, 0);
        assert.deepEqual(fs.readFileSync(file), fs.readFileSync(withText[0] ?? ''), 'the file does not hold the newest matching bytes');
        assert.notDeepEqual(fs.readFileSync(file), fs.readFileSync(versions[0] ?? ''), 'the file holds the newest version, which lacks the text');
        assert.deepEqual(snapshot(path.join(box.root, '.history')), before);
      });

      it('leaves the file and the history untouched, and says nothing was copied, when no version has the text', async () => {
        const box = makeBox();
        const { file } = await history(box);
        const fileBefore = fs.readFileSync(file);
        const historyBefore = snapshot(path.join(box.root, '.history'));
        const recover = blockWithLine('recover', /^text='parseConfig'.*$/m, "text='notInAnyVersion'");
        const result = run(box, [...viewParts({ root: box.root, file }), rawPart('recover', recover), guidePart('recover-replace')], { shell });
        assert.notEqual(cleanStdout(result, 'recover-replace'), '', 'expected a line that says nothing was copied');
        assert.deepEqual(fs.readFileSync(file), fileBefore, 'the file changed');
        assert.deepEqual(snapshot(path.join(box.root, '.history')), historyBefore, 'the history changed');
      });

      it('refuses to copy, says so and leaves the file alone when no version was found', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'new.ts');
        writeFile(file, 'keep me\n');
        const result = run(box, [...viewParts({ root: box.root, file }), rawPart('v', 'v=$(versions | sed -n 1p)'), guidePart('recover-replace')], {
          shell,
        });
        assert.notEqual(cleanStdout(result, 'recover-replace'), '', 'expected a line that says nothing was copied');
        assert.equal(fs.readFileSync(file, 'utf8'), 'keep me\n');
      });
    });

    describe('recover-project', () => {
      covers('recover-project');

      for (const mode of ['project', 'folder'] as const) {
        it(`lists every version in the project with the text, no sidecar or temp file, through the view, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const core = coreFor(box, options);
          const file = path.join(box.root, 'src', 'a.ts');
          writeFile(file, 'nothing\n');
          await keep(core, file, past(0), 'parseConfig();\n', { kind: 'checkpoint', note: 'parseConfig here' });
          await keep(core, file, past(1), 'nothing\n');
          await keep(core, path.join(box.root, 'lib', 'deep dir', 'b c.js'), past(2), 'x = parseConfig\n');
          await keep(core, path.join(box.root, '.env.local'), past(3), 'parseConfig=1\n');
          await keep(core, path.join(box.root, 'Makefile'), past(4), 'all:\n');
          const loc = codeLocation(box, file, options);
          writeFile(path.join(loc.versionDir, tempFileName(versionFileName(loc, '20261120091000'), '7')), 'parseConfig\n');
          const expected = (await core.listFiles(box.project))
            .flatMap((history) => history.versions.map((version) => version.versionPath))
            .filter((versionPath) => fs.readFileSync(versionPath, 'utf8').includes('parseConfig'));
          assert.equal(expected.length, 3);
          const result = run(box, [...viewParts({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('recover-project'), viewVars()], {
            shell,
          });
          const listed = linesOf(unview(result, cleanStdout(result, 'recover-project')));
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
          for (const versionPath of listed) {
            assert.ok(parseVersionFileName(posix.basename(versionPath)), `not a version name: ${versionPath}`);
          }
        });

        it(`lists exactly the store's versions with the text, not a README, notes, project.json or a malformed name, in ${mode} mode`, async () => {
          const box = makeBox(`${SEARCH_TEXT} app`);
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const { file, strays } = await messyStore(box, options);
          const expected = (await storeVersions(box, options))
            .map((version) => version.versionPath)
            .filter((versionPath) => fs.readFileSync(versionPath, 'utf8').includes(SEARCH_TEXT));
          assert.equal(expected.length, 4, 'the fixture has four versions with the text');
          const result = run(box, [...viewParts({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('recover-project'), viewVars()], {
            shell,
          });
          const listed = linesOf(unview(result, cleanStdout(result, 'recover-project')));
          assert.deepEqual(
            listed.filter((line) => strays.includes(line)),
            [],
            'listed files the store does not read as versions',
          );
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
        });
      }
    });

    describe('recent', () => {
      covers('recent');

      /** The paths the recent block printed, as store paths: its lines that are paths, in order. */
      function recentPaths(result: RunResult): string[] {
        const recent = output(result, 'recent');
        assert.equal(recent.stderr, '');
        return unview(result, recent.stdout)
          .split('\n')
          .filter((line) => line.startsWith('/'));
      }

      it("lists today's versions across the project newest first, then diffs each version of the file with the one before", async () => {
        const box = makeBox();
        const core = coreFor(box);
        const today = new Date();
        const at = (hour: number, minute: number, second: number): number =>
          new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, second).getTime();
        const file = path.join(box.root, 'src', 'a.test.ts');
        writeFile(file, 'four\n');
        await keep(core, file, at(0, 0, 0) - 60_000, 'yesterday\n');
        const first = await keep(core, file, at(0, 0, 5), 'one\n');
        const other = await keep(core, path.join(box.root, 'lib dir', 'b.ts'), at(0, 0, 7), 'b\n', { kind: 'checkpoint', note: 'b' });
        const second = await keep(core, file, at(0, 0, 9), 'two\n', { kind: 'disk' });
        const third = await keep(core, file, at(23, 59, 59), 'three\n');
        const loc = codeLocation(box, file);
        writeFile(path.join(loc.versionDir, tempFileName(versionFileName(loc, formatTimestamp(at(12, 0, 0))), '9')), 'tmp\n');
        const todayStamp = formatTimestamp(at(12, 0, 0)).slice(0, 8);
        const expectedToday = (await core.listFiles(box.project))
          .flatMap((history) => history.versions)
          .filter((version) => version.timestamp.startsWith(todayStamp))
          .sort((a, b) => b.time - a.time)
          .map((version) => version.versionPath);
        assert.deepEqual(expectedToday, [third, second, other, first]);

        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('recent'), viewVars()], { shell });
        const recent = output(result, 'recent');
        assert.equal(recent.stderr, '');
        const lines = unview(result, recent.stdout).split('\n');
        assert.deepEqual(lines.slice(0, expectedToday.length), expectedToday);
        const headers = lines.slice(expectedToday.length).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        const ordered = (await core.listVersions(file)).map((version) => posix.basename(version.versionPath));
        const pairs: string[] = [];
        for (let i = 0; i + 1 < ordered.length; i++) {
          pairs.push(`--- ${ordered[i + 1] ?? ''}`, `+++ ${ordered[i] ?? ''}`);
        }
        assert.equal(headers.length, pairs.length, `diff headers: ${headers.join(' | ')}`);
        headers.forEach((header, index) => {
          const [sign, name] = (pairs[index] ?? '').split(' ');
          assert.ok(header.startsWith(sign ?? '') && header.includes(name ?? ''), `header ${index}: ${header}, expected ${pairs[index] ?? ''}`);
        });
      });

      it('heads each diff with the bare paths of the two versions, without quotes or a time, newest pair first', async () => {
        const box = makeBox();
        const core = coreFor(box);
        const today = new Date();
        const at = (second: number): number => new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, second).getTime();
        const file = path.join(box.root, 'src', 'my file [1].ts');
        writeFile(file, 'four\n');
        const first = await keep(core, file, at(5), 'one\n');
        const second = await keep(core, file, at(9), 'two\n');
        const third = await keep(core, file, at(13), 'three\n');
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('recent'), viewVars()], { shell });
        const stdout = unview(result, cleanStdout(result, 'recent'));
        const headers = linesOf(stdout).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        assert.deepEqual(headers, [`--- ${second}`, `+++ ${third}`, `--- ${first}`, `+++ ${second}`]);
      });

      it("goes by the version's own timestamp, not by today's digits earlier in the file name", async () => {
        const box = makeBox();
        const core = coreFor(box);
        const today = new Date();
        const at = (hour: number, minute: number, second: number): number =>
          new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute, second).getTime();
        const todayStamp = formatTimestamp(at(12, 0, 0)).slice(0, 8);
        const file = path.join(box.root, 'logs', `log_${todayStamp}090000.txt`);
        writeFile(file, 'now\n');
        await keep(core, file, at(0, 0, 0) - 60_000, 'yesterday\n');
        const fromToday = await keep(core, file, at(0, 0, 3), 'today\n');
        const plain = await keep(core, path.join(box.root, 'a.ts'), at(0, 0, 4), 'a\n');
        const expected = (await core.listFiles(box.project))
          .flatMap((history) => history.versions)
          .filter((version) => version.timestamp.startsWith(todayStamp))
          .sort((a, b) => b.time - a.time)
          .map((version) => version.versionPath);
        assert.deepEqual(expected, [plain, fromToday]);
        const result = run(box, [...viewParts({ root: box.root, file: path.join(box.root, 'a.ts') }), guidePart('recent'), viewVars()], { shell });
        assert.deepEqual(recentPaths(result), expected);
      });

      for (const mode of ['project', 'folder'] as const) {
        it(`lists exactly today's versions the store lists, not today's names with a bad hour or a name that doesn't split back, in ${mode} mode`, async () => {
          const box = makeBox(`${SEARCH_TEXT} app`);
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const { file, strays } = await messyStore(box, options);
          const todayStamp = formatTimestamp(todayAt(12, 0, 0)).slice(0, 8);
          const expected = (await storeVersions(box, options))
            .filter((version) => version.timestamp.startsWith(todayStamp))
            .sort((a, b) => b.time - a.time)
            .map((version) => version.versionPath);
          assert.equal(expected.length, 3, "the fixture has three of today's versions");
          const result = run(box, [...viewParts({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('recent'), viewVars()], { shell });
          const listed = recentPaths(result);
          assert.deepEqual(
            listed.filter((line) => strays.includes(line)),
            [],
            'listed files the store does not read as versions',
          );
          assert.deepEqual(listed, expected);
        });
      }
    });

    describe('checkpoint', () => {
      covers('checkpoint');

      /** Runs set, locate, zip-tools and the checkpoint block (or `checkpoint`) for `file`, and returns the run and its vars. */
      function checkpoint(
        box: Box,
        file: string,
        options: CoreOptions & { checkpoint?: string; fakeBin?: boolean } = {},
      ): { result: RunResult; values: Record<string, string> } {
        const result = run(
          box,
          [
            ...zipParts({ root: box.root, file, mode: options.mode ?? 'project', folder: options.folder ?? '' }),
            options.checkpoint === undefined ? guidePart('checkpoint') : rawPart('checkpoint', options.checkpoint),
            show('vname', 'vdir', 'stmp', 'vtmp', 'ts'),
            rawPart('pid', "printf '%s' \"$$\""),
            // An agent that keeps the checkpoint: the staged files go, the pair stays.
            guidePart('checkpoint-keep'),
          ],
          { shell, fakeBin: options.fakeBin ?? false },
        );
        return { result, values: vars(result) };
      }

      /** Checks the newest version of `file` is the checkpoint the block wrote, as the code reads it, and returns it. */
      async function assertCheckpoint(box: Box, file: string, options: CoreOptions, from: string, to: string): Promise<string> {
        const versions = await coreFor(box, options).listVersions(file);
        const newest = versions[0];
        assert.ok(newest, 'the code lists no version of the file');
        assert.equal(newest.kind, 'checkpoint');
        assert.equal(newest.source, 'agent');
        assert.equal(newest.note, GUIDE_NOTE);
        assert.ok(newest.timestamp >= from && newest.timestamp <= to, `timestamp ${newest.timestamp} not between ${from} and ${to}`);
        assert.deepEqual(fs.readFileSync(newest.versionPath), fs.readFileSync(file));
        const sidecar = fs.readFileSync(newest.versionPath + META_SUFFIX, 'utf8');
        const parsed = parseSidecar(sidecar);
        assert.ok(parsed.ok, 'the sidecar does not parse');
        const meta: VersionMeta = { kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' };
        assert.deepEqual(parsed.meta, meta);
        assert.equal(sidecar, serializeSidecar(meta), 'the sidecar text is not the one the code writes');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        return newest.versionPath;
      }

      it('starts from the default size limit of the code', () => {
        assert.match(block('checkpoint'), new RegExp(`^limit_mb=${DEFAULT_SETTINGS.maxFileSizeMB}\\b`, 'm'));
      });

      it('writes a version and a sidecar the code reads as an agent checkpoint with the note, in project mode', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'my file.test.ts');
        writeFile(file, 'export const a = 1;\n');
        const from = formatTimestamp(Date.now());
        const { result, values } = checkpoint(box, file);
        const to = formatTimestamp(Date.now());
        const version = await assertCheckpoint(box, file, {}, from, to);
        assert.equal(posix.basename(version), values['vname']);
        assert.equal(values['vdir'], codeLocation(box, file).versionDir);
        assert.equal(cleanStdout(result, 'checkpoint'), `${values['vname'] ?? ''}\n${sidecarFileName(values['vname'] ?? '')}\n`);
      });

      it('writes the checkpoint where the code looks in folder mode with a ~/ storage folder', async () => {
        const box = makeBox();
        const options: CoreOptions = { mode: 'folder', folder: '~/hk store' };
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        const from = formatTimestamp(Date.now());
        checkpoint(box, file, options);
        const version = await assertCheckpoint(box, file, options, from, formatTimestamp(Date.now()));
        assert.ok(version.startsWith(projectStorageRoot(box.project, storageTarget('folder', path.join(box.dir, 'hk store')), posix)));
      });

      it('writes the checkpoint of a file outside the project under _external, where the code looks', async () => {
        const box = makeBox();
        const options: CoreOptions = { mode: 'project', folder: path.join(box.dir, 'store dir') };
        const file = path.join(box.dir, 'elsewhere dir', 'notes.md');
        writeFile(file, '# notes\n');
        const from = formatTimestamp(Date.now());
        checkpoint(box, file, options);
        const version = await assertCheckpoint(box, file, options, from, formatTimestamp(Date.now()));
        assert.ok(version.startsWith(path.join(box.dir, 'store dir', '_external') + '/'));
      });

      for (const fileName of ['.env.local', 'Makefile']) {
        it(`names the checkpoint of ${fileName} so the code reads it back`, async () => {
          const box = makeBox();
          const file = path.join(box.root, fileName);
          writeFile(file, 'x\n');
          const from = formatTimestamp(Date.now());
          const { values } = checkpoint(box, file);
          await assertCheckpoint(box, file, {}, from, formatTimestamp(Date.now()));
          const parsed = parseVersionFileName(values['vname'] ?? '');
          assert.ok(parsed, `not a version name: ${values['vname'] ?? ''}`);
          assert.deepEqual({ name: parsed.name, ext: parsed.ext }, splitName(fileName));
        });
      }

      it('names its temp files <name>.<pid>.hk-tmp as the code does, and they never read as versions or sidecars', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        const { result, values } = checkpoint(box, file);
        const pid = cleanStdout(result, 'pid');
        const vname = values['vname'] ?? '';
        const vdir = values['vdir'] ?? '';
        assert.equal(values['stmp'], posix.join(vdir, tempFileName(sidecarFileName(vname), pid)));
        assert.equal(values['vtmp'], posix.join(vdir, tempFileName(vname, pid)));
        for (const temp of [values['stmp'] ?? '', values['vtmp'] ?? '']) {
          const name = posix.basename(temp);
          assert.ok(name.endsWith(TEMP_SUFFIX));
          assert.equal(parseVersionFileName(name), undefined, `${name} reads as a version`);
          assert.equal(versionNameOfSidecar(name), undefined, `${name} reads as a sidecar`);
        }
      });

      it('links the sidecar into place before the version (Rule 10)', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        const fake = fakeLink(box);
        const { values } = checkpoint(box, file, { fakeBin: true });
        const vname = values['vname'] ?? '';
        const vdir = values['vdir'] ?? '';
        assert.deepEqual(linkTargets(fake), [posix.join(vdir, sidecarFileName(vname)), posix.join(vdir, vname)]);
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it("keeps the user's version byte for byte when it appears at the name right before the version link", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const userSidecar = serializeSidecar({ kind: 'disk' });
        const fake = fakeLink(box, { on: 'version', content: 'user save\n', sidecar: userSidecar });
        const { values } = checkpoint(box, file, { fakeBin: true });
        const taken = racedFor(fake);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
        assert.equal(fs.readFileSync(taken + META_SUFFIX, 'utf8'), userSidecar, "the user's sidecar changed");
        assert.notEqual(values['vname'], posix.basename(taken), 'the checkpoint kept the taken name');
        await assertRaceOutcome(box, file, taken, 'disk');
      });

      it("takes its sidecar back off the user's version when the version appears right before the sidecar link", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const fake = fakeLink(box, { on: 'sidecar', content: 'user save\n' });
        checkpoint(box, file, { fakeBin: true });
        const taken = racedFor(fake);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
        assert.ok(!fs.existsSync(taken + META_SUFFIX), "an agent sidecar was left on the user's version");
        await assertRaceOutcome(box, file, taken, 'save');
      });

      for (const swapped of [true, false]) {
        it(
          swapped
            ? "HK-45: keeps, with its exact bytes, a sidecar that takes the name after the rollback's last look and before its removal"
            : 'HK-45: control: the rollback still removes its own sidecar when nothing takes the name',
          () => {
            const box = makeBox();
            const file = path.join(box.root, 'src', 'a.ts');
            writeFile(file, 'agent copy\n');
            const fake = fakeLink(box, { on: 'sidecar', content: 'user save\n' });
            const theirs = serializeSidecar({ kind: 'disk' });
            const result = run(
              box,
              [
                ...zipParts({ root: box.root, file }),
                rawPart('swap', swapBeforeRemoval(swapped ? 1 : 99, '$vdir/$vname.meta.json', theirs)),
                guidePart('checkpoint'),
                guidePart('checkpoint-keep'),
              ],
              { shell, fakeBin: true },
            );
            const taken = racedFor(fake);
            assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
            if (swapped) {
              assert.equal(fs.readFileSync(taken + META_SUFFIX, 'utf8'), theirs, 'the sidecar that took the name is gone or changed');
            } else {
              assert.ok(!fs.existsSync(taken + META_SUFFIX), `the rollback left its own sidecar: ${output(result, 'checkpoint').stdout}`);
            }
            assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
          },
        );
      }

      it('HK-01: places the files with the two-argument link, never ln or mv', () => {
        assertPublishesWithLink(block('checkpoint'));
      });

      it('HK-45: records vsum, the cksum of the version it linked', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'export const a = 1;\n');
        const result = run(
          box,
          [...zipParts({ root: box.root, file }), guidePart('checkpoint'), rawPart('cksum', 'cksum < "$vdir/$vname"'), show('vname', 'vsum')],
          { shell },
        );
        const values = vars(result);
        assert.notEqual(values['vname'], '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        assert.deepEqual(cksumFields(values['vsum'] ?? ''), cksumFields(cleanStdout(result, 'cksum')), `vsum is "${values['vsum'] ?? ''}"`);
      });

      it('never reuses the name of a version that exists, and leaves the user versions as they were', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent\n');
        const core = coreFor(box);
        const now = Math.floor(Date.now() / 1000) * 1000;
        const taken: string[] = [];
        for (let second = 0; second < 3; second++) {
          taken.push(await keep(core, file, now + second * 1000, `user ${second}\n`, { kind: second === 1 ? 'disk' : 'save' }));
        }
        const before = snapshot(path.join(box.root, '.history'));
        const { values } = checkpoint(box, file);
        const vname = values['vname'] ?? '';
        assert.ok(!taken.map((versionPath) => posix.basename(versionPath)).includes(vname), `reused ${vname}`);
        const after = snapshot(path.join(box.root, '.history'));
        for (const [relative, content] of Object.entries(before)) {
          assert.equal(after[relative], content, `the user's ${relative} changed`);
        }
        const versions = await core.listVersions(file);
        assert.equal(versions.length, 4);
        assert.equal(versions.filter((version) => version.source === 'agent').length, 1);
      });

      it('writes nothing and says so for a file bigger than the limit, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(MB + 1, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=1');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.match(output(result, 'checkpoint').stdout, /bigger than maxFileSizeMB/);
        assert.deepEqual(snapshot(path.join(box.root, '.history')), {});
        const outcome = await coreFor(box, { maxFileSizeMB: 1 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.deepEqual(outcome, { saved: false, reason: 'tooLarge' });
      });

      it('prints no error when it skips a file bigger than the limit that has no history yet', () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(MB + 1, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=1');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.equal(output(result, 'checkpoint').stderr, '');
      });

      it('writes a checkpoint of a file exactly at the limit, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(MB, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=1');
        checkpoint(box, file, { checkpoint: script });
        const versions = await coreFor(box, { maxFileSizeMB: 1 }).listVersions(file);
        assert.equal(versions.length, 1);
        const outcome = await coreFor(box, { maxFileSizeMB: 1 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.equal(outcome.saved, true);
      });

      it('writes a checkpoint of a big file when the limit is 0, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(6 * MB, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=0');
        checkpoint(box, file, { checkpoint: script });
        assert.equal((await coreFor(box, { maxFileSizeMB: 0 }).listVersions(file)).length, 1);
        const outcome = await coreFor(box, { maxFileSizeMB: 0 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.equal(outcome.saved, true);
      });

      it('writes nothing for a file bigger than a decimal limit of 0.5, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'big.bin');
        writeFile(file, Buffer.alloc(10 * MB, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=0.5');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.match(cleanStdout(result, 'checkpoint'), /bigger than maxFileSizeMB/);
        assert.deepEqual(snapshot(path.join(box.root, '.history')), {});
        const outcome = await coreFor(box, { maxFileSizeMB: 0.5 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.deepEqual(outcome, { saved: false, reason: 'tooLarge' });
      });

      it('writes a checkpoint of a file exactly at a decimal limit of 0.5, like the code', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'small.bin');
        writeFile(file, Buffer.alloc(MB / 2, 97));
        const script = blockWithLine('checkpoint', /^limit_mb=\d+/m, 'limit_mb=0.5');
        const { result } = checkpoint(box, file, { checkpoint: script });
        assert.equal(output(result, 'checkpoint').stderr, '');
        assert.equal((await coreFor(box, { maxFileSizeMB: 0.5 }).listVersions(file)).length, 1);
        const outcome = await coreFor(box, { maxFileSizeMB: 0.5 }).saveVersion(file, { kind: 'checkpoint', source: 'agent', force: true });
        assert.equal(outcome.saved, true);
      });

      it('leaves the folder as it was and no temp file when the copy fails, and says no checkpoint was written', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'a\n');
        await keep(coreFor(box), file, past(0), 'user\n');
        const before = snapshot(path.join(box.root, '.history'));
        fakeCommand(box, 'cp', `for last; do :; done\nprintf 'partial' > "$last"\nexit 1`);
        const { result, values } = checkpoint(box, file, { fakeBin: true });
        assert.deepEqual(snapshot(path.join(box.root, '.history')), before);
        assert.match(output(result, 'checkpoint').stdout, /no checkpoint/);
        assert.equal(values['vname'], '', 'vname still names a checkpoint that was not written');
      });
    });

    describe('example', () => {
      covers('example');
      const EXAMPLE_ROOT = '/Users/me/projects/alpha';

      it('writes the checkpoint of src/parse.ts the code reads, prints its two files and the sidecar, and leaves no temp file', async () => {
        const box = makeBox('alpha');
        const original = block('example');
        assert.ok(original.includes(EXAMPLE_ROOT), `expected the example root ${EXAMPLE_ROOT} in the block`);
        const script = original.split(EXAMPLE_ROOT).join(box.root);
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        const from = formatTimestamp(Date.now());
        const result = run(box, [rawPart('example', script), show('vdir', 'name', 'ext', 'vname'), guidePart('checkpoint-keep')], { shell });
        const to = formatTimestamp(Date.now());
        const values = vars(result);
        const loc = codeLocation(box, file);
        assert.equal(values['vdir'], loc.versionDir);
        assert.equal(values['name'], loc.name);
        assert.equal(values['ext'], loc.ext);

        const versions = await coreFor(box).listVersions(file);
        assert.equal(versions.length, 1);
        const version = versions[0];
        assert.ok(version);
        assert.equal(version.kind, 'checkpoint');
        assert.equal(version.source, 'agent');
        assert.equal(version.note, GUIDE_NOTE);
        assert.ok(version.timestamp >= from && version.timestamp <= to);
        assert.equal(posix.basename(version.versionPath), values['vname']);
        assert.deepEqual(fs.readFileSync(version.versionPath), fs.readFileSync(file));
        const meta: VersionMeta = { kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' };
        const vname = values['vname'] ?? '';
        assert.equal(cleanStdout(result, 'example'), `${vname}\n${sidecarFileName(vname)}\n${serializeSidecar(meta)}`);
        assert.deepEqual(fs.readdirSync(loc.versionDir).sort(), [vname, sidecarFileName(vname)].sort());
        assert.deepEqual(tempFilesUnder(box.dir), []);
      });

      it('finds the same version folder as the locate block for its own file in project mode', () => {
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'x\n');
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const viaExample = vars(run(box, [rawPart('example', script), show('vdir', 'name', 'ext')], { shell }));
        const viaLocate = vars(run(box, [...setAndLocate({ root: box.root, file }), show('vdir', 'name', 'ext')], { shell }));
        assert.deepEqual(viaExample, viaLocate);
      });

      it('HK-01: places the files with the two-argument link, never ln or mv', () => {
        assertPublishesWithLink(block('example'));
      });

      it('HK-45: records vsum, the cksum of the version it linked', () => {
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script), rawPart('cksum', 'cksum < "$vdir/$vname"'), show('vname', 'vsum')], { shell });
        const values = vars(result);
        assert.notEqual(values['vname'], '', `no checkpoint: ${output(result, 'example').stdout}`);
        assert.deepEqual(cksumFields(values['vsum'] ?? ''), cksumFields(cleanStdout(result, 'cksum')), `vsum is "${values['vsum'] ?? ''}"`);
      });

      it("keeps the user's version and sidecar byte for byte when they appear at the name right before the version link", async () => {
        const box = makeBox('alpha');
        const file = path.join(box.root, 'src', 'parse.ts');
        writeFile(file, 'export function parse() {}\n');
        const userSidecar = serializeSidecar({ kind: 'disk' });
        const fake = fakeLink(box, { on: 'version', content: 'user save\n', sidecar: userSidecar });
        const script = block('example').split(EXAMPLE_ROOT).join(box.root);
        const result = run(box, [rawPart('example', script), show('vname'), guidePart('checkpoint-keep')], { shell, fakeBin: true });
        const taken = racedFor(fake);
        assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
        assert.equal(fs.readFileSync(taken + META_SUFFIX, 'utf8'), userSidecar, "the user's sidecar changed");
        assert.notEqual(vars(result)['vname'], posix.basename(taken));
        await assertRaceOutcome(box, file, taken, 'disk');
      });

      for (const swapped of [true, false]) {
        it(
          swapped
            ? "HK-45: keeps, with its exact bytes, a sidecar that takes the name after the rollback's last look and before its removal"
            : 'HK-45: control: the rollback still removes its own sidecar when nothing takes the name',
          () => {
            const box = makeBox('alpha');
            const file = path.join(box.root, 'src', 'parse.ts');
            writeFile(file, 'export function parse() {}\n');
            const fake = fakeLink(box, { on: 'sidecar', content: 'user save\n' });
            const theirs = serializeSidecar({ kind: 'disk' });
            const script = block('example').split(EXAMPLE_ROOT).join(box.root);
            const result = run(
              box,
              [rawPart('swap', swapBeforeRemoval(swapped ? 1 : 99, '$vdir/$vname.meta.json', theirs)), rawPart('example', script), guidePart('checkpoint-keep')],
              { shell, fakeBin: true },
            );
            const taken = racedFor(fake);
            assert.equal(fs.readFileSync(taken, 'utf8'), 'user save\n', "the user's version changed");
            if (swapped) {
              assert.equal(fs.readFileSync(taken + META_SUFFIX, 'utf8'), theirs, 'the sidecar that took the name is gone or changed');
            } else {
              assert.ok(!fs.existsSync(taken + META_SUFFIX), `the rollback left its own sidecar: ${output(result, 'example').stdout}`);
            }
            assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
          },
        );
      }
    });

    describe('disk-check', () => {
      covers('disk-check');

      it("prints the newest version, its disk sidecar and that it equals the file after the extension's capture", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'edited\n');
        const core = coreFor(box);
        await keep(core, file, past(0), 'old\n');
        const newest = await keep(core, file, past(1), 'edited\n', { kind: 'disk' });
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('disk-check'), viewVars()], { shell });
        const lines = unview(result, cleanStdout(result, 'disk-check'));
        const sidecar = fs.readFileSync(newest + META_SUFFIX, 'utf8');
        assert.equal(lines, `${newest}\n${sidecar}the newest version equals the file\n`);
        const parsed = parseSidecar(sidecar);
        assert.ok(parsed.ok);
        assert.deepEqual(parsed.meta, { kind: 'disk' });
      });

      it('prints a save kind the code agrees with for a newest version without a sidecar', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'same\n');
        const newest = await keep(coreFor(box), file, past(0), 'same\n');
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('disk-check'), viewVars()], { shell });
        const lines = linesOf(unview(result, cleanStdout(result, 'disk-check')));
        assert.equal(lines[0], newest);
        const parsed = parseSidecar(lines[1] ?? '');
        assert.ok(parsed.ok, `not a sidecar: ${lines[1] ?? ''}`);
        assert.equal(parsed.meta.kind, (await coreFor(box).listVersions(file))[0]?.kind);
        assert.equal(lines[2], 'the newest version equals the file');
      });

      it('shows the difference and does not claim equality when the file changed after the newest version', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'newer\n');
        const newest = await keep(coreFor(box), file, past(0), 'older\n', { kind: 'disk' });
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('disk-check'), viewVars()], { shell });
        const printed = unview(result, cleanStdout(result, 'disk-check'));
        assert.ok(printed.startsWith(`${newest}\n`));
        assert.ok(!printed.includes('the newest version equals the file'));
        assert.match(printed, /^-older$/m);
        assert.match(printed, /^\+newer$/m);
      });

      it('heads the diff with the bare paths of the newest version and the file, without quotes or a time', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'my file [1].ts');
        writeFile(file, 'newer\n');
        const newest = await keep(coreFor(box), file, past(0), 'older\n', { kind: 'disk' });
        const result = run(box, [...viewParts({ root: box.root, file }), guidePart('disk-check'), viewVars()], { shell });
        const printed = unview(result, cleanStdout(result, 'disk-check'));
        const headers = linesOf(printed).filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
        assert.deepEqual(headers, [`--- ${newest}`, `+++ ${file}`]);
      });
    });

    describe('deleted and deleted-restore', () => {
      covers('deleted');
      covers('deleted-restore');

      /** History for files that are gone and one that is there, made by the code. Returns the deleted ones the code lists. */
      async function deletedHistory(box: Box, options: CoreOptions): Promise<string[]> {
        const core = coreFor(box, options);
        const kept = path.join(box.root, 'src', 'kept.ts');
        writeFile(kept, 'kept\n');
        await keep(core, kept, past(0), 'kept\n');
        const gone = path.join(box.root, 'src', 'gone.ts');
        await keep(core, gone, past(1), 'gone 1\n');
        await keep(core, gone, past(2), 'gone 2\n', { kind: 'checkpoint', note: 'before', source: 'agent' });
        await keep(core, path.join(box.root, 'src', 'sub dir', 'lost file.md'), past(3), '# lost\n');
        await keep(core, path.join(box.root, '.env.local'), past(4), 'A=1\n');
        await keep(core, path.join(box.root, 'Makefile'), past(5), 'all:\n');
        await keep(core, path.join(box.root, 'café.txt'), past(6), 'é\n');
        const loc = codeLocation(box, path.join(box.root, 'src', 'ghost.ts'), options);
        writeFile(path.join(loc.versionDir, tempFileName(versionFileName(loc, '20261120091000'), '3')), 'tmp\n');
        const deleted = (await core.listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath);
        assert.equal(deleted.length, 5);
        return byteSorted(deleted);
      }

      for (const mode of ['project', 'folder'] as const) {
        it(`lists every file with history but no source, once each and sorted, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const expected = await deletedHistory(box, options);
          const file = path.join(box.root, 'src', 'kept.ts');
          const result = run(box, [...zipParts({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
        });

        it(`lists only the sources the store reports as deleted, none from a file the store does not read as a version, in ${mode} mode`, async () => {
          const box = makeBox(`${SEARCH_TEXT} app`);
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const { file } = await messyStore(box, options);
          const expected = byteSorted(
            (await coreFor(box, options).listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath),
          );
          assert.deepEqual(expected, byteSorted([path.join(box.root, 'lib dir', 'gone.ts'), path.join(box.root, 'notes.md')]));
          const result = run(box, [...zipParts({ root: box.root, file, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
        });
      }

      it('recreates a deleted file and its folder from the newest version, so the code no longer lists it as deleted', async () => {
        const box = makeBox();
        const options: CoreOptions = { mode: 'folder', folder: path.join(box.dir, 'store dir') };
        await deletedHistory(box, options);
        const core = coreFor(box, options);
        await keep(core, path.join(box.root, 'src', 'sub dir', 'lost file.md'), past(9), '# lost, newest\n');
        const file = path.join(box.root, 'src', 'sub dir', 'lost file.md');
        assert.ok(!fs.existsSync(path.dirname(file)), 'the fixture needs the folder of the deleted file to be gone too');
        const before = snapshot(path.join(box.dir, 'store dir'));
        const result = run(box, [...zipParts({ root: box.root, file, mode: 'folder', folder: options.folder ?? '' }), guidePart('deleted-restore')], {
          shell,
        });
        assert.equal(cleanStdout(result, 'deleted-restore'), '');
        assert.equal(fs.readFileSync(file, 'utf8'), '# lost, newest\n');
        assert.deepEqual(snapshot(path.join(box.dir, 'store dir')), before);
        // The fixture plants a temp file in the store; the block's own temp file sits next to the target, in the project.
        assert.deepEqual(tempFilesUnder(box.root), [], 'temp files left');
        const listed = (await core.listFiles(box.project)).find((history) => history.sourcePath === file);
        assert.equal(listed?.deleted, false);
      });

      it('takes the source from the version timestamp, not from an earlier _<14 digits> in the file name', async () => {
        const box = makeBox();
        const core = coreFor(box);
        const there = path.join(box.root, 'logs', 'log_20240101120000.txt');
        writeFile(there, 'there\n');
        await keep(core, there, past(0), 'there\n');
        await keep(core, path.join(box.root, 'logs', 'old_20230101000000_b.md'), past(1), 'gone\n');
        const expected = (await core.listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath);
        assert.deepEqual(expected, [path.join(box.root, 'logs', 'old_20230101000000_b.md')]);
        const result = run(box, [...zipParts({ root: box.root, file: there }), guidePart('deleted')], { shell });
        assert.deepEqual(linesOf(cleanStdout(result, 'deleted')), expected);
      });

      it('refuses to overwrite the file when it exists again, and says so', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'back.ts');
        await keep(coreFor(box), file, past(0), 'old content\n');
        writeFile(file, 'new content\n');
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore')], { shell });
        assert.equal(cleanStdout(result, 'deleted-restore'), `the file exists, nothing restored: ${file}\n`);
        assert.equal(fs.readFileSync(file, 'utf8'), 'new content\n');
      });

      it('keeps a file another writer recreates after the check and before the link, says nothing was restored, and leaves the history alone', async () => {
        const box = makeBox();
        const file = path.join(box.root, 'gone dir', 'back file.ts');
        await keep(coreFor(box), file, past(0), 'old content\n');
        assert.ok(!fs.existsSync(path.dirname(file)), 'the fixture needs the folder of the deleted file to be gone');
        // A fake mkdir: makes the folder, then, once, writes the other writer's file into it before the block links.
        const mark = path.join(box.dir, 'mkdir race.txt');
        fakeCommand(
          box,
          'mkdir',
          [
            `${shQuote(realCommand('mkdir'))} "$@" || exit $?`,
            `if [ ! -e ${shQuote(mark)} ]; then`,
            `  : > ${shQuote(mark)}`,
            `  printf '%s' theirs > ${shQuote(file)}`,
            'fi',
          ].join('\n'),
        );
        const before = snapshot(path.join(box.root, '.history'));
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore')], { shell, fakeBin: true });
        assert.ok(fs.existsSync(mark), 'the block never made the folder with mkdir, so the race never ran');
        assert.equal(fs.readFileSync(file, 'utf8'), 'theirs', 'the block replaced the file the other writer made');
        assert.equal(output(result, 'deleted-restore').stdout, `the file exists or can't be written, nothing restored: ${file}\n`);
        assert.deepEqual(snapshot(path.join(box.root, '.history')), before, 'the history changed');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      });

      it('HK-01: deleted-restore places the file with the two-argument link, never ln or mv', () => {
        assertPublishesWithLink(block('deleted-restore'));
      });

      it('creates neither the file nor its folder, and says so, when the file has no version', () => {
        const box = makeBox();
        const file = path.join(box.root, 'never dir', 'never.ts');
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('deleted-restore')], { shell });
        assert.equal(cleanStdout(result, 'deleted-restore'), `no version found, nothing restored: ${file}\n`);
        assert.ok(!fs.existsSync(path.dirname(file)), 'the folder was created');
      });
    });

    describe('settings', () => {
      covers('settings');

      it('prints the historyKeeper lines of .vscode/settings.json and nothing else', () => {
        const box = makeBox();
        writeFile(
          path.join(box.root, '.vscode', 'settings.json'),
          [
            '{',
            '  // history',
            '  "historyKeeper.storage.mode": "folder",',
            '  "editor.tabSize": 2,',
            '  "historyKeeperish": true,',
            '  // "historyKeeper.daysLimit": 7,',
            '  "historyKeeper.maxFileSizeMB": 0',
            '}',
            '',
          ].join('\n'),
        );
        const result = run(box, [guidePart('set'), assign({ root: box.root, file: path.join(box.root, 'a.ts') }), guidePart('settings')], { shell });
        assert.deepEqual(linesOf(cleanStdout(result, 'settings')), [
          '  "historyKeeper.storage.mode": "folder",',
          '  // "historyKeeper.daysLimit": 7,',
          '  "historyKeeper.maxFileSizeMB": 0',
        ]);
      });

      it('prints nothing, not even an error, when the project has no settings file', () => {
        const box = makeBox();
        const result = run(box, [guidePart('set'), assign({ root: box.root, file: path.join(box.root, 'a.ts') }), guidePart('settings')], { shell });
        assert.equal(cleanStdout(result, 'settings'), '');
      });
    });

    describe('project-json', () => {
      covers('project-json');

      for (const [what, rootName] of [
        ['a space in its name', 'my app'],
        ['a non-ASCII name', 'café app'],
      ] as const) {
        it(`finds only the project.json that names the root, for a root with ${what}`, async () => {
          const box = makeBox(rootName);
          const folder = path.join(box.dir, 'store dir');
          const others: ProjectInfo[] = [
            { name: `${rootName} 2`, root: `${box.root} 2` },
            { name: 'other', root: path.join(box.dir, 'other') },
          ];
          const projects = [box.project, ...others];
          const core = coreFor(box, { mode: 'folder', folder, projects });
          for (const project of projects) {
            await keep(core, path.join(project.root, 'a.ts'), past(0), 'a\n');
          }
          const expected = posix.join(projectStorageRoot(box.project, storageTarget('folder', folder), posix), PROJECT_FILE);
          assert.ok(fs.existsSync(expected), 'the code wrote no project.json');
          const result = run(
            box,
            [...setAndLocate({ root: box.root, file: path.join(box.root, 'a.ts'), mode: 'folder', folder }), guidePart('project-json')],
            { shell },
          );
          assert.deepEqual(linesOf(cleanStdout(result, 'project-json')), [expected]);
        });
      }

      it('looks in the expanded folder when the storage folder starts with ~/', async () => {
        const box = makeBox();
        const core = coreFor(box, { mode: 'folder', folder: '~/hk store' });
        await keep(core, path.join(box.root, 'a.ts'), past(0), 'a\n');
        const result = run(
          box,
          [...setAndLocate({ root: box.root, file: path.join(box.root, 'a.ts'), mode: 'folder', folder: '~/hk store' }), guidePart('project-json')],
          { shell },
        );
        const expected = posix.join(projectStorageRoot(box.project, storageTarget('folder', path.join(box.dir, 'hk store')), posix), PROJECT_FILE);
        assert.deepEqual(linesOf(cleanStdout(result, 'project-json')), [expected]);
      });
    });

    describe('cleanup', () => {
      covers('cleanup');
      covers('checkpoint-keep');

      /** The user's history of `file` and an earlier agent checkpoint of another file, all made by the code. */
      async function mixedHistory(box: Box, file: string): Promise<{ userCheckpoint: string; escapedNote: string; otherAgent: string }> {
        const core = coreFor(box);
        writeFile(file, 'current\n');
        await keep(core, file, past(0), 'saved\n');
        await keep(core, file, past(1), 'disk\n', { kind: 'disk' });
        const userCheckpoint = await keep(core, file, past(2), 'mine\n', { kind: 'checkpoint', note: 'my own checkpoint' });
        const escapedNote = await keep(core, file, past(3), 'quoted\n', { kind: 'checkpoint', note: 'copy "source": "agent" here' });
        await keep(core, file, past(4), 'restore\n', { kind: 'beforeRestore' });
        const otherAgent = await keep(core, path.join(box.root, 'src', 'other.ts'), past(5), 'other\n', {
          kind: 'checkpoint',
          note: 'earlier',
          source: 'agent',
        });
        return { userCheckpoint, escapedNote, otherAgent };
      }

      /**
       * Runs set, locate, zip-tools and the checkpoint block for `file`, then the lines `change` when given (they see
       * `$vdir/$vname`, the pair the block wrote), then cleanup, all in one shell. Returns the run and the pair's path.
       */
      function checkpointThenCleanup(box: Box, file: string, change?: string): { result: RunResult; written: string } {
        const result = run(
          box,
          [
            ...zipParts({ root: box.root, file }),
            guidePart('checkpoint'),
            show('vname'),
            ...(change === undefined ? [] : [rawPart('change', change)]),
            guidePart('cleanup'),
          ],
          { shell },
        );
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        return { result, written: path.join(codeLocation(box, file).versionDir, vname) };
      }

      it("HK-45: deletes this session's checkpoint and its sidecar and nothing else", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        await mixedHistory(box, file);
        const hist = path.join(box.root, '.history');
        const before = snapshot(hist);
        const versionsBefore = await coreFor(box).listVersions(file);
        const { written } = checkpointThenCleanup(box, file);
        assert.ok(!fs.existsSync(written), 'the checkpoint is still there');
        assert.ok(!fs.existsSync(written + META_SUFFIX), 'its sidecar is still there');
        assert.deepEqual(snapshot(hist), before);
        assert.deepEqual(await coreFor(box).listVersions(file), versionsBefore);
      });

      it("HK-45: lists no sidecar, neither another agent's nor the user's", async () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        await mixedHistory(box, file);
        const { result } = checkpointThenCleanup(box, file);
        const listed = linesOf(output(result, 'cleanup').stdout).filter((line) => line.endsWith(META_SUFFIX));
        assert.deepEqual(listed, [], 'the block lists sidecars');
      });

      it('HK-45: no longer picks sidecars by the text "source": "agent"', () => {
        assert.doesNotMatch(commandText(block('cleanup')), /grep[^\n]*"source": "agent"/);
      });

      it('HK-45: keeps a pair whose sidecar was rewritten as compact JSON with a top-level source agent, which is not the bytes it wrote', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const compact = JSON.stringify({ kind: 'checkpoint', note: GUIDE_NOTE, source: 'agent' });
        const parsed = parseSidecar(compact);
        assert.ok(parsed.ok && parsed.meta.source === 'agent', 'the code must read the compact sidecar as an agent one');
        const { written } = checkpointThenCleanup(box, file, `printf '%s\\n' ${shQuote(compact)} > "$vdir/$vname.meta.json"`);
        assert.equal(fs.readFileSync(written + META_SUFFIX, 'utf8'), `${compact}\n`, 'the sidecar is gone or changed');
        assert.deepEqual(fs.readFileSync(written), fs.readFileSync(file), 'the version is gone or changed');
      });

      it('HK-45: keeps a pair whose sidecar became a user\'s, with "source": "agent" only inside a nested object', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const nested = `${JSON.stringify({ kind: 'checkpoint', note: 'my own', extra: { source: 'agent' } }, null, 2)}\n`;
        const parsed = parseSidecar(nested);
        assert.ok(parsed.ok && parsed.meta.source === undefined, "the code must read the nested sidecar as the user's");
        const { written } = checkpointThenCleanup(box, file, `printf '%s' ${shQuote(nested)} > "$vdir/$vname.meta.json"`);
        assert.equal(fs.readFileSync(written + META_SUFFIX, 'utf8'), nested, "the user's sidecar is gone or changed");
        assert.ok(fs.existsSync(written), "the user's version is gone");
      });

      it('HK-45: keeps a pair whose version was replaced at the same path after the checkpoint', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const { written } = checkpointThenCleanup(
          box,
          file,
          `printf 'replaced\\n' > "$vdir/$vname.new" && mv -f -- "$vdir/$vname.new" "$vdir/$vname"`,
        );
        assert.equal(fs.readFileSync(written, 'utf8'), 'replaced\n', 'the replaced version is gone or changed');
        assert.ok(fs.existsSync(written + META_SUFFIX), 'the sidecar is gone');
      });

      it("HK-45: keeps a pair whose sidecar was replaced at the same path by another agent's", () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const theirs = serializeSidecar({ kind: 'checkpoint', note: 'another agent', source: 'agent' });
        const { written } = checkpointThenCleanup(box, file, `printf '%s' ${shQuote(theirs)} > "$vdir/$vname.meta.json"`);
        assert.equal(fs.readFileSync(written + META_SUFFIX, 'utf8'), theirs, "the other agent's sidecar is gone or changed");
        assert.ok(fs.existsSync(written), 'the version is gone');
      });

      // A shell function stands in for a command of the block and swaps a file in under the pair's name right after the
      // command ran, once: the interval between cleanup's checks and its removal, or between the link and the checksum.
      // `mv -f` gives the name a new file, as an independent writer would.
      function swapAfter(command: string, target: string, content: string): string {
        return [
          `${command}() {`,
          `  command ${command} "$@"; hk_status=$?`,
          `  if [ ! -e "$root/.hk-swapped" ]; then`,
          `    : > "$root/.hk-swapped"`,
          `    printf '%s' ${shQuote(content)} > "${target}.swap" && mv -f -- "${target}.swap" "${target}"`,
          '  fi',
          '  return $hk_status',
          '}',
        ].join('\n');
      }

      it('HK-45: keeps, with its exact bytes, a version that took the name after cleanup checked its checksum', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const { result, written } = checkpointThenCleanup(box, file, swapAfter('cksum', '$vdir/$vname', 'replaced after the check\n'));
        assert.equal(fs.readFileSync(written, 'utf8'), 'replaced after the check\n', 'the replacement is gone or changed');
        assert.ok(fs.existsSync(written + META_SUFFIX), 'the sidecar of a disputed pair is gone');
        assert.match(output(result, 'cleanup').stdout, new RegExp(posix.basename(written).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the block does not report the kept pair');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      });

      it('HK-45: keeps, with its exact bytes, a sidecar that took the name after cleanup compared it', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const theirs = serializeSidecar({ kind: 'checkpoint', note: 'another agent', source: 'agent' });
        const { written } = checkpointThenCleanup(box, file, swapAfter('cmp', '$vdir/$vname.meta.json', theirs));
        assert.equal(fs.readFileSync(written + META_SUFFIX, 'utf8'), theirs, "the other sidecar is gone or changed");
        assert.ok(fs.existsSync(written), 'the version of a disputed pair is gone');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      });

      it('HK-45: keeps a version that replaced the linked one before the checkpoint recorded its checksum, since the checksum comes from the staged bytes', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const swapVersion = [
          'link() {',
          '  command link "$@"; hk_status=$?',
          '  case $2 in',
          `    *${META_SUFFIX}) ;;`,
          '    *) if [ "$hk_status" -eq 0 ] && [ ! -e "$root/.hk-swapped" ]; then',
          '         : > "$root/.hk-swapped"',
          `         printf 'theirs\\n' > "$2.swap" && mv -f -- "$2.swap" "$2"`,
          '       fi ;;',
          '  esac',
          '  return $hk_status',
          '}',
        ].join('\n');
        const result = run(
          box,
          [
            ...zipParts({ root: box.root, file }),
            rawPart('swap', swapVersion),
            guidePart('checkpoint'),
            show('vname', 'vsum'),
            rawPart('cksum', 'command cksum < "$file"'),
            guidePart('cleanup'),
          ],
          { shell },
        );
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        const written = path.join(codeLocation(box, file).versionDir, vname);
        assert.equal(fs.readFileSync(written, 'utf8'), 'theirs\n', 'the replacement is gone or changed');
        assert.deepEqual(cksumFields(vars(result)['vsum'] ?? ''), cksumFields(cleanStdout(result, 'cksum')), 'vsum is not the checksum of the bytes the block staged');
      });

      it('HK-45: keeps a copy with the same bytes that took the name of its version, since it is not the file the block linked', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const { written } = checkpointThenCleanup(box, file, 'cp -- "$vdir/$vname" "$vdir/$vname.copy" && mv -f -- "$vdir/$vname.copy" "$vdir/$vname"');
        assert.equal(fs.readFileSync(written, 'utf8'), 'current\n', 'the copy is gone or changed');
        assert.ok(fs.existsSync(written + META_SUFFIX), 'the sidecar of a disputed pair is gone');
      });

      it("HK-45: keeps, with its exact bytes, a version that takes the name after cleanup's last look and before its removal", () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const { written } = checkpointThenCleanup(box, file, swapBeforeRemoval(1, '$vdir/$vname', 'taken after the last look\n'));
        assert.equal(fs.readFileSync(written, 'utf8'), 'taken after the last look\n', 'the version that took the name is gone or changed');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      });

      it("HK-45: keeps, with its exact bytes, a sidecar that takes the name after cleanup's last look and before its removal", () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const theirs = serializeSidecar({ kind: 'checkpoint', note: 'another agent', source: 'agent' });
        const { written } = checkpointThenCleanup(box, file, swapBeforeRemoval(2, '$vdir/$vname.meta.json', theirs));
        assert.equal(fs.readFileSync(written + META_SUFFIX, 'utf8'), theirs, 'the sidecar that took the name is gone or changed');
        assert.ok(!fs.existsSync(written), 'the checkpoint version is still there');
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
      });

      it('HK-45: control: cleanup still removes its own pair through the same removals when nothing takes a name', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const { result, written } = checkpointThenCleanup(box, file, swapBeforeRemoval(99, '$vdir/$vname', 'never\n'));
        assert.ok(!fs.existsSync(written), `the checkpoint is still there: ${output(result, 'cleanup').stdout}`);
        assert.ok(!fs.existsSync(written + META_SUFFIX), 'its sidecar is still there');
        assert.deepEqual(fs.readdirSync(path.dirname(written)), [], 'files left in the version folder');
      });

      it('HK-45: own_aside, in locate and in the example, names its private file <name>.<pid>.hk-aside, which the store never reads as a version, a sidecar or a staged copy', () => {
        for (const name of ['locate', 'example'] as const) {
          assert.ok(block(name).includes('do_aside="$1.$$.hk-aside"'), `own_aside in ${name} uses another private name`);
        }
        // An extensionless version is the hard case: `.<pid>` right after its timestamp reads as an extension.
        for (const publicName of ['Makefile_20261210120000', 'Makefile_20261210120000.meta.json', 'a_20261210120000.ts', 'a_20261210120000.ts.meta.json']) {
          const aside = `${publicName}.4242.hk-aside`;
          assert.equal(parseVersionFileName(aside), undefined, `${aside} reads as a version`);
          assert.equal(versionNameOfSidecar(aside), undefined, `${aside} reads as a sidecar`);
          assert.ok(!aside.endsWith(TEMP_SUFFIX), `${aside} reads as a staged copy`);
        }
      });

      it('HK-45: keeps a foreign sidecar it moved aside under its private name, and names both paths, when a third file takes the name before it can put it back', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const theirs = serializeSidecar({ kind: 'checkpoint', note: 'another agent', source: 'agent' });
        const third = serializeSidecar({ kind: 'checkpoint', note: 'a third writer', source: 'agent' });
        const takeBeforeLink = [
          'link() {',
          `  case $2 in *${META_SUFFIX}) if [ ! -e "$2" ]; then printf '%s' ${shQuote(third)} > "$2"; fi ;; esac`,
          '  command link "$@"',
          '}',
        ].join('\n');
        const { result, written } = checkpointThenCleanup(box, file, `${swapAfter('cmp', '$vdir/$vname.meta.json', theirs)}\n${takeBeforeLink}`);
        const sidecar = written + META_SUFFIX;
        assert.equal(fs.readFileSync(sidecar, 'utf8'), third, 'the third file is gone or changed');
        const aside = fs.readdirSync(path.dirname(written)).filter((name) => name.startsWith(posix.basename(sidecar) + '.') && name.endsWith('.hk-aside'));
        assert.equal(aside.length, 1, `no single private name kept: ${JSON.stringify(fs.readdirSync(path.dirname(written)))}`);
        const asidePath = path.join(path.dirname(written), aside[0] ?? '');
        assert.equal(fs.readFileSync(asidePath, 'utf8'), theirs, 'the foreign sidecar is gone or changed');
        const said = output(result, 'cleanup').stdout;
        assert.ok(said.includes(asidePath) && said.includes(sidecar), `the block does not name both paths: ${said}`);
      });

      it('HK-45: checkpoint-keep removes the two staged temp files and leaves the pair', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('checkpoint'), show('vname'), guidePart('checkpoint-keep')], { shell });
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        const written = path.join(codeLocation(box, file).versionDir, vname);
        assert.deepEqual(tempFilesUnder(box.dir), [], 'temp files left');
        assert.deepEqual(fs.readFileSync(written), fs.readFileSync(file), 'the version is gone or changed');
        assert.ok(fs.existsSync(written + META_SUFFIX), 'the sidecar is gone');
      });

      it('HK-45: the checkpoint keeps its two staged temp files as the same files as the pair, until cleanup', () => {
        const box = makeBox();
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'current\n');
        const result = run(box, [...zipParts({ root: box.root, file }), guidePart('checkpoint'), show('vname', 'stmp', 'vtmp')], { shell });
        const { vname = '', stmp = '', vtmp = '' } = vars(result);
        assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
        const written = path.join(codeLocation(box, file).versionDir, vname);
        assert.equal(fs.statSync(vtmp).ino, fs.statSync(written).ino, 'the staged version is not the linked version');
        assert.equal(fs.statSync(stmp).ino, fs.statSync(written + META_SUFFIX).ino, 'the staged sidecar is not the linked sidecar');
      });

      for (const which of ['userCheckpoint', 'escapedNote'] as const) {
        it(`deletes nothing when vname names a user's version (${which}), and says it is not a plain checkpoint of yours`, async () => {
          const box = makeBox();
          const file = path.join(box.root, 'src', 'a.ts');
          const made = await mixedHistory(box, file);
          const hist = path.join(box.root, '.history');
          const before = snapshot(hist);
          const vname = posix.basename(made[which]);
          const result = run(box, [...setAndLocate({ root: box.root, file }), assign({ vname }), guidePart('cleanup')], { shell });
          assert.deepEqual(snapshot(hist), before);
          assert.ok(
            linesOf(output(result, 'cleanup').stdout).includes(
              `${vname} is not a plain checkpoint of yours. If it is in the month's archive, ask the user to delete it in the History view.`,
            ),
            `expected the refusal line:\n${output(result, 'cleanup').stdout}`,
          );
        });
      }
    });

    // HK-20: the store reads folders at most 64 levels below a storage root (the root is level 0) and skips deeper
    // ones, so a version file sits at most 65 levels below $hist. The project-wide blocks must stop at the same place.
    describe('HK-20: project-wide blocks stop where the store stops reading', () => {
      /** Folder levels the store still reads below a storage root. */
      const READ_DEPTH = 64;

      /** A storage root with an agent checkpoint at the top, one in a folder 64 levels down and one 65 levels down. */
      interface DepthStore {
        /** A project file with no history, for the blocks' `$file`. */
        readonly file: string;
        /** The version in the folder 64 levels below the storage root. */
        readonly atLimit: string;
        /** The version in the folder 65 levels below the storage root. */
        readonly pastLimit: string;
      }

      /** `count` nested folders named `d` under `root`, short so 65 levels stay far below PATH_MAX. */
      function nested(root: string, count: number): string {
        return path.join(root, ...Array.from({ length: count }, () => 'd'));
      }

      /**
       * Agent checkpoints made by the code, all saved today with the search text and no source file on disk: one at
       * the top of the project, one whose folder is 64 levels below the storage root, one 65 levels below it.
       */
      async function depthStore(box: Box, options: CoreOptions): Promise<DepthStore> {
        const core = coreFor(box, options);
        const made = { kind: 'checkpoint', note: 'deep', source: 'agent' } as const;
        await keep(core, path.join(box.root, 'top.ts'), todayAt(0, 0, 3), `${SEARCH_TEXT} top\n`, made);
        const atLimitSource = path.join(nested(box.root, READ_DEPTH), 'a.ts');
        const pastLimitSource = path.join(nested(box.root, READ_DEPTH + 1), 'b.ts');
        const atLimit = await keep(core, atLimitSource, todayAt(0, 0, 5), `${SEARCH_TEXT} at the limit\n`, made);
        const pastLimit = await keep(core, pastLimitSource, todayAt(0, 0, 7), `${SEARCH_TEXT} past the limit\n`, made);
        for (const [source, levels] of [
          [atLimitSource, READ_DEPTH],
          [pastLimitSource, READ_DEPTH + 1],
        ] as const) {
          const loc = codeLocation(box, source, options);
          const depth = path.relative(loc.storageRoot, loc.versionDir).split(path.sep).length;
          assert.equal(depth, levels, `the fixture's version folder of ${source} is ${depth} levels below the storage root`);
        }
        const listed = (await storeVersions(box, options)).map((version) => version.versionPath);
        assert.ok(listed.includes(atLimit), 'the store does not list the version 64 levels down');
        assert.ok(fs.existsSync(pastLimit), 'the code kept no version 65 levels down');
        assert.ok(!listed.includes(pastLimit), 'the store lists the version 65 levels down');
        return { file: path.join(box.root, 'src', 'none.ts'), atLimit, pastLimit };
      }

      /** Fails unless `listed` names `atLimit` and not `pastLimit`. */
      function assertBoundary(listed: readonly string[], store: DepthStore): void {
        assert.ok(listed.includes(store.atLimit), `the block missed the version 64 levels down:\n${listed.join('\n')}`);
        assert.ok(!listed.includes(store.pastLimit), 'the block listed the version 65 levels down, which the store does not read');
      }

      for (const mode of ['project', 'folder'] as const) {
        it(`HK-20: recover-project lists the version 64 levels down and not the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const expected = (await storeVersions(box, options))
            .map((version) => version.versionPath)
            .filter((versionPath) => fs.readFileSync(versionPath, 'utf8').includes(SEARCH_TEXT));
          const result = run(
            box,
            [...viewParts({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }), guidePart('recover-project'), viewVars()],
            { shell },
          );
          const listed = linesOf(unview(result, cleanStdout(result, 'recover-project')));
          assertBoundary(listed, store);
          assert.deepEqual(byteSorted(listed), byteSorted(expected));
        });

        it(`HK-20: recent lists today's version 64 levels down and not the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const todayStamp = formatTimestamp(todayAt(12, 0, 0)).slice(0, 8);
          const expected = (await storeVersions(box, options))
            .filter((version) => version.timestamp.startsWith(todayStamp))
            .sort((a, b) => b.time - a.time)
            .map((version) => version.versionPath);
          const result = run(
            box,
            [...viewParts({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }), guidePart('recent'), viewVars()],
            { shell },
          );
          const recent = output(result, 'recent');
          assert.equal(recent.stderr, '');
          const listed = unview(result, recent.stdout)
            .split('\n')
            .filter((line) => line.startsWith('/'));
          assertBoundary(listed, store);
          assert.deepEqual(listed, expected);
        });

        it(`HK-20: deleted lists the source of the version 64 levels down and not of the one 65 levels down, as the store does, in ${mode} mode`, async () => {
          const box = makeBox();
          const options: CoreOptions = { mode, folder: path.join(box.dir, 'store dir') };
          const store = await depthStore(box, options);
          const expected = byteSorted(
            (await coreFor(box, options).listFiles(box.project)).filter((history) => history.deleted).map((history) => history.sourcePath),
          );
          const atLimitSource = path.join(nested(box.root, READ_DEPTH), 'a.ts');
          const pastLimitSource = path.join(nested(box.root, READ_DEPTH + 1), 'b.ts');
          const result = run(box, [...zipParts({ root: box.root, file: store.file, mode, folder: options.folder ?? '' }), guidePart('deleted')], { shell });
          const listed = linesOf(cleanStdout(result, 'deleted'));
          assert.ok(listed.includes(atLimitSource), `the block missed the source 64 levels down:\n${listed.join('\n')}`);
          assert.ok(!listed.includes(pastLimitSource), 'the block listed the source 65 levels down, which the store does not read');
          assert.deepEqual(listed, expected);
        });
      }
    });

    // HK-55: with an empty historyKeeper.storage.folder, the storage folder is the running VS Code's global storage,
    // which isn't always the stable build's. The blocks find it, and refuse to guess when there is none or more than one.
    describe('HK-55: the storage folder of the VS Code that runs', () => {
      /** The ways a file's versions depend on the storage folder: folder mode, and a file outside the project. */
      const CASES: readonly (readonly [string, StorageMode, (box: Box) => string])[] = [
        ['folder mode', 'folder', (box) => path.join(box.root, 'src', 'a.ts')],
        ['a file outside the project', 'project', (box) => path.join(box.dir, 'elsewhere dir', 'notes.md')],
      ];

      it('HK-55: locate takes the Code - Insiders storage folder when it is the only one under HOME, and prints it', () => {
        const box = makeBox();
        const insiders = hostFolder(box, 'Code - Insiders');
        const file = path.join(box.root, 'src', 'a.ts');
        const result = run(box, [...setAndLocate({ root: box.root, file, mode: 'folder', folder: '' }), show('sf', 'hist', 'vdir')], { shell });
        const values = vars(result);
        const expected = codeLocation(box, file, { mode: 'folder', folder: insiders });
        assert.equal(values['sf'], insiders, 'sf');
        assert.equal(values['hist'], expected.storageRoot, 'hist');
        assert.equal(values['vdir'], expected.versionDir, 'vdir');
        assert.ok(output(result, 'locate').stdout.includes(insiders), `locate doesn't print the folder:\n${output(result, 'locate').stdout}`);
      });

      it("HK-55: locate takes a remote server's storage folder under ~/.vscode-server/data when it is the only one", () => {
        const box = makeBox();
        const server = serverFolder(box);
        const file = path.join(box.dir, 'elsewhere dir', 'notes.md');
        const result = run(box, [...setAndLocate({ root: box.root, file, mode: 'project', folder: '' }), show('sf', 'hist', 'vdir')], { shell });
        const values = vars(result);
        const expected = codeLocation(box, file, { mode: 'project', folder: server });
        assert.equal(values['sf'], server, 'sf');
        assert.equal(values['hist'], expected.storageRoot, 'hist');
        assert.equal(values['vdir'], expected.versionDir, 'vdir');
      });

      for (const [what, mode, fileOf] of CASES) {
        it(`HK-55: a read through the view finds the versions the code keeps in the Code - Insiders storage folder, for ${what}`, async function () {
          requireAnyZipTool(this);
          const box = makeBox();
          const insiders = hostFolder(box, 'Code - Insiders');
          const file = fileOf(box);
          writeFile(file, 'now\n');
          const options: CoreOptions = { mode, folder: insiders, archive: true };
          const core = coreFor(box, options);
          await keep(core, file, localTime(2026, 11, 20, 9, 0, 0), 'november\n');
          await keep(core, file, localTime(2026, 12, 1, 9, 0, 0), 'december\n');
          const store = codeLocation(box, file, options).storageRoot;
          const expected = (await core.listVersions(file)).map((version) => layoutPath(store, version));
          assert.equal(expected.length, 2);
          const result = run(box, [...viewParts({ root: box.root, file, mode, folder: '' }), rawPart('versions', 'versions'), viewVars()], { shell });
          assert.deepEqual(linesOf(unview(result, cleanStdout(result, 'versions'))), expected);
        });

        it(`HK-55: checkpoint writes where the code reads it in the Code - Insiders storage folder once folder names it, for ${what}`, async () => {
          const box = makeBox();
          const insiders = hostFolder(box, 'Code - Insiders');
          const file = fileOf(box);
          writeFile(file, 'agent copy\n');
          const result = run(box, [...zipParts({ root: box.root, file, mode, folder: insiders }), guidePart('checkpoint'), show('vname')], { shell });
          const vname = vars(result)['vname'] ?? '';
          assert.notEqual(vname, '', `no checkpoint: ${output(result, 'checkpoint').stdout}`);
          const agent = (await coreFor(box, { mode, folder: insiders }).listVersions(file)).find((version) => version.source === 'agent');
          assert.equal(agent?.versionPath, path.join(codeLocation(box, file, { mode, folder: insiders }).versionDir, vname));
          assert.ok(!fs.existsSync(defaultStorageFolder(box.dir)), "the block wrote into the stable build's storage folder");
        });
      }

      // A storage folder locate found by itself may be a stale build's while the running VS Code uses a custom user data
      // folder. Reading it is safe; writing needs folder set to it, the path the user confirmed.
      it('HK-55: locate says a storage folder it found is not confirmed, keeps it in sf_found, and leaves it for reading', () => {
        const box = makeBox();
        const stable = hostFolder(box, 'Code');
        const file = path.join(box.root, 'src', 'a.ts');
        const result = run(box, [...setAndLocate({ root: box.root, file, mode: 'folder', folder: '' }), show('sf_found', 'store')], { shell });
        const printed = printedText(result, 'locate');
        assert.match(printed, /not confirmed/, `locate does not say the folder is not confirmed:\n${printed}`);
        assert.equal(vars(result)['sf_found'], stable, 'sf_found');
        assert.equal(vars(result)['store'], codeLocation(box, file, { mode: 'folder', folder: stable }).storageRoot, 'store');
      });

      for (const [what, mode, fileOf] of CASES) {
        it(`HK-55: checkpoint writes nothing into a storage folder locate found but nobody confirmed, and names the file, for ${what}`, () => {
          const box = makeBox();
          hostFolder(box, 'Code');
          const file = fileOf(box);
          writeFile(file, 'agent copy\n');
          const before = treeOf(box.dir);
          const result = run(box, [...zipParts({ root: box.root, file, mode, folder: '' }), guidePart('checkpoint'), show('vname')], { shell });
          assert.deepEqual(treeOf(box.dir), before, `the block wrote: ${output(result, 'checkpoint').stdout}`);
          assert.equal(vars(result)['vname'], '', 'vname names a checkpoint');
          const printed = printedText(result, 'checkpoint');
          assert.match(printed, /not confirmed/, printed);
          assert.ok(printed.includes(file), `the refusal does not name ${file}:\n${printed}`);
        });
      }

      it('HK-55: deleted-restore restores nothing from a storage folder locate found but nobody confirmed, and names the file', async () => {
        const box = makeBox();
        const stable = hostFolder(box, 'Code');
        const file = path.join(box.root, 'src', 'gone.ts');
        await keep(coreFor(box, { mode: 'folder', folder: stable }), file, past(0), 'gone\n');
        const before = treeOf(box.dir);
        const result = run(box, [...zipParts({ root: box.root, file, mode: 'folder', folder: '' }), guidePart('deleted-restore')], { shell });
        assert.ok(!fs.existsSync(file), 'the file was restored from a storage folder nobody confirmed');
        assert.deepEqual(treeOf(box.dir), before, 'the block wrote something');
        const printed = printedText(result, 'deleted-restore');
        assert.match(printed, /not confirmed/, printed);
        assert.ok(printed.includes(file), `the refusal does not name ${file}:\n${printed}`);
      });

      it('HK-55: cleanup deletes nothing in a storage folder locate found but nobody confirmed, and names the version', () => {
        const box = makeBox();
        const stable = hostFolder(box, 'Code');
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const located = { root: box.root, file, mode: 'folder' as const, folder: '' };
        const result = run(
          box,
          [...zipParts({ ...located, folder: stable }), guidePart('checkpoint'), show('vname'), ...setAndLocate(located), guidePart('cleanup')],
          { shell },
        );
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint in Code's folder named by folder: ${output(result, 'checkpoint').stdout}`);
        const written = path.join(codeLocation(box, file, { mode: 'folder', folder: stable }).versionDir, vname);
        assert.ok(fs.existsSync(written), 'the checkpoint was deleted');
        assert.ok(fs.existsSync(written + META_SUFFIX), 'its sidecar was deleted');
        const printed = printedText(result, 'cleanup');
        assert.match(printed, /not confirmed/, printed);
        assert.ok(printed.includes(vname), `the refusal does not name ${vname}:\n${printed}`);
      });

      it('HK-55: checkpoint refuses in a found storage folder, then writes there once folder is set to it and locate runs again', async () => {
        const box = makeBox();
        const stable = hostFolder(box, 'Code');
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const result = run(
          box,
          [
            ...zipParts({ root: box.root, file, mode: 'folder', folder: '' }),
            guidePart('checkpoint'),
            showAs('refused', 'vname', 'sf_found'),
            assign({ folder: stable }),
            guidePart('locate'),
            showAs('confirmed', 'sf_found'),
            guidePart('checkpoint'),
            show('vname'),
          ],
          { shell },
        );
        assert.equal(vars(result, 'refused')['vname'], '', 'the first checkpoint wrote into the found folder');
        assert.equal(vars(result, 'refused')['sf_found'], stable, 'locate did not keep the found folder');
        assert.equal(vars(result, 'confirmed')['sf_found'], '', 'locate with folder set kept sf_found');
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', 'the checkpoint after folder was set wrote nothing');
        const agent = (await coreFor(box, { mode: 'folder', folder: stable }).listVersions(file)).find((version) => version.source === 'agent');
        assert.equal(agent?.versionPath, path.join(codeLocation(box, file, { mode: 'folder', folder: stable }).versionDir, vname));
      });

      /** Under HOME: no storage folder of any VS Code build, or two of them. */
      const UNKNOWN: readonly (readonly [string, (box: Box) => void])[] = [
        ['no storage folder', () => undefined],
        [
          'two storage folders, Code and Code - Insiders',
          (box) => {
            hostFolder(box, 'Code');
            hostFolder(box, 'Code - Insiders');
          },
        ],
      ];

      for (const [what, layout] of UNKNOWN) {
        it(`HK-55: locate says the storage folder is unknown and leaves hist, vdir and store empty, with ${what}`, () => {
          const box = makeBox();
          layout(box);
          const file = path.join(box.root, 'src', 'a.ts');
          const result = run(
            box,
            [...setAndLocate({ root: box.root, file, mode: 'folder', folder: '' }), show('hist', 'vdir', 'store', 'store_vdir')],
            { shell },
          );
          assert.match(printedText(result, 'locate'), /\bunknown\b/i, 'locate does not say the storage folder is unknown');
          assert.match(printedText(result, 'locate'), /\bfolder\b/, 'locate does not ask for folder');
          assert.deepEqual(vars(result), { hist: '', vdir: '', store: '', store_vdir: '' });
        });

        for (const [where, mode, fileOf] of CASES) {
          it(`HK-55: checkpoint writes nothing anywhere, with ${what}, for ${where}`, () => {
            const box = makeBox();
            layout(box);
            const file = fileOf(box);
            writeFile(file, 'agent copy\n');
            const before = treeOf(box.dir);
            const result = run(box, [...zipParts({ root: box.root, file, mode, folder: '' }), guidePart('checkpoint'), show('vname')], { shell });
            assert.deepEqual(treeOf(box.dir), before, `the block wrote: ${output(result, 'checkpoint').stdout}`);
            assert.ok(!fs.existsSync('/_external'), 'an _external folder appeared at /');
            assert.equal(vars(result)['vname'], '', 'vname names a checkpoint');
          });
        }
      }

      it('HK-55: view says the storage folder is unknown, leaves no view folder, and keeps view, hist and vdir as they were, with two storage folders', function () {
        requireAnyZipTool(this);
        const box = makeBox();
        hostFolder(box, 'Code');
        hostFolder(box, 'Code - Insiders');
        const file = path.join(box.root, 'src', 'a.ts');
        const result = run(box, [...viewParts({ root: box.root, file, mode: 'folder', folder: '' }), show('view', 'hist', 'vdir')], { shell });
        assert.match(printedText(result, 'view'), /\bunknown\b/i, `view does not say the storage folder is unknown:\n${printedText(result, 'view')}`);
        assert.deepEqual(
          fs.readdirSync(box.tmp).filter((name) => name.startsWith('hk-view.')),
          [],
          'a view folder was left in TMPDIR',
        );
        assert.deepEqual(vars(result), { view: '', hist: '', vdir: '' });
      });

      it('HK-55: deleted-restore restores nothing when there are two storage folders, though one holds the history', async () => {
        const box = makeBox();
        const stable = hostFolder(box, 'Code');
        hostFolder(box, 'Code - Insiders');
        const file = path.join(box.root, 'src', 'gone.ts');
        await keep(coreFor(box, { mode: 'folder', folder: stable }), file, past(0), 'gone\n');
        const before = treeOf(box.dir);
        run(box, [...zipParts({ root: box.root, file, mode: 'folder', folder: '' }), guidePart('deleted-restore')], { shell });
        assert.ok(!fs.existsSync(file), 'the file was restored from a storage folder the block guessed');
        assert.deepEqual(treeOf(box.dir), before, 'the block wrote something');
      });

      it("HK-55: cleanup deletes nothing once a second storage folder makes the active one unknown, though the session's pair is there", () => {
        const box = makeBox();
        const stable = hostFolder(box, 'Code');
        const insiders = defaultStorageFolder(box.dir, 'Code - Insiders');
        const file = path.join(box.root, 'src', 'a.ts');
        writeFile(file, 'agent copy\n');
        const located = { root: box.root, file, mode: 'folder' as const, folder: '' };
        const result = run(
          box,
          [
            ...zipParts({ ...located, folder: stable }),
            guidePart('checkpoint'),
            show('vname'),
            rawPart('second build', `mkdir -p ${shQuote(insiders)}`),
            ...setAndLocate(located),
            guidePart('cleanup'),
          ],
          { shell },
        );
        const vname = vars(result)['vname'] ?? '';
        assert.notEqual(vname, '', `no checkpoint in Code's folder named by folder: ${output(result, 'checkpoint').stdout}`);
        const written = path.join(codeLocation(box, file, { mode: 'folder', folder: stable }).versionDir, vname);
        assert.ok(fs.existsSync(written), 'the checkpoint was deleted');
        assert.ok(fs.existsSync(written + META_SUFFIX), 'its sidecar was deleted');
      });
    });
  });
}
