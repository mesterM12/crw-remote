import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { Predicate, Schema } from "effect";
import { describe, expect, it } from "vitest";

const oxlint = path.resolve("node_modules/oxlint/bin/oxlint");
const rule = "crw-remote(no-effect-run-in-tests)";
const rootedConfig = `import config from ${JSON.stringify(pathToFileURL(path.resolve("oxlint.config.ts")).href)};

export default { ...config, jsPlugins: [${JSON.stringify(path.resolve("lint/crw-remote.mjs"))}] };
`;

const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostics: Schema.Array(
        Schema.Struct({ code: Schema.String, message: Schema.String })
      ),
      number_of_files: Schema.Int,
    })
  )
);

const exec = promisify(execFile);

const runOxlint = async (args: readonly string[]) => {
  try {
    const { stdout } = await exec(oxlint, args);
    return stdout;
  } catch (error) {
    return Predicate.hasProperty(error, "stdout") &&
      Predicate.isString(error.stdout)
      ? error.stdout
      : "";
  }
};

const lintFixture = async (file: string, source: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), "crw-effect-run-lint-"));
  try {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, source);
    const config = path.join(dir, "oxlint.config.ts");
    await writeFile(config, rootedConfig);
    const report = decodeReport(
      await runOxlint(["--config", config, "--format=json", target])
    );
    expect(report.number_of_files).toBe(1);
    return report.diagnostics
      .filter((diagnostic) => diagnostic.code === rule)
      .map((diagnostic) => diagnostic.message);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
};

const runnerSource = `import { Effect } from "effect";

export const value = Effect.runPromise(Effect.void);
`;

describe("no-effect-run-in-tests lint rule", () => {
  it.each([
    [runnerSource, ["runPromise"]],
    [
      `import { Effect } from "effect";

export const values = [
  Effect.runPromiseExit(Effect.void),
  Effect.runSync(Effect.void),
  Effect.runSyncExit(Effect.void),
  Effect.runFork(Effect.void),
  Effect.runCallback(Effect.void),
];
`,
      ["runPromiseExit", "runSync", "runSyncExit", "runFork", "runCallback"],
    ],
    [
      `import { Effect } from "effect";

export const fiber = Effect["runFork"](Effect.void);
`,
      ["runFork"],
    ],
    [
      `import { Effect, Layer, ManagedRuntime } from "effect";

const runtime = ManagedRuntime.make(Layer.empty);
export const value = runtime.runPromise(Effect.void);
`,
      ["runPromise"],
    ],
    [
      `import { runPromise as run, succeed } from "effect/Effect";

export const value = run(succeed(1));
`,
      ["runPromise"],
    ],
    [
      `import { Effect } from "effect";

const { runSync: run } = Effect;
export const value = run(Effect.void);
`,
      ["runSync"],
    ],
    [
      `import { Effect } from "effect";

export const values = [Effect.void].map(Effect.runSyncExit);
`,
      ["runSyncExit"],
    ],
  ])("rejects running Effects in a test file: %j", async (source, names) => {
    const messages = await lintFixture("tests/fixture.test.ts", source);
    expect(messages).toStrictEqual(
      names.map(
        (name) =>
          `Do not call ${name} in tests. Use it.effect or it.layer from @effect/vitest.`
      )
    );
  });

  it.each(["src/fixture.ts", "tests/helper.ts"])(
    "allows Effect runners outside test files: %s",
    async (file) => {
      await expect(lintFixture(file, runnerSource)).resolves.toStrictEqual([]);
    }
  );

  it("allows @effect/vitest tests, stream runners, and non-Effect imports", async () => {
    const messages = await lintFixture(
      "tests/fixture.test.ts",
      `import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";

import { runSync } from "./local.js";

it.effect("collects", () =>
  Effect.gen(function* () {
    const values = yield* Stream.runCollect(Stream.make(1, 2));
    expect(values).toStrictEqual([1, 2]);
    expect(runSync()).toBeUndefined();
  })
);
`
    );
    expect(messages).toStrictEqual([]);
  });
});
