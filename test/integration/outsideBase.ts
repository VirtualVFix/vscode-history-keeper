// The folder the integration tests put their files outside every workspace folder in: one per test window, made under
// the OS temp folder on first use and removed once the window's suites are done. The fixture copies live in
// `.vscode-test/`, a dot folder that the dot rule (`historyKeeper.excludeDotFiles`) and the default `**/.vscode-test/**`
// exclude both keep out, and an outside file is checked by its full path. So outside files can't live there.
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let base: string | undefined;

/**
 * The window's folder for outside files: `<OS temp>/hk-outside-<random>`, with links resolved so it reads the way VS
 * Code reports it (`/private/var/...` on macOS). No name in it starts with a dot.
 */
export function outsideBase(): string {
  base ??= fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'hk-outside-')));
  return base;
}

// A root-level hook: this module is loaded while mocha reads the test files, so the hook runs once, after every suite of
// the window. Each test removes its own files; this takes the folder and anything a failed clean-up left in it.
after(() => {
  if (base !== undefined) {
    fs.rmSync(base, { recursive: true, force: true });
    base = undefined;
  }
});
