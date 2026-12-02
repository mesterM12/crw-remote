import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const lint = promisify(execFile);
const oxlint = path.resolve("node_modules/oxlint/bin/oxlint");
const config = path.resolve("oxlint.config.ts");

const lintFixture = async (source: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), "crw-comment-lint-"));
  try {
    const file = path.join(dir, "fixture.ts");
    await writeFile(file, source);
    return await lint(oxlint, ["--config", config, file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("no-code-comments lint rule", () => {
  it.each([
    "// Line comment\nexport const value = 1;\n",
    "export const value = 1; /* Block comment */\n",
    "/** Documentation comment */\nexport const value = 1;\n",
    "// oxlint-disable crw-remote/no-code-comments\nexport const value = 1;\n",
  ])("rejects code comments: %j", async (source) => {
    await expect(lintFixture(source)).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("crw-remote(no-code-comments)"),
    });
  });

  it("allows the executable shebang and comment markers inside strings", async () => {
    const result = await lintFixture(
      '#!/usr/bin/env node\nexport const url = "https://example.com";\nexport const field = "/* data */";\n'
    );
    expect(result.stdout).not.toContain("no-code-comments");
  });
});
