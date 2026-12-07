import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import js from '@eslint/js';
import globals from 'globals';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARED_CORE_MODULES = ['src/core/constants.js', 'src/core/dates.js', 'src/core/markdown.js', 'src/core/domain.js'];
const SHARED_CORE_SET = new Set(SHARED_CORE_MODULES);
const SHARED_CORE = [...SHARED_CORE_MODULES, 'src/data/**/*.js'];
const SHARED_CORE_MESSAGE = 'SHARED_CORE runs in both Node and the browser; keep it pure and DOM-free.';

function isAllowedSharedCoreImport(importerFilename, specifier) {
  if (typeof specifier !== 'string' || !/^\.?\.\//.test(specifier)) return false;
  let resolved;
  try {
    const url = new URL(specifier, pathToFileURL(importerFilename));
    if (url.protocol !== 'file:') return false;
    resolved = fileURLToPath(url);
  } catch {
    return false;
  }
  const rel = path.relative(ROOT_DIR, resolved).replaceAll('\\', '/');
  if (rel.startsWith('../') || rel === '..' || rel.includes('/node_modules/')) return false;
  return SHARED_CORE_SET.has(rel) || (rel.startsWith('src/data/') && rel.endsWith('.js'));
}

const sharedCoreBoundaryPlugin = {
  rules: {
    'shared-core-imports': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        function checkSource(sourceNode) {
          if (!sourceNode) return;
          if (sourceNode.type !== 'Literal' || !isAllowedSharedCoreImport(context.filename, sourceNode.value)) {
            context.report({ node: sourceNode, message: SHARED_CORE_MESSAGE });
          }
        }
        return {
          ImportDeclaration(node) {
            checkSource(node.source);
          },
          ExportNamedDeclaration(node) {
            checkSource(node.source);
          },
          ExportAllDeclaration(node) {
            checkSource(node.source);
          },
          ImportExpression(node) {
            checkSource(node.source);
          },
        };
      },
    },
  },
};

export default [
  { ignores: ['dist/'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    ignores: SHARED_CORE,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.browser } },
  },
  {
    files: SHARED_CORE,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals['shared-node-browser'] } },
    plugins: { local: sharedCoreBoundaryPlugin },
    rules: {
      'local/shared-core-imports': 'error',
    },
  },
  {
    files: ['vite.config.js', 'eslint.config.js', 'server/**/*.js', 'cli/**/*.js', 'extensions/**/*.js'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['server/**/*.js', 'cli/**/*.js'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!node:|\\.?\\./)|(^|/)node_modules(/|$)',
              message: 'server/ and cli/ have zero external runtime dependencies; use node: built-ins or relative imports.',
            },
          ],
        },
      ],
    },
  },
];
