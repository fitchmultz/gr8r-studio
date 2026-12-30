import js from '@eslint/js';
import { createNodeResolver, importX } from 'eslint-plugin-import-x';
import globals from 'globals';

const SHARED_CORE = [
  'src/core/constants.js',
  'src/core/dates.js',
  'src/core/inbox-pages.js',
  'src/core/markdown/**/*.js',
  'src/core/domain/**/*.js',
  'src/data/**/*.js',
];
const SHARED_CORE_MESSAGE = 'SHARED_CORE runs in both Node and the browser; keep it pure and DOM-free.';

/** @type {import('eslint').Linter.Config[]} */
const config = [
  { ignores: ['dist/'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    ignores: SHARED_CORE,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  },
  {
    files: ['src/**/*.js', 'roam/**/*.js'],
    ignores: SHARED_CORE,
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: SHARED_CORE,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals['shared-node-browser'] } },
    plugins: { 'import-x': importX },
    settings: {
      'import-x/resolver-next': [createNodeResolver()],
    },
    rules: {
      'import-x/no-unresolved': 'error',
      'import-x/no-restricted-paths': [
        'error',
        {
          basePath: import.meta.dirname,
          zones: [
            {
              target: SHARED_CORE,
              from: './',
              except: ['src/core/constants.js', 'src/core/dates.js', 'src/core/inbox-pages.js', 'src/core/markdown', 'src/core/domain', 'src/data'],
              message: SHARED_CORE_MESSAGE,
            },
          ],
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!\\.?\\./)|(^|/)node_modules(/|$)',
              message: SHARED_CORE_MESSAGE,
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.type!="Literal"]',
          message: SHARED_CORE_MESSAGE,
        },
        {
          selector: 'ImportExpression[source.type="Literal"]:not([source.value=/^\\.?\\.\\//])',
          message: SHARED_CORE_MESSAGE,
        },
      ],
    },
  },
  {
    files: ['vite.config.js', 'eslint.config.js', 'server/**/*.js', 'cli/**/*.js', 'extensions/**/*.js', 'scripts/**/*.mjs', 'tools/**/*.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['extensions/durable/**/*.js'],
    languageOptions: { globals: { ...globals['shared-node-browser'] } },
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

export default config;
