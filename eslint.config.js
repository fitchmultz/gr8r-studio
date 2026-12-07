import js from '@eslint/js';
import globals from 'globals';

const SHARED_CORE = ['src/core/constants.js', 'src/core/dates.js', 'src/core/markdown.js', 'src/core/domain.js', 'src/data/seed.js'];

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
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../ui/*',
                '../shell/*',
                '../components/*',
                '../pages/*',
                '../views/*',
                '../overlays/*',
                '../features/*',
                '../actions/*',
                './store.js',
                './sync.js',
                './idb.js',
                './icons.js',
                './theme.js',
              ],
              message: 'SHARED_CORE runs in both Node and the browser; keep it pure and DOM-free.',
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
    files: ['server/*.js', 'cli/*.js'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!node:|\\.|/)',
              message: 'server/ and cli/ have zero external runtime dependencies; use node: built-ins or relative imports.',
            },
          ],
        },
      ],
    },
  },
];
