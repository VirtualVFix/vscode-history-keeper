// Time budget of the History view: a project with 5,000 versions across 500 files builds and renders within 500 ms.
import * as assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildTree, type ProjectFiles, type TreeInput } from '../../../src/core/tree/model';
import { rowFor, type RowEnv } from '../../../src/core/tree/rows';
import type { FileHistory, TreeFilter } from '../../../src/model';
import { P, fileHistory, local, walk } from './helpers';

const BUDGET_MS = 500;
const FILES = 500;
const VERSIONS_PER_FILE = 10;
const HOUR = 3_600_000;
/** Thursday 17 December 2026, 15:00. */
const NOW = local(2026, 12, 17, 15);

/** 500 files, half TypeScript under `src`, half JavaScript under `lib`, ten versions each spread over about two months. */
function bigProject(): ProjectFiles {
  const files: FileHistory[] = [];
  for (let i = 0; i < FILES; i++) {
    const relativePath = i % 2 === 0 ? `src/area${i % 20}/file${i}.ts` : `lib/part${i % 7}/file${i}.js`;
    const newest = NOW - i * 2 * HOUR;
    const times = Array.from({ length: VERSIONS_PER_FILE }, (_, k) => newest - k * 3 * HOUR);
    files.push(fileHistory(P, relativePath, times));
  }
  return { project: P, files };
}

/** Builds the tree for `filter`, walks every row and renders it. Returns the time it took and the version rows seen. */
function buildAndRender(project: ProjectFiles, filter: TreeFilter): { readonly ms: number; readonly versionRows: number } {
  const input: TreeInput = { filter, now: NOW, pageSize: VERSIONS_PER_FILE, pages: new Map(), projects: [project] };
  const env: RowEnv = { filter, now: NOW, locale: 'en-GB' };
  const start = performance.now();
  const model = buildTree(input);
  let versionRows = 0;
  for (const { node } of walk(model)) {
    rowFor(node, env);
    if (node.kind === 'version') {
      versionRows++;
    }
  }
  return { ms: performance.now() - start, versionRows };
}

describe('History view time budget', () => {
  const project = bigProject();

  it(`builds and renders All for 5,000 versions in 500 files within ${BUDGET_MS} ms`, () => {
    const { ms, versionRows } = buildAndRender(project, { kind: 'all' });
    assert.equal(versionRows, FILES * VERSIONS_PER_FILE);
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)} ms`);
  });

  it(`builds and renders Specific File with a glob over 5,000 versions within ${BUDGET_MS} ms`, () => {
    const { ms, versionRows } = buildAndRender(project, { kind: 'specificFile', pattern: 'src/**/*.ts' });
    assert.equal(versionRows, (FILES / 2) * VERSIONS_PER_FILE);
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)} ms`);
  });
});
