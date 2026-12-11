import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

const sharedTypeScriptRules = {
  "no-control-regex": "off",
  "@typescript-eslint/no-explicit-any": "error",
  "@typescript-eslint/ban-ts-comment": [
    "error",
    {
      "ts-ignore": true,
      "ts-nocheck": true,
      "ts-expect-error": "allow-with-description",
    },
  ],
  "@typescript-eslint/no-unused-vars": [
    "error",
    {
      argsIgnorePattern: "^_",
      varsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
    },
  ],
  "@typescript-eslint/consistent-type-imports": [
    "error",
    {
      prefer: "type-imports",
      fixStyle: "inline-type-imports",
    },
  ],
};

const productionSafetyRules = {
  "@typescript-eslint/no-floating-promises": "error",
  "no-restricted-imports": [
    "error",
    {
      paths: [
        {
          name: "child_process",
          importNames: ["exec", "execSync"],
          message: "Use execFileSync/execFile/spawn with explicit argv arrays instead of shell-interpolated exec/execSync.",
        },
        {
          name: "node:child_process",
          importNames: ["exec", "execSync"],
          message: "Use execFileSync/execFile/spawn with explicit argv arrays instead of shell-interpolated exec/execSync.",
        },
      ],
    },
  ],
  "no-restricted-syntax": [
    "error",
    {
      selector: "Property[key.name='shell'][value.value=true]",
      message: "Do not pass shell: true when spawning subprocesses; invoke binaries directly with argv arrays.",
    },
  ],
};

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "plugin-assets/**"],
  },
  {
    files: ["scripts/**/*.mjs", "eslint.config.mjs"],
    ...js.configs.recommended,
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ["src/**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parserOptions: {
        project: ["./tsconfig.server.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...sharedTypeScriptRules,
      ...productionSafetyRules,
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: ["ui/src/**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
      parserOptions: {
        project: ["./tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...sharedTypeScriptRules,
      ...productionSafetyRules,
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    files: ["tests/**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      ...sharedTypeScriptRules,
    },
  },
);
