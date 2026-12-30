import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

await test('eslint enforces SHARED_CORE browser-free boundary and nested server/cli zero-dep boundary', async () => {
  const cases = [
    {
      filePath: 'src/core/domain/base.js',
      code: "import { todayDate } from '../dates.js';\nimport { seed } from '../../data/seed.js';\nexport const ok = [todayDate, seed];\n",
      expectRestricted: false,
    },
    {
      filePath: 'src/core/domain/base.js',
      code: "import { esc } from '../utils.js';\nexport const bad = esc;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/core/domain/base.js',
      code: "import fs from 'node:fs';\nexport const bad = fs;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/core/domain/base.js',
      code: "import { createIcons } from 'lucide';\nexport const bad = createIcons;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/core/domain/base.js',
      code: 'export const load = () => import(`../utils.js`);\n',
      expectRestricted: true,
    },
    {
      filePath: 'src/core/domain/base.js',
      code: "export const load = () => import('node:fs');\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/core/domain/base.js',
      code: "export const load = () => import('../dates.js');\n",
      expectRestricted: false,
    },
    {
      filePath: 'src/data/seed.js',
      code: "import { LABELS } from '../core/constants.js';\nexport const ok = LABELS;\n",
      expectRestricted: false,
    },
    {
      filePath: 'src/data/fixtures/example.js',
      code: "import { seed } from '../seed.js';\nimport { todayDate } from '../../core/dates.js';\nexport const ok = [seed, todayDate];\n",
      expectRestricted: false,
    },
    {
      filePath: 'src/data/fixtures/example.js',
      code: "import { esc } from '../../core/utils.js';\nexport const bad = esc;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/data/seed.js',
      code: "import { esc } from './%2e%2e/core/utils.js';\nexport const bad = esc;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/data/seed.js',
      code: "import { S } from '../core/store.js';\nexport const bad = S;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/data/seed.js',
      code: "import { esc } from '../core/utils.js';\nexport const bad = esc;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/core/inbox-pages.js',
      code: "import fs from 'node:fs';\nexport const bad = fs;\n",
      expectRestricted: true,
    },
    {
      filePath: 'src/pages/overview.js',
      code: 'export const allowed = window.location.pathname;\n',
      expectRestricted: false,
      expectUndef: false,
    },
    {
      filePath: 'server/nested/helper.js',
      code: "import fs from 'node:fs';\nimport { createDefaultState } from '../../src/core/domain/base.js';\nexport const ok = [fs, createDefaultState];\n",
      expectRestricted: false,
    },
    {
      filePath: 'server/nested/helper.js',
      code: "import { createIcons } from 'lucide';\nexport const bad = createIcons;\n",
      expectRestricted: true,
    },
    {
      filePath: 'server/nested/helper.js',
      code: "import { createIcons } from '../../node_modules/lucide/dist/esm/lucide.js';\nexport const bad = createIcons;\n",
      expectRestricted: true,
    },
    {
      filePath: 'cli/nested/helper.js',
      code: "import { createIcons } from 'lucide';\nexport const bad = createIcons;\n",
      expectRestricted: true,
    },
    {
      filePath: 'server/nested/helper.js',
      code: 'export const bad = window;\n',
      expectRestricted: false,
      expectUndef: true,
    },
    {
      filePath: 'cli/nested/helper.js',
      code: 'export const bad = window;\n',
      expectRestricted: false,
      expectUndef: true,
    },
    {
      filePath: 'extensions/nested/helper.js',
      code: 'export const bad = window;\n',
      expectRestricted: false,
      expectUndef: true,
    },
  ];

  const runner = [
    "import { ESLint } from 'eslint';",
    'const eslint = new ESLint({ cwd: process.cwd() });',
    'const cases = JSON.parse(process.env.LINT_CASES);',
    'const boundaryRules = new Set(["no-restricted-imports", "no-restricted-syntax", "import-x/no-restricted-paths", "import-x/no-unresolved"]);',
    'const out = [];',
    'for (const item of cases) {',
    '  const [res] = await eslint.lintText(item.code, { filePath: item.filePath });',
    '  out.push({',
    '    filePath: item.filePath,',
    '    restricted: res.messages.some((m) => boundaryRules.has(m.ruleId)),',
    '    undef: res.messages.some((m) => m.ruleId === "no-undef"),',
    '    messages: res.messages.map((m) => `${m.ruleId}:${m.message}`),',
    '  });',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');

  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', runner], {
    cwd: ROOT,
    env: { ...process.env, LINT_CASES: JSON.stringify(cases) },
  });
  /** @type {unknown} */
  const results = JSON.parse(stdout);
  assert.ok(Array.isArray(results));
  assert.equal(results.length, cases.length);

  for (const [i, item] of cases.entries()) {
    /** @type {unknown} */
    const result = results[i];
    assert.ok(result !== null && typeof result === 'object' && 'restricted' in result && 'undef' in result && 'messages' in result);
    assert.equal(
      result.restricted,
      item.expectRestricted,
      `case ${String(i)} (${item.filePath}): expected restricted=${String(item.expectRestricted)}, got messages=${JSON.stringify(result.messages)}`,
    );
    if (item.expectUndef !== undefined) {
      assert.equal(
        result.undef,
        item.expectUndef,
        `case ${String(i)} (${item.filePath}): expected undef=${String(item.expectUndef)}, got messages=${JSON.stringify(result.messages)}`,
      );
    }
  }
});
