/**
 * Strict lint profile for the embedded package/standalone CI.
 *
 * The monorepo root has its own eslint.config.mjs, but an independent checkout
 * of `typecrate/cinematic` does not. Keeping this config under tools/ (allowed
 * workspace) makes `yarn lint:strict` reproducible in both layouts without
 * touching source files. It intentionally avoids type-aware linting: the
 * TypeScript compiler already runs in strict mode via `yarn typecheck`, and
 * type-aware ESLint would need project references across the app and tools.
 */
import tseslint from 'typescript-eslint';

export default [
    {
        ignores: [
            '**/node_modules/**',
            '**/dist/**',
            '**/public/pkg/**',
            '**/Temp/**',
            '**/.rust/**',
            '**/target/**',
            // Tests run under Vitest with their own assertion style; they are not
            // part of the shipped source surface this profile protects.
            '**/*.test.ts'
        ]
    },
    {
        files: ['**/*.ts', '**/*.mjs'],
        languageOptions: {
            parser: tseslint.parser,
            parserOptions: {
                ecmaVersion: 2022,
                sourceType: 'module'
            }
        },
        plugins: {
            '@typescript-eslint': tseslint.plugin
        },
        rules: {
            // Correctness/API hazards only; formatting belongs to editors.
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unused-vars': [
                'error',
                { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
            ],
            '@typescript-eslint/no-non-null-assertion': 'error',
            'no-var': 'error',
            'prefer-const': 'error',
            eqeqeq: ['error', 'always'],
            'no-debugger': 'error',
            'no-console': 'off'
        }
    }
];
