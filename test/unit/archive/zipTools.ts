// Runs the zip tools the interop tests check against (`unzip`, `zipinfo`, `bsdtar`, `python3`, `zip`, `7z`), and makes temp
// folders for the archive tests. A missing tool skips the test with a logged reason. Not a test file.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** The external tools the tests know. */
export type ZipTool = 'unzip' | 'zipinfo' | 'bsdtar' | 'python3' | 'zip' | '7z';

/** What a tool run gave. */
export interface ToolRun {
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/** Hard limit for one tool run, so a hanging tool can't hold the suite. */
const TOOL_TIMEOUT_MS = 60000;

const found = new Map<ZipTool, boolean>();

/** Whether the tool is on the PATH. Asked once per tool and run. */
export function hasTool(tool: ZipTool): boolean {
  let known = found.get(tool);
  if (known === undefined) {
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'sh', process.platform === 'win32' ? [tool] : ['-c', `command -v ${tool}`], {
      timeout: 10000,
    });
    known = probe.status === 0;
    found.set(tool, known);
  }
  return known;
}

/** Skips the running test with a logged reason when the tool is missing. */
export function requireTool(context: Mocha.Context, tool: ZipTool): void {
  if (!hasTool(tool)) {
    console.log(`      skipped: ${tool} is not installed`);
    context.skip();
  }
}

/** Runs a tool with arguments (no shell), with a hard time limit, and returns its output. Input goes to stdin when given. */
export function runTool(tool: ZipTool, args: readonly string[], options: { cwd?: string; input?: Uint8Array } = {}): ToolRun {
  const run = spawnSync(tool, args, {
    cwd: options.cwd,
    input: options.input,
    timeout: TOOL_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
  });
  return { status: run.status, stdout: run.stdout ?? Buffer.alloc(0), stderr: run.stderr?.toString('utf8') ?? '' };
}

/** A new empty folder under the OS temp folder. Pair it with `removeTempDir` in an `after` or `afterEach` hook. */
export function makeTempDir(prefix = 'hk-archive-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Removes a folder that `makeTempDir` made. Refuses any other path. */
export function removeTempDir(dir: string): void {
  if (!dir.startsWith(os.tmpdir()) || !path.basename(dir).startsWith('hk-')) {
    throw new Error(`Not a test temp folder: ${dir}`);
  }
  rmSync(dir, { recursive: true, force: true });
}
