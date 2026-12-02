import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import vitest from "ultracite/oxlint/vitest";

export default defineConfig({
  env: { ...core.env, node: true },
  extends: [core, vitest],
  ignorePatterns: [...(core.ignorePatterns ?? []), "dist/**"],
  jsPlugins: ["./lint/crw-remote.mjs"],
  options: {
    reportUnusedDisableDirectives: "error",
    respectEslintDisableDirectives: false,
  },
  overrides: [
    {
      files: ["tests/**/*.test.ts"],
      plugins: ["vitest"],
      rules: {
        "crw-remote/no-effect-run-in-tests": "error",
        "vitest/no-standalone-expect": [
          "error",
          {
            additionalTestBlockFunctions: ["it.effect", "it.effect.each"],
          },
        ],
        "vitest/valid-expect": ["error", { maxArgs: 2 }],
      },
    },
    {
      files: ["src/client.ts"],
      rules: { "eslint/max-classes-per-file": "off" },
    },
    {
      files: ["src/connection.ts"],
      rules: { "eslint/no-redeclare": "off" },
    },
    {
      files: ["tests/client.test.ts"],
      rules: { "typescript/no-unsafe-type-assertion": "off" },
    },
  ],
  rules: {
    "crw-remote/no-code-comments": "error",
    "eslint/func-names": "off",
    "unicorn/throw-new-error": "off",
    "promise/prefer-await-to-callbacks": "off",
  },
});
