import { randomUUID } from "node:crypto";

import {
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
  Stdio,
  Stream,
} from "effect";

import { collectBounded } from "./bounded.js";

export class IoError extends Schema.TaggedError<
  IoError,
  { readonly brand: unique symbol }
>()("IoError", {
  message: Schema.String,
}) {}

const maxJsonBytes = 8 * 1024 * 1024;
const maxPdfBytes = 50 * 1024 * 1024;
const JsonInput = Schema.fromJsonString(Schema.Json);
const JsonObjectInput = Schema.fromJsonString(Schema.JsonObject);
const Base64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const DataUrl = /^data:/iu;
const Base64DataUrl = /^data:[^,]*;base64,/iu;
const SafeField = /^[A-Za-z0-9_-]+$/u;
const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
const pdfSignature = Buffer.from("%PDF-", "latin1");
const asciiWhitespace = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x20]);

const boundedBytes = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  limit: number
) =>
  collectBounded(
    source,
    limit,
    () => new IoError({ message: `Input exceeds ${limit} bytes` })
  );

const readFile = Effect.fnUntraced(function* (path: string, limit: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs
    .stat(path)
    .pipe(
      Effect.mapError(
        () => new IoError({ message: "Could not read input file" })
      )
    );
  if (info.type !== "File") {
    return yield* new IoError({ message: "Input must be a regular file" });
  }
  return yield* boundedBytes(fs.stream(path), limit).pipe(
    Effect.catchTag("PlatformError", () =>
      Effect.fail(new IoError({ message: "Could not read input file" }))
    )
  );
});

const loadData = Effect.fnUntraced(function* (source: string) {
  if (source === "-") {
    const stdio = yield* Stdio.Stdio;
    if (yield* stdio.stdinIsTerminal) {
      return yield* new IoError({
        message: "Pipe JSON to stdin or use --data @file.json",
      });
    }
    const bytes = yield* boundedBytes(stdio.stdin, maxJsonBytes).pipe(
      Effect.catchTag("PlatformError", () =>
        Effect.fail(new IoError({ message: "Could not read stdin" }))
      )
    );
    return bytes.toString("utf-8");
  }
  if (source.startsWith("@")) {
    return (yield* readFile(source.slice(1), maxJsonBytes)).toString("utf-8");
  }
  if (Buffer.byteLength(source) > maxJsonBytes) {
    return yield* new IoError({ message: "Inline JSON is too large" });
  }
  return source;
});

export interface JsonDocument {
  readonly text: string;
  readonly value: unknown;
}

export const readJsonDocument = Effect.fnUntraced(function* (
  source: string,
  objectOnly: boolean
): Effect.fn.Return<
  JsonDocument,
  IoError,
  FileSystem.FileSystem | Stdio.Stdio
> {
  const text = yield* loadData(source);
  const value = yield* Schema.decodeEffect(
    objectOnly ? JsonObjectInput : JsonInput
  )(text).pipe(
    Effect.mapError(
      () =>
        new IoError({
          message: objectOnly
            ? "Expected a JSON object in --data"
            : "Expected valid JSON in --data",
        })
    )
  );
  return { text, value };
});

export const readJson = Effect.fnUntraced(function* (
  source: string,
  objectOnly: boolean
) {
  return (yield* readJsonDocument(source, objectOnly)).value;
});

const looksLikePdf = (bytes: Buffer): boolean => {
  const body = bytes.subarray(0, utf8Bom.length).equals(utf8Bom)
    ? bytes.subarray(utf8Bom.length)
    : bytes;
  const start = body.findIndex((byte) => !asciiWhitespace.has(byte));
  return (
    start !== -1 &&
    body.subarray(start, start + pdfSignature.length).equals(pdfSignature)
  );
};

export const pdfForm = Effect.fnUntraced(function* (
  path: string,
  options: unknown
) {
  const bytes = yield* readFile(path, maxPdfBytes);
  if (!looksLikePdf(bytes)) {
    return yield* new IoError({ message: "Input is not a PDF file" });
  }
  const form = new FormData();
  form.set(
    "file",
    new Blob([new Uint8Array(bytes)], { type: "application/pdf" }),
    "document.pdf"
  );
  if (options !== undefined) {
    form.set("options", JSON.stringify(options));
  }
  return form;
});

export interface OutputOptions {
  readonly output?: string | undefined;
  readonly text?: string | undefined;
  readonly decode?: string | undefined;
}

export const validateOutput = Effect.fnUntraced(function* (
  options: OutputOptions
) {
  if (options.text !== undefined && options.decode !== undefined) {
    return yield* new IoError({ message: "Choose either --text or --decode" });
  }
  if (options.decode !== undefined && options.output === undefined) {
    return yield* new IoError({ message: "--decode requires --output" });
  }
  if (options.output === undefined) {
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const existing = yield* Effect.option(fs.lstat(options.output));
  if (Option.isSome(existing)) {
    return yield* new IoError({
      message: "Output file already exists; choose a new path",
    });
  }
});

const project = (value: unknown, path: string): Option.Option<unknown> => {
  let selected = value;
  for (const field of path.split(".")) {
    if (
      !SafeField.test(field) ||
      !Predicate.isObject(selected) ||
      !Object.hasOwn(selected, field)
    ) {
      return Option.none();
    }
    selected = Reflect.get(selected, field);
  }
  return Option.some(selected);
};

const base64Payload = (selected: string): string | undefined => {
  if (!DataUrl.test(selected)) {
    return selected;
  }
  return Base64DataUrl.test(selected)
    ? selected.slice(selected.indexOf(",") + 1)
    : undefined;
};

const outputBytes = Effect.fnUntraced(function* (
  value: unknown,
  raw: Uint8Array,
  options: OutputOptions
) {
  const field = options.text ?? options.decode;
  if (field === undefined) {
    return raw;
  }
  const projected = project(value, field);
  if (Option.isNone(projected)) {
    return yield* new IoError({
      message: `The selected response field is missing: ${field}`,
    });
  }
  const selected = projected.value;
  if (!Predicate.isString(selected)) {
    return yield* new IoError({
      message: "The selected response field is not a string",
    });
  }
  if (options.decode === undefined) {
    return new TextEncoder().encode(
      selected.endsWith("\n") ? selected : `${selected}\n`
    );
  }
  const payload = base64Payload(selected);
  if (payload === undefined || payload.length === 0 || !Base64.test(payload)) {
    return yield* new IoError({
      message: "The selected response field is not base64 data",
    });
  }
  return Buffer.from(payload, "base64");
});

const createOutputFile = Effect.fnUntraced(function* (
  target: string,
  bytes: Uint8Array
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const createFailure = new IoError({
    message:
      "Could not create output file (existing files are not overwritten)",
  });
  const temp = path.join(
    path.dirname(target),
    `.crw-remote-${randomUUID()}.tmp`
  );
  const file = yield* Effect.acquireRelease(
    fs.open(temp, { flag: "wx", mode: 0o600 }),
    () => Effect.ignore(fs.remove(temp))
  ).pipe(Effect.mapError(() => createFailure));
  yield* Effect.andThen(file.writeAll(bytes), file.sync).pipe(
    Effect.mapError(
      () => new IoError({ message: "Could not write output file" })
    )
  );
  yield* fs.link(temp, target).pipe(Effect.mapError(() => createFailure));
}, Effect.scoped);

export const writeReply = Effect.fnUntraced(function* (
  value: unknown,
  raw: Uint8Array,
  options: OutputOptions
) {
  const bytes = yield* outputBytes(value, raw, options);
  if (options.output !== undefined) {
    return yield* createOutputFile(options.output, bytes);
  }
  const stdio = yield* Stdio.Stdio;
  yield* Stream.make(bytes).pipe(
    Stream.run(stdio.stdout({ endOnDone: false })),
    Effect.mapError(() => new IoError({ message: "Could not write stdout" }))
  );
});
