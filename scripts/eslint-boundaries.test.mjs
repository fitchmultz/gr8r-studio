import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';

await test('ESLint enforces shared-code portability and nested Node runtime boundaries', async () => {
  const eslint = new ESLint({ cwd: resolve(import.meta.dirname, '..') });
  /** @type {Array<[filePath: string, ...lines: [code: string, error?: string][]]>} */
  const fixtures = [
    [
      'src/core/domain/base.js',
      ["import '../../data/seed.js';"],
      ["import '../utils.js';", 'import-x/no-restricted-paths'],
      ["import 'node:fs';", 'no-restricted-imports'],
      ["import 'lucide';", 'no-restricted-imports'],
      ["export const allowed = () => import('../dates.js');"],
      ['export const template = () => import(`../utils.js`);', 'no-restricted-syntax'],
      ["export const external = () => import('node:fs');", 'no-restricted-syntax'],
    ],
    [
      'src/data/fixtures/example.js',
      ["import '../seed.js';"],
      ["import '../../core/dates.js';"],
      ["import '../../core/utils.js';", 'import-x/no-restricted-paths'],
    ],
    [
      'src/data/seed.js',
      ["import '../core/constants.js';"],
      ["import '../core/store.js';", 'import-x/no-restricted-paths'],
      ["import './%2e%2e/core/utils.js';", 'import-x/no-unresolved'],
    ],
    ['src/core/inbox-pages.js', ["import 'node:fs';", 'no-restricted-imports']],
    ['src/pages/overview.js', ['export const allowed = window.location.pathname;']],
    [
      'server/nested/helper.js',
      ["import 'node:fs';"],
      ["import '../../src/core/domain/base.js';"],
      ["import 'lucide';", 'no-restricted-imports'],
      ["import '../../node_modules/lucide/dist/esm/lucide.js';", 'no-restricted-imports'],
      ['export const dom = window;', 'no-undef'],
    ],
    ['cli/nested/helper.js', ["import 'lucide';", 'no-restricted-imports'], ['export const dom = window;', 'no-undef']],
    ['extensions/nested/helper.js', ['export const dom = window;', 'no-undef']],
  ];

  for (const [filePath, ...lines] of fixtures) {
    const [result] = await eslint.lintText(lines.map(([code]) => code).join('\n'), { filePath });
    assert.ok(result, `${filePath} was ignored`);
    for (const [index, [code, rule]] of lines.entries()) {
      /** @type {import('eslint').Linter.LintMessage[]} */
      const errors = result.messages.filter(message => message.line === index + 1 && message.severity === 2);
      if (rule === undefined) {
        assert.deepEqual(errors, [], filePath);
      } else {
        assert.ok(
          errors.some(message => message.ruleId === rule),
          `${filePath}: ${code} should violate ${rule}`,
        );
      }
    }
  }
});
