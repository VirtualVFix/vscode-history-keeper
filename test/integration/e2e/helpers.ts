// Setup of the end-to-end tests in the multi window: the tree tests' setup (alpha's `.history` as tracked, `project`
// mode, `daysLimit` 0, no changes on disk captured, no editor open, Current File), then saves turned on the way users
// have them, with a fixed date locale for titles.
import { join } from 'node:path';
import type { Cleanup } from '../hooks/helpers';
import { setSetting, unique, writeSource } from '../storage/helpers';
import { cleanupTree, setUpTree, type TreeEnv } from '../tree/helpers';

/** The date locale the end-to-end tests set, so titles can be checked against it. */
export const E2E_LOCALE = 'en-GB';

/**
 * `setUpTree`, then `historyKeeper.<key>` for each entry of `settings`, then `dateLocale` and `enabled: always`.
 * `enabled` comes last, so the setup's own settings writes keep no history.
 */
export async function setUpE2e(settings: Readonly<Record<string, unknown>> = {}): Promise<TreeEnv> {
  const env = await setUpTree();
  for (const [key, value] of Object.entries(settings)) {
    await setSetting(key, value);
  }
  await setSetting('dateLocale', E2E_LOCALE);
  await setSetting('enabled', 'always');
  return env;
}

/** Waits until section B is idle, runs the test's own clean-up (stubs, files), then `cleanupTree`. */
export async function cleanupE2e(env: TreeEnv | undefined, cleanup: Cleanup): Promise<void> {
  try {
    if (env !== undefined) {
      await env.hooks.idle();
    }
  } finally {
    try {
      await cleanup.run();
    } finally {
      await cleanupTree();
    }
  }
}

/** A new file `<root>/src/hk-e2e-<prefix>-<random><ext>` holding `content`, removed with its history after the test. */
export function freshFile(root: string, prefix: string, ext = '.ts', content = `// ${prefix}\n`): string {
  return writeSource(join(root, 'src', `hk-e2e-${prefix}-${unique()}${ext}`), content);
}
