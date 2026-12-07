import js from '@eslint/js';
import globals from 'globals';

const SHARED_CORE_MODULES = ['src/core/constants.js', 'src/core/dates.js', 'src/core/markdown.js', 'src/core/domain.js'];
const SHARED_DATA_MODULES = ['src/data/**/*.js'];
const SHARED_CORE = [...SHARED_CORE_MODULES, ...SHARED_DATA_MODULES];
const SHARED_CORE_MESSAGE = 'SHARED_CORE runs in both Node and the browser; keep it pure and DOM-free.';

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
  },
  {
    files: SHARED_CORE_MODULES,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!\\./(constants|dates|markdown|domain)\\.js$|\\.\\./data/[A-Za-z0-9_-]+\\.js$)',
              message: SHARED_CORE_MESSAGE,
            },
          ],
        },
      ],
    },
  },
  {
    files: SHARED_DATA_MODULES,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!\\./[A-Za-z0-9_-]+\\.js$|(\\.\\./)+core/(constants|dates|markdown|domain)\\.js$)',
              message: SHARED_CORE_MESSAGE,
            },
          ],
        },
      ],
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
