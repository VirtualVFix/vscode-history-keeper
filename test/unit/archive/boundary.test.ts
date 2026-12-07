// The archive core (`src/core/archive/**`) runs on its port only: it imports no `vscode` and no `node:fs`, and of
// Node's own modules only `node:zlib` and `node:async_hooks`. A plain text scan of the sources pins that.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { builtinModules } from 'node:module';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../../..');
const CORE = path.join(ROOT, 'src', 'core', 'archive');
const FORBIDDEN = new Set(['vscode', 'fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const ALLOWED_BUILTINS = new Set(['zlib', 'node:zlib', 'async_hooks', 'node:async_hooks']);

/** Every `.ts` file under `folder`, relative to it. */
function sourcesUnder(folder: string): string[] {
  return fs
    .readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .sort();
}

/** The module names a source imports, re-exports or requires, in any form, across line breaks too. */
function importedModules(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1] !== undefined) {
        found.push(match[1]);
      }
    }
  }
  return found;
}

function isBuiltin(name: string): boolean {
  return name.startsWith('node:') || builtinModules.includes(name.split('/')[0] ?? name);
}

describe('Archive core boundary', () => {
  it('finds every import form the scan must catch', () => {
    const source = [
      "import * as fs from 'node:fs';",
      'import type { Stats } from "fs";',
      "import {\n  open,\n  stat,\n} from 'node:fs/promises';",
      "export { window } from 'vscode';",
      "const zlib = require('zlib');",
      "const later = import('fs/promises');",
      "import 'node:async_hooks';",
    ].join('\n');
    assert.deepEqual(importedModules(source).sort(), ['fs', 'fs/promises', 'node:async_hooks', 'node:fs', 'node:fs/promises', 'vscode', 'zlib']);
  });

  it('has the lock and the entry point among its sources', () => {
    const sources = sourcesUnder(CORE);
    for (const name of ['ports.ts', 'lock.ts', 'archives.ts']) {
      assert.ok(sources.includes(name), `${name} is in src/core/archive`);
    }
  });

  it('imports neither vscode nor node:fs in any source', () => {
    const offenders: string[] = [];
    for (const name of sourcesUnder(CORE)) {
      for (const module of importedModules(fs.readFileSync(path.join(CORE, name), 'utf8'))) {
        if (FORBIDDEN.has(module)) {
          offenders.push(`${name}: ${module}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('imports no Node module besides node:zlib and node:async_hooks', () => {
    const offenders: string[] = [];
    for (const name of sourcesUnder(CORE)) {
      for (const module of importedModules(fs.readFileSync(path.join(CORE, name), 'utf8'))) {
        if (isBuiltin(module) && !ALLOWED_BUILTINS.has(module)) {
          offenders.push(`${name}: ${module}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });
});
