import js from "@eslint/js";
import typescript from "@typescript-eslint/eslint-plugin";
import typescriptParser from "@typescript-eslint/parser";
import importPlugin from "eslint-plugin-import";
import nodePlugin from "eslint-plugin-node";
import promisePlugin from "eslint-plugin-promise";
import globals from "globals";

export default [
  {
    ignores: [
      "dist/**",
      "dist-test/**",
      "node_modules/**",
      "test-all-features.*",
      "scripts/performance-benchmark.ts",
      "examples/**",
      "reports/**",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ignores: ["eslint.config.js"],
    plugins: {
      js,
      import: importPlugin,
      node: nodePlugin,
      promise: promisePlugin,
    },
    languageOptions: {
      globals: globals.node,
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      ...js.configs.recommended.rules,

      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-var": "error",
      "prefer-const": "error",
      "no-redeclare": "error",

      "no-console": "warn",
      "no-debugger": "error",
      "no-alert": "error",

      eqeqeq: ["error", "always"],
      curly: ["error", "all"],
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-return-assign": "error",
      "no-sequences": "error",
      "no-throw-literal": "error",
      "no-unmodified-loop-condition": "error",
      "no-unused-expressions": "error",
      "no-useless-call": "error",
      "no-useless-concat": "error",
      "no-useless-return": "error",
      "prefer-promise-reject-errors": "error",
      "require-await": "error",

      "import/no-unresolved": "error",
      "import/named": "error",
      "import/default": "error",
      "import/no-absolute-path": "error",
      "import/no-self-import": "error",
      "import/no-cycle": "error",
      "import/no-useless-path-segments": "error",
      "import/no-deprecated": "warn",

      "node/no-missing-import": "off",
      "node/no-unsupported-features/es-syntax": "off",

      "promise/always-return": "error",
      "promise/catch-or-return": "error",
      "promise/param-names": "error",
      "promise/no-return-wrap": "error",
    },
  },

  {
    files: ["bench/*.k6.js"],
    languageOptions: { globals: { __ENV: "readonly" } },
    rules: { "import/no-unresolved": ["error", { ignore: ["^k6/"] }] },
  },
  {
    files: ["**/*.{ts,tsx}"],
    plugins: {
      "@typescript-eslint": typescript,
      import: importPlugin,
      node: nodePlugin,
      promise: promisePlugin,
    },
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: "module",
        project: ["./tsconfig.json"],
        tsconfigRootDir: process.cwd(),
      },
      globals: globals.node,
    },
    rules: {
      "no-unused-vars": "off",
      "no-redeclare": "off",
      "no-shadow": "off",
      "no-use-before-define": "off",
      "no-useless-constructor": "off",
      "no-empty-function": "off",
      "no-array-constructor": "off",
      "no-loss-of-precision": "off",
      "no-loop-func": "off",
      "no-magic-numbers": "off",

      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-explicit-any": "warn",

      "@typescript-eslint/strict-boolean-expressions": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/prefer-nullish-coalescing": "error",
      "@typescript-eslint/prefer-optional-chain": "error",
      "@typescript-eslint/no-non-null-asserted-optional-chain": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      "@typescript-eslint/no-unnecessary-type-constraint": "error",

      "@typescript-eslint/prefer-function-type": "error",
      "@typescript-eslint/no-misused-promises": [
        "error",
        {
          checksConditionals: true,
          checksVoidReturn: true,
        },
      ],
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/promise-function-async": "off",

      "@typescript-eslint/no-redeclare": "error",
      "@typescript-eslint/no-shadow": "error",
      "@typescript-eslint/no-use-before-define": "error",
      "@typescript-eslint/no-useless-constructor": "error",
      "@typescript-eslint/prefer-readonly": "off",
      "@typescript-eslint/prefer-readonly-parameter-types": "off",

      "@typescript-eslint/no-array-constructor": "error",
      "@typescript-eslint/prefer-for-of": "error",
      "@typescript-eslint/prefer-includes": "error",
      "@typescript-eslint/prefer-string-starts-ends-with": "error",
      "@typescript-eslint/prefer-reduce-type-parameter": "error",

      "@typescript-eslint/no-useless-empty-export": "error",
      "@typescript-eslint/no-extraneous-class": "error",

      "@typescript-eslint/consistent-type-imports": [
        "error",
        {
          prefer: "type-imports",
          disallowTypeAnnotations: false,
        },
      ],
      "@typescript-eslint/consistent-type-exports": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",

      "no-console": "off",
      "no-debugger": "error",
      "no-alert": "error",

      eqeqeq: ["error", "always"],
      curly: ["error", "all"],
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-return-assign": "error",
      "no-sequences": "error",
      "no-throw-literal": "error",
      "no-unmodified-loop-condition": "error",
      "no-unused-expressions": "error",
      "no-useless-call": "error",
      "no-useless-concat": "error",
      "no-useless-return": "error",
      "prefer-promise-reject-errors": "error",

      "max-lines": [
        "error",
        {
          max: 300,
          skipBlankLines: true,
          skipComments: true,
        },
      ],

      "max-lines-per-function": [
        "error",
        {
          max: 50,
          skipBlankLines: true,
          skipComments: true,
          IIFEs: true,
        },
      ],

      complexity: ["error", { max: 10 }],

      "max-depth": ["error", { max: 3 }],

      "max-params": ["error", { max: 4 }],

      "max-statements": [
        "error",
        { max: 30 },
        { ignoreTopLevelFunctions: false },
      ],

      "no-duplicate-imports": "error",

      "import/no-unresolved": "off",
      "import/named": "off",
      "import/default": "off",
      "import/no-absolute-path": "error",
      "import/no-self-import": "error",
      "import/no-cycle": "error",
      "import/no-useless-path-segments": "error",
      "import/no-deprecated": "warn",
      "import/order": [
        "error",
        {
          groups: [
            "builtin",
            "external",
            "internal",
            "parent",
            "sibling",
            "index",
            "type",
          ],
          "newlines-between": "always",
          alphabetize: { order: "asc", caseInsensitive: true },
        },
      ],

      "promise/always-return": "error",
      "promise/catch-or-return": "error",
      "promise/param-names": "error",
      "promise/no-return-wrap": "error",
    },
  },

  {
    files: [
      "**/*.test.{ts,js}",
      "**/test/**/*.{ts,js}",
      "**/tests/**/*.{ts,js}",
    ],
    plugins: {
      "@typescript-eslint": typescript,
      import: importPlugin,
      node: nodePlugin,
      promise: promisePlugin,
    },
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: "module",
        project: "./tsconfig.json",
        tsconfigRootDir: process.cwd(),
      },
      globals: globals.node,
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      "@typescript-eslint/strict-boolean-expressions": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/promise-function-async": "off",
      "@typescript-eslint/no-floating-promises": "off",
      "promise/always-return": "off",
      "promise/param-names": "off",
      curly: "off",
      "no-console": "off",
      "no-unused-expressions": "off",
      "import/order": "off",

      "max-lines": [
        "warn",
        { max: 500, skipBlankLines: true, skipComments: true },
      ],
      "max-lines-per-function": [
        "warn",
        { max: 100, skipBlankLines: true, skipComments: true },
      ],
      "max-statements": ["warn", { max: 50 }],
      complexity: "warn",
      "max-depth": "warn",
      "max-params": "warn",
    },
  },

  {
    files: ["src/gateway/*.ts"],
    rules: {
      "max-lines": [
        "error",
        { max: 400, skipBlankLines: true, skipComments: true },
      ],
      "max-lines-per-function": [
        "error",
        { max: 90, skipBlankLines: true, skipComments: true, IIFEs: true },
      ],
    },
  },

  {
    files: [
      "src/parsers/xml/**/*.ts",
      "src/handlers/stream/**/*.ts",
      "src/handlers/streamingHandler.ts",
      "src/translation/**/*.ts",
      "src/services/**/*.ts",
      "src/handlers/chatHandler.ts",
      "src/handlers/nonStreamingHandler.ts",
      "src/handlers/ollamaGenerateHandler.ts",
      "src/handlers/ollamaShowHandler.ts",
      "src/config.ts",
      "src/legacy.ts",
      "src/utils/http/*.ts",
    ],
    rules: {
      "max-lines": "warn",
      "max-lines-per-function": "warn",
      complexity: "warn",
      "max-depth": "warn",
      "max-statements": "warn",
      "max-params": "warn",
    },
  },

  {
    files: [
      "src/test/utils/*.ts",
      "src/test/runners/*.ts",
      "scripts/manual/*.ts",
    ],
    rules: {
      "max-lines": "warn",
      "max-lines-per-function": "warn",
      complexity: "warn",
      "max-depth": "warn",
      "max-statements": "warn",
      "max-params": "warn",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    files: ["src/doctor/doctor.ts"],
    rules: { "max-lines": "warn", "max-lines-per-function": "warn" },
  },
  {
    files: ["src/doctor/probes.ts", "src/doctor/view.ts"],
    rules: { "max-lines-per-function": "warn" },
  },
];
