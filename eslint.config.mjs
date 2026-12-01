// @ts-check
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

/**
 * Reglas de capas (Clean Architecture). La dependencia solo apunta hacia dentro:
 *   main → presentation → application → domain
 *   main → infrastructure → application/domain
 */
const layerRule = (/** @type {string[]} */ forbidden, /** @type {string} */ message) => ({
  'no-restricted-imports': [
    'error',
    { patterns: forbidden.map((layer) => ({ group: [`**/${layer}/**`, `../${layer}/*`], message })) },
  ],
});

export default tseslint.config(
  // ops/load: scripts de k6 (otro runtime, con sus propios globales).
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', '.data/**', 'public/**', 'ops/load/**'] },

  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { project: ['./tsconfig.json'], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
    },
  },

  // --- Fronteras de arquitectura -------------------------------------------------
  {
    files: ['src/domain/**/*.ts'],
    rules: layerRule(
      ['application', 'infrastructure', 'presentation', 'main'],
      'domain no depende de ninguna otra capa.',
    ),
  },
  {
    files: ['src/application/**/*.ts'],
    rules: layerRule(
      ['infrastructure', 'presentation', 'main'],
      'application solo depende de domain y de sus puertos.',
    ),
  },
  {
    files: ['src/presentation/**/*.ts'],
    rules: layerRule(
      ['infrastructure', 'main'],
      'presentation habla con application, no con infraestructura.',
    ),
  },
  {
    files: ['src/infrastructure/**/*.ts'],
    rules: layerRule(
      ['presentation', 'main'],
      'infrastructure implementa puertos; no conoce la entrega HTTP.',
    ),
  },

  // --- Excepciones razonadas -----------------------------------------------------
  {
    files: ['src/main/**/*.ts', 'scripts/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  { files: ['**/*.mjs'], ...tseslint.configs.disableTypeChecked },
  // Ejemplos ejecutables con Node (p. ej. un agente HTTP propio): globales de Node y salida por consola.
  {
    files: ['examples/**/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
    rules: { 'no-console': 'off' },
  },

  prettier,
);
