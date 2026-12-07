// Upgrading from 0.1.2, with alpha opened as one folder: the plain history 0.1.2 and another extension's classic format
// left in alpha/.history moves into month archives in the background, with no prompt and one Output line per root.
// The fixture's classic versions are migrated by the activation of this window itself: no test of this config needs
// them as plain files. Versions with sidecars in the 0.1.2 layout are written by a test while `storage.archive` is off
// and migrated when it goes back to `monthly`, which runs the same migration. Every version is listed once, with its
// kind, note, source and bytes, and nothing stays behind as a plain file.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { extensions, workspace } from 'vscode';
import { EXTENSION_ID } from '../../../src/constants';
import type { HistoryKeeperApi } from '../../../src/contracts';
import { archiveFileName } from '../../../src/core/archive/names';
import { PROJECT_HISTORY_FOLDER, type VersionKind, type VersionSource } from '../../../src/model';
import { closeAllEditors, Cleanup, waitFor } from '../hooks/helpers';
import { localTimestamp, setUserSetting, windowEnv, type WindowEnv } from '../e2e/steps';
import { archivedAt, entryNamesIn, logMark, monthOf, storeLogLinesSince } from '../storage/archiveHelpers';
import { allGone, archivedPathOf, dateFiles, sidecarOf, writePlainVersion, type SidecarFields } from '../storage/intakeHelpers';

/** The tracked fixture's `alpha/.history`: this file runs from out/test/integration/single. */
const TRACKED_HISTORY = resolve(__dirname, '..', '..', '..', '..', 'test', 'fixtures', 'workspace', 'alpha', PROJECT_HISTORY_FOLDER);

/** The classic version files of the fixture, relative to `.history`, with the source file each belongs to. */
const FIXTURE_VERSIONS: readonly { readonly version: string; readonly source: string }[] = [
  { version: '.env_20261120090000.local', source: '.env.local' },
  { version: '.gitignore_20261120090000', source: '.gitignore' },
  { version: 'LICENSE_20261120090000', source: 'LICENSE' },
  { version: 'notes.v2_20261120090000.md', source: 'notes.v2.md' },
  { version: 'src/jest.config_20261120090000.js', source: 'src/jest.config.js' },
  { version: 'src/main_20261120090000.ts', source: 'src/main.ts' },
  { version: 'src/main_20261121100000.ts', source: 'src/main.ts' },
  { version: 'src/old_20261120090000.ts', source: 'src/old.ts' },
];

/** Files of the fixture's `.history` that are no versions: they stay as they are. */
const FIXTURE_OTHER_FILES = ['README.md', 'src/README.txt'];

/** One plain version a test writes as 0.1.2 left it. */
interface OldVersion {
  readonly time: number;
  readonly text: string;
  readonly sidecar?: SidecarFields;
}

describe('upgrade from plain history with one folder', function () {
  this.timeout(60000);
  const cleanup = new Cleanup();
  let env: WindowEnv;
  let api: HistoryKeeperApi;
  let root: string;
  const history = (...parts: string[]): string => join(root, PROJECT_HISTORY_FOLDER, ...parts);

  beforeEach(async () => {
    env = await windowEnv();
    const extension = extensions.getExtension<HistoryKeeperApi>(EXTENSION_ID);
    assert.ok(extension);
    api = await extension.activate();
    const [folder] = workspace.workspaceFolders ?? [];
    assert.ok(folder, 'the single window should have one folder');
    root = folder.uri.fsPath;
    await closeAllEditors();
    // Only the tests' own writes: no saves, no disk versions of the files written with Node.
    await setUserSetting(cleanup, 'captureExternalChanges', 'off');
    await setUserSetting(cleanup, 'enabled', 'never');
  });

  afterEach(async () => {
    await cleanup.run();
  });

  it("moves the fixture's classic versions in alpha/.history into the month's archive at activation, each listed once with its bytes", async () => {
    const plainPaths = FIXTURE_VERSIONS.map(({ version }) => history(...version.split('/')));
    await waitFor(() => allGone(plainPaths), 'the migration at activation to move every classic version', 20000);

    for (const { version, source } of FIXTURE_VERSIONS) {
      const timestamp = /_(\d{14})/.exec(basename(version))?.[1] ?? '';
      const listed = (await env.store.listVersions(join(root, ...source.split('/')))).filter((item) => item.timestamp === timestamp);
      assert.equal(listed.length, 1, `${version}: listed ${listed.length} times`);
      const [only] = listed;
      assert.ok(only);
      assert.equal(only.versionPath, archivedPathOf(history(), history(...version.split('/'))), `${version} is not in the archive of its month`);
      assert.ok(archivedAt(only.versionPath), `${only.versionPath} runs through no archive file`);
      assert.ok(
        Buffer.from(await env.store.readVersion(only)).equals(readFileSync(join(TRACKED_HISTORY, ...version.split('/')))),
        `the bytes of ${version} changed`,
      );
    }
  });

  it("leaves the files of the fixture's alpha/.history that are no versions as they are", async () => {
    const plainPaths = FIXTURE_VERSIONS.map(({ version }) => history(...version.split('/')));
    await waitFor(() => allGone(plainPaths), 'the migration at activation to move every classic version', 20000);

    for (const file of FIXTURE_OTHER_FILES) {
      const path = history(...file.split('/'));
      assert.ok(existsSync(path), `${file} is gone`);
      assert.ok(readFileSync(path).equals(readFileSync(join(TRACKED_HISTORY, ...file.split('/')))), `${file} changed`);
    }
  });

  describe('versions with sidecars in the 0.1.2 layout, migrated when storage.archive goes back to monthly', () => {
    /** A source file in alpha/src that keeps its history only for this test. */
    let source: string;
    /** Every plain file the test wrote. */
    let written: string[];

    /** This month at noon on the given day, or a day of last month when `lastMonth`. */
    function dayAt(day: number, lastMonth = false): number {
      const now = new Date();
      return new Date(now.getFullYear(), now.getMonth() - (lastMonth ? 1 : 0), day, 12, 0, 0).getTime();
    }

    /**
     * Five versions as 0.1.2 left them, each a minute apart on the 1st of this month, plus one in the middle of last
     * month: a save with no sidecar, a checkpoint of the user with a note, an agent's checkpoint, a disk version, a
     * safety copy from before a restore.
     */
    function oldVersions(): OldVersion[] {
      const first = dayAt(1);
      return [
        { time: dayAt(15, true), text: 'last month\n' },
        { time: first, text: 'a save ✓\n' },
        { time: first + 60_000, text: 'before the refactor\n', sidecar: { kind: 'checkpoint', note: 'Before the refactor' } },
        { time: first + 120_000, text: 'agent checkpoint\n', sidecar: { kind: 'checkpoint', note: 'Before splitting parse()', source: 'agent' } },
        { time: first + 180_000, text: 'changed on disk\n', sidecar: { kind: 'disk' } },
        { time: first + 240_000, text: 'before restore\n', sidecar: { kind: 'beforeRestore' } },
      ];
    }

    /** The plain path of a version of `source` at `time`. */
    const plainPathAt = (time: number): string => history('src', `${basename(source, '.ts')}_${localTimestamp(time)}.ts`);

    beforeEach(async () => {
      source = join(root, 'src', `hk-upgrade-${Math.random().toString(16).slice(2, 10)}.ts`);
      cleanup.writeFile(env.store, source, 'the file today\n');
      written = [];
      // Plain files stay plain while archives are off; a migration runs when the setting goes back to monthly.
      await setUserSetting(cleanup, 'storage.archive', 'off');
      for (const version of oldVersions()) {
        written.push(...writePlainVersion(plainPathAt(version.time), version.text, version.sidecar));
      }
      // Made long ago, so the agent's checkpoint is quiet too.
      dateFiles(written, -60);
      // What the migration left plain, when a test fails; the history of `source` takes what it moved.
      cleanup.defer(() => {
        for (const path of written) {
          rmSync(path, { force: true });
        }
      });
      const listed = await env.store.listVersions(source);
      assert.equal(listed.length, oldVersions().length, `setup: the plain versions are not listed: ${JSON.stringify(listed.map((item) => item.versionPath))}`);
    });

    /** Turns `storage.archive` back to monthly and waits until no plain file the test wrote is left. */
    async function backToMonthly(): Promise<void> {
      await setUserSetting(cleanup, 'storage.archive', 'monthly');
      await waitFor(() => allGone(written), `the migration to move ${written.length} plain files into archives`, 20000);
    }

    it('lists every version once, with its kind, note, source and bytes, from the archive of its month', async () => {
      await backToMonthly();

      const listed = await env.store.listVersions(source);
      const facts: { versionPath: string; kind: VersionKind; note: string | undefined; source: VersionSource | undefined; text: string }[] = [];
      for (const version of listed) {
        facts.push({ versionPath: version.versionPath, kind: version.kind, note: version.note, source: version.source, text: new TextDecoder().decode(await env.store.readVersion(version)) });
      }
      const expected = oldVersions()
        .sort((a, b) => b.time - a.time)
        .map((version) => ({
          versionPath: archivedPathOf(history(), plainPathAt(version.time)),
          kind: version.sidecar?.kind ?? 'save',
          note: version.sidecar?.note,
          source: version.sidecar?.source,
          text: version.text,
        }));
      assert.deepEqual(facts, expected);
    });

    it("keeps each sidecar as an entry next to its version in the month's archive", async () => {
      await backToMonthly();

      for (const version of oldVersions().filter((candidate) => candidate.sidecar !== undefined)) {
        const archived = archivedAt(archivedPathOf(history(), plainPathAt(version.time)));
        assert.ok(archived, `no archive for ${plainPathAt(version.time)}`);
        assert.ok(
          (await entryNamesIn(archived.archivePath)).includes(`${archived.entryName}.meta.json`),
          `no sidecar entry for ${archived.entryName} in ${archived.archivePath}`,
        );
      }
    });

    it("puts a version of last month into last month's archive", async () => {
      await backToMonthly();

      const [lastMonth] = oldVersions();
      assert.ok(lastMonth);
      const archived = archivedAt(archivedPathOf(history(), plainPathAt(lastMonth.time)));
      assert.ok(archived, `no archive holds ${plainPathAt(lastMonth.time)}`);
      assert.equal(basename(archived.archivePath), archiveFileName(monthOf(localTimestamp(lastMonth.time))));
    });

    it('says in the Output channel how many plain versions it moved in alpha/.history', async () => {
      const mark = logMark(api);

      await backToMonthly();

      const line = `Moved ${oldVersions().length} plain versions in ${history()} into archives.`;
      await waitFor(() => storeLogLinesSince(api, mark).includes(line), `the log line "${line}"`, 5000);
    });

    it('leaves no plain sidecar behind', async () => {
      await backToMonthly();

      const sidecars = oldVersions()
        .filter((version) => version.sidecar !== undefined)
        .map((version) => sidecarOf(plainPathAt(version.time)));
      assert.deepEqual(sidecars.filter((path) => existsSync(path)), []);
    });
  });
});
