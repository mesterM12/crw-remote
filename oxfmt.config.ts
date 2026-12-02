import { defineConfig } from "oxfmt";
import config from "ultracite/oxfmt";

export default defineConfig({
  ...config,
  ignorePatterns: [
    ...(config.ignorePatterns ?? []),
    "dist/**",
    "pnpm-lock.yaml",
  ],
});
