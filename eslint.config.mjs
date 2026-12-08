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
  { ignores: ['**/dist/**', '**/node_modules/**', 'coverage/**'] },
  prettier,
];
