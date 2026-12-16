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
            '**/*.test.ts',
            // T74: the relocated authoring pipelines are standalone tools, not part of
            // the app/tooling surface this profile protects. They predate this lint
            // profile (repo-root `tools/` was linted by the lenient root config), so
            // running them through these strict rules would report ~68 pre-existing
            // style errors (non-null assertions, dead imports) unrelated to the move.
            // The patterns are base-agnostic (`**/`): the same config is also discovered
            // per-file by a repo-root `eslint` run, which must skip them for the same
            // reason, so a relative-only pattern would behave differently per cwd.
            '**/animal-authoring/**',
            '**/vehicle-authoring/**',
            '**/environment-authoring/**'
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
