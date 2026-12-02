import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Option, PlatformError } from "effect";

import type { OutputOptions } from "../src/io.js";
import {
  pdfForm,
  readJson,
  readJsonDocument,
  validateOutput,
  writeReply,
} from "../src/io.js";
import { NodeServicesLayer as nodeServices } from "../src/platform.js";

const body = {
  data: { markdown: "# Page", image: "data:image/png;base64,AP+A" },
};
const raw = new TextEncoder().encode(JSON.stringify(body));

const withDir = <A, E>(use: (dir: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(path.join(tmpdir(), "crw-remote-io-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { force: true, recursive: true }))
  );

const write = (options: OutputOptions, value: unknown = body) =>
  writeReply(value, raw, options).pipe(
    Effect.provide(nodeServices),
    Effect.exit
  );

const exists = (file: string) =>
  Effect.promise(() =>
    readFile(file)
      .then(() => true)
      .catch(() => false)
  );

const entries = (dir: string) =>
  Effect.promise(() => readdir(dir)).pipe(
    Effect.map((names) => names.toSorted())
  );

const check = (options: OutputOptions) =>
  validateOutput(options).pipe(Effect.provide(nodeServices), Effect.exit);

const read = (source: string, objectOnly: boolean) =>
  readJsonDocument(source, objectOnly).pipe(
    Effect.provide(nodeServices),
    Effect.exit
  );

const upload = (file: string) =>
  pdfForm(file, undefined).pipe(Effect.provide(nodeServices), Effect.exit);

const failureMessage = <A>(exit: Exit.Exit<A, { readonly message: string }>) =>
  Option.getOrUndefined(Exit.findErrorOption(exit))?.message;

const brokenWrites = (
  writeAll: Effect.Effect<void, PlatformError.PlatformError>
) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return FileSystem.FileSystem.of({
        ...fs,
        open: (file, options) =>
          Effect.map(
            fs.open(file, options),
            (handle) =>
              new Proxy(handle, {
                get: (target, key, receiver) =>
                  key === "writeAll"
                    ? () => writeAll
                    : Reflect.get(target, key, receiver),
              })
          ),
      });
    })
  ).pipe(Layer.provideMerge(nodeServices));

describe("validating output options", () => {
  it.effect("rejects conflicting or incomplete projections", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const output = path.join(dir, "o");
        expect(
          Exit.isFailure(yield* check({ text: "a", decode: "b", output }))
        ).toBeTruthy();
        expect(Exit.isFailure(yield* check({ decode: "b" }))).toBeTruthy();
        expect(
          Exit.isSuccess(yield* check({ text: "a", output }))
        ).toBeTruthy();
        expect(Exit.isSuccess(yield* check({}))).toBeTruthy();
      })
    )
  );

  it.effect("rejects an existing output path of any type", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const file = path.join(dir, "existing.json");
        const dangling = path.join(dir, "dangling.json");
        yield* Effect.promise(() => writeFile(file, "keep"));
        yield* Effect.promise(() =>
          symlink(path.join(dir, "missing-target"), dangling)
        );
        for (const output of [file, dangling, dir]) {
          expect(failureMessage(yield* check({ output }))).toBe(
            "Output file already exists; choose a new path"
          );
        }
        expect(yield* Effect.promise(() => readFile(file, "utf-8"))).toBe(
          "keep"
        );
      })
    )
  );
});

describe("reading JSON documents", () => {
  it.effect("returns the original text alongside the validated value", () =>
    Effect.gen(function* () {
      const text = '{ "id": 12345678901234567890, "nested": [1, 2.50] }';
      const document = yield* readJsonDocument(text, true).pipe(
        Effect.provide(nodeServices)
      );
      expect(document.text).toBe(text);
      expect(document.value).toMatchObject({ nested: [1, 2.5] });
      expect(
        yield* readJson(text, true).pipe(Effect.provide(nodeServices))
      ).toStrictEqual(document.value);
    })
  );

  it.effect("rejects invalid or non-object JSON", () =>
    Effect.gen(function* () {
      expect(failureMessage(yield* read("[1]", true))).toBe(
        "Expected a JSON object in --data"
      );
      expect(failureMessage(yield* read("{", false))).toBe(
        "Expected valid JSON in --data"
      );
      expect(Exit.isSuccess(yield* read("[1]", false))).toBeTruthy();
    })
  );
});

describe("uploading PDF files", () => {
  it.effect("accepts the upstream PDF signature rule", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const samples = [
          Buffer.from("%PDF-1.7\n%%EOF\n", "latin1"),
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from(" \t\r\n\f%PDF-1.4\n", "latin1"),
          ]),
        ];
        for (const [index, sample] of samples.entries()) {
          const file = path.join(dir, `sample-${index}.pdf`);
          yield* Effect.promise(() => writeFile(file, sample));
          expect(Exit.isSuccess(yield* upload(file))).toBeTruthy();
        }
      })
    )
  );

  it.effect("rejects a file without the PDF signature", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const samples = [
          "",
          "   ",
          "PDF-1.7",
          "%PDF",
          "\u000B%PDF-1.7",
          "<html>%PDF-1.7</html>",
          "%pdf-1.7",
        ];
        for (const [index, sample] of samples.entries()) {
          const file = path.join(dir, `sample-${index}.pdf`);
          yield* Effect.promise(() => writeFile(file, sample, "latin1"));
          expect(failureMessage(yield* upload(file))).toBe(
            "Input is not a PDF file"
          );
        }
      })
    )
  );
});

describe("writing replies", () => {
  it.effect("writes projected text and decoded bytes to new files", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const text = path.join(dir, "page.md");
        const image = path.join(dir, "page.png");
        expect(
          Exit.isSuccess(yield* write({ text: "data.markdown", output: text }))
        ).toBeTruthy();
        expect(
          Exit.isSuccess(yield* write({ decode: "data.image", output: image }))
        ).toBeTruthy();
        expect(yield* Effect.promise(() => readFile(text, "utf-8"))).toBe(
          "# Page\n"
        );
        expect(yield* Effect.promise(() => readFile(image))).toStrictEqual(
          Buffer.from([0, 255, 128])
        );
        expect(yield* entries(dir)).toStrictEqual(["page.md", "page.png"]);
        if (process.platform !== "win32") {
          const mode = yield* Effect.promise(() => stat(text));
          expect(mode.mode % 0o1000).toBe(0o600);
        }
      })
    )
  );

  const decodeCases: readonly (readonly [string, string, boolean])[] = [
    ["plain base64", "AP+A", true],
    ["base64 data URL", "data:image/png;base64,AP+A", true],
    ["upper-case base64 data URL", "DATA:image/png;BASE64,AP+A", true],
    [
      "parameterized base64 data URL",
      "data:text/plain;charset=utf-8;base64,AP+A",
      true,
    ],
    ["data URL without the base64 marker", "data:text/plain,AP+A", false],
    [
      "data URL with base64 as a parameter value",
      "data:x/y;p=base64,AP+A",
      false,
    ],
    ["empty base64 data URL", "data:image/png;base64,", false],
    ["empty string", "", false],
    ["invalid base64", "AP+", false],
  ];
  for (const [label, value, accepted] of decodeCases) {
    it.effect(`${accepted ? "decodes" : "rejects"} a ${label}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const output = path.join(dir, "artifact");
          const exit = yield* write(
            { decode: "data.image", output },
            { data: { image: value } }
          );
          if (accepted) {
            expect(Exit.isSuccess(exit)).toBeTruthy();
            expect(yield* Effect.promise(() => readFile(output))).toStrictEqual(
              Buffer.from([0, 255, 128])
            );
          } else {
            expect(failureMessage(exit)).toBe(
              "The selected response field is not base64 data"
            );
            expect(yield* entries(dir)).toStrictEqual([]);
          }
        })
      )
    );
  }

  const projectionFailures: readonly (readonly [
    string,
    OutputOptions,
    string,
  ])[] = [
    [
      "missing text field",
      { text: "data.missing" },
      "The selected response field is missing: data.missing",
    ],
    [
      "text path through a non-object",
      { text: "data.markdown.length" },
      "The selected response field is missing: data.markdown.length",
    ],
    [
      "missing decode field",
      { decode: "data.missing" },
      "The selected response field is missing: data.missing",
    ],
    [
      "non-string text field",
      { text: "data" },
      "The selected response field is not a string",
    ],
    [
      "non-base64 field",
      { decode: "data.markdown" },
      "The selected response field is not base64 data",
    ],
  ];
  for (const [label, options, message] of projectionFailures) {
    it.effect(`never creates the artifact on a ${label}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const output = path.join(dir, "artifact");
          const exit = yield* write({ ...options, output });
          expect(failureMessage(exit)).toBe(message);
          expect(yield* exists(output)).toBeFalsy();
        })
      )
    );
  }

  it.effect("keeps an existing file untouched and leaves no temp file", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const output = path.join(dir, "existing.md");
        yield* Effect.promise(() => writeFile(output, "keep"));
        const exit = yield* write({ text: "data.markdown", output });
        expect(failureMessage(exit)).toBe(
          "Could not create output file (existing files are not overwritten)"
        );
        expect(yield* Effect.promise(() => readFile(output, "utf-8"))).toBe(
          "keep"
        );
        expect(yield* entries(dir)).toStrictEqual(["existing.md"]);
      })
    )
  );

  it.effect("does not write through a dangling symlink", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const output = path.join(dir, "link.md");
        yield* Effect.promise(() =>
          symlink(path.join(dir, "target.md"), output)
        );
        expect(
          Exit.isFailure(yield* write({ text: "data.markdown", output }))
        ).toBeTruthy();
        expect(yield* entries(dir)).toStrictEqual(["link.md"]);
      })
    )
  );

  it.effect("removes the temp file when a write fails", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const output = path.join(dir, "page.md");
        const exit = yield* writeReply(body, raw, {
          output,
          text: "data.markdown",
        }).pipe(
          Effect.provide(
            brokenWrites(
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  method: "writeAll",
                  module: "FileSystem",
                })
              )
            )
          ),
          Effect.exit
        );
        expect(failureMessage(exit)).toBe("Could not write output file");
        expect(yield* entries(dir)).toStrictEqual([]);
      })
    )
  );

  it.effect("removes the temp file when the write is interrupted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const output = path.join(dir, "page.md");
        const exit = yield* writeReply(body, raw, { output }).pipe(
          Effect.provide(brokenWrites(Effect.interrupt)),
          Effect.exit
        );
        expect(Exit.hasInterrupts(exit)).toBeTruthy();
        expect(yield* entries(dir)).toStrictEqual([]);
      })
    )
  );

  it.effect("writes the raw envelope when no projection is requested", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const output = path.join(dir, "reply.json");
        expect(Exit.isSuccess(yield* write({ output }))).toBeTruthy();
        expect(yield* Effect.promise(() => readFile(output, "utf-8"))).toBe(
          JSON.stringify(body)
        );
        expect(yield* entries(dir)).toStrictEqual(["reply.json"]);
      })
    )
  );
});
