import tseslint from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import prettier from 'eslint-config-prettier';

export default [
  {
    files: ['**/*.ts', '**/*.mjs'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { process: 'readonly', console: 'readonly' },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' },
      ],
      // A `default` swallows the variants nobody listed (Exhaustive State Coverage, rule 3).
      'no-restricted-syntax': [
        'error',
        { selector: 'SwitchCase[test=null]', message: 'Branch exhaustively; no `default`.' },
      ],
    },
  },
  {
    // The library calls the application's reporter only through `report` in reporting.ts,
    // which keeps a reporter that throws or rejects from stopping whatever was reporting.
    files: ['packages/*/src/**/*.ts'],
    ignores: ['packages/event-exchange/src/reporting.ts', '**/*.test.ts', '**/__tests__/**'],
    rules: {
      // Repeats the rule above: a later `no-restricted-syntax` replaces it, not adds to it.
      'no-restricted-syntax': [
        'error',
        { selector: 'SwitchCase[test=null]', message: 'Branch exhaustively; no `default`.' },
        {
          // Reading `report` at all, so a call through a cast is caught too.
          selector: "MemberExpression[property.name='report']",
          message:
            "Call the reporter through `report(reporter, failure)` from 'reporting.js': a reporter that fails must not stop what reports.",
        },
        {
          selector: "MemberExpression[computed=true][property.value='report']",
          message: "Call the reporter through `report(reporter, failure)` from 'reporting.js'.",
        },
        {
          selector: "ObjectPattern > Property[key.name='report']",
          message: "Call the reporter through `report(reporter, failure)` from 'reporting.js'.",
        },
      ],
    },
  },
  { ignores: ['**/dist/**', '**/node_modules/**', 'coverage/**'] },
  prettier,
];
