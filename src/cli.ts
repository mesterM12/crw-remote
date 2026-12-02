#!/usr/bin/env node
import {
  Cause,
  Console,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Runtime,
  Schema,
} from "effect";
import {
  Argument,
  CliConfig,
  CliError,
  CliOutput,
  Command,
  Flag,
  GlobalFlag,
} from "effect/cli";
import type { HelpDoc } from "effect/cli";

import { CrwClient, NoRedirectHttpClientLayer } from "./client.js";
import type { Reply } from "./client.js";
import { resolveConfig } from "./config.js";
import { pdfForm, readJsonDocument, validateOutput, writeReply } from "./io.js";
import type { OutputOptions } from "./io.js";
import {
  readSubmission,
  rejectedUrls,
  successful,
  unsettledJobMessage,
  waitForJob,
} from "./jobs.js";
import type { JobOutcome, WaitResult } from "./jobs.js";
import type { OperationPlan } from "./operations.js";
import {
  checkRequiredInputs,
  describeArgumentError,
  describeCommandPath,
  mergeJsonBody,
  operationCommands,
} from "./operations.js";
import { NodeServicesLayer as nodeServices, runMain } from "./platform.js";

const exitFailure = 1;
const exitUsage = 2;

class CommandFailure extends Schema.TaggedError<
  CommandFailure,
  { readonly brand: unique symbol }
>()("CommandFailure", {
  code: Schema.Int,
  message: Schema.String,
}) {
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const root = Command.make("crw-remote").pipe(
  Command.withDescription(
    "Run fastCRW operations against a configured remote REST API"
  ),
  Command.withSharedFlags({
    apiUrl: optional(
      "api-url",
      "Server URL; overrides the environment and config file"
    ),
    configPath: optional("config", "Path to an official crw client TOML file"),
    decode: optional(
      "decode",
      "Decode a base64 response field; requires --output"
    ),
    output: optional(
      "output",
      "Create an output file instead of writing to stdout"
    ),
    text: optional(
      "text",
      "Print a string field from the response (e.g. data.markdown)"
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds allowed for each HTTP request, 1-1800 (default: 330); does not limit --wait (see --wait-timeout-ms)"
      ),
      Flag.withSchema(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1800 }))
      ),
      Flag.withDefault(330)
    ),
  })
);

const applicationFailed = Schema.is(
  Schema.Struct({ success: Schema.Literal(false) })
);

const applicationFailure = "The server reported an application failure";

const jobFailureMessages: Record<
  Exclude<JobOutcome, "completed" | "http-error">,
  string
> = {
  "application-failed": applicationFailure,
  cancelled: "The job was cancelled",
  failed: "The job failed",
  "invalid-submit": "The submit response did not contain a valid job ID",
};

const requestPlan = Effect.fnUntraced(function* (
  plan: OperationPlan,
  raw: boolean
) {
  const document =
    plan.data === undefined
      ? undefined
      : yield* readJsonDocument(plan.data, !raw);
  const data = document?.value;
  if (plan.file !== undefined) {
    return {
      form: yield* pdfForm(plan.file, data),
      method: plan.method,
      path: plan.path,
    };
  }
  if (raw && document !== undefined) {
    return { jsonText: document.text, method: plan.method, path: plan.path };
  }
  if (data !== undefined || plan.fields !== undefined) {
    const json = mergeJsonBody(data, plan);
    yield* checkRequiredInputs(json, plan.required);
    return { json, method: plan.method, path: plan.path };
  }
  return { method: plan.method, path: plan.path };
});

const failureMessage = (
  { reply, outcome, id }: WaitResult,
  plan: OperationPlan,
  raw: boolean
): string | undefined => {
  const unsettled = (detail: string) =>
    id === undefined || plan.wait === undefined
      ? detail
      : unsettledJobMessage(detail, id, plan.wait.statusCommand);
  if (outcome === "http-error" || !successful(reply)) {
    return unsettled(`The server returned HTTP ${reply.status}`);
  }
  if (outcome === "application-failed") {
    return unsettled(applicationFailure);
  }
  if (outcome !== "completed") {
    return jobFailureMessages[outcome];
  }
  return !raw && applicationFailed(reply.body) ? applicationFailure : undefined;
};

const unsentKeyHints = {
  CRW_API_KEY:
    "crw-remote: CRW_API_KEY was not sent because it is not paired with this API URL; set CRW_API_URL to the same server or use the client file for that server",
  "[client].api_key":
    "crw-remote: The saved [client].api_key was not sent because its [client].api_url does not match this API URL; select that server's client file or set a matching URL and key",
} as const;

const reportRejectedUrls = (reply: Reply) => {
  const urls = rejectedUrls(reply);
  return urls.length === 0
    ? Effect.void
    : Console.error(
        `crw-remote: The server rejected ${urls.length} URL(s) before the job started (invalidUrls): ${clean(urls.join(" "))}`
      );
};

const settleReply = (initial: Reply, plan: OperationPlan): WaitResult => {
  if (plan.statusCommand !== undefined) {
    return readSubmission(initial);
  }
  return {
    outcome: successful(initial) ? "completed" : "http-error",
    reply: initial,
  };
};

const execute = Effect.fnUntraced(function* (plan: OperationPlan, raw = false) {
  const shared = yield* root;
  const outputOptions = {
    decode: Option.getOrUndefined(shared.decode),
    output: Option.getOrUndefined(shared.output),
    text: Option.getOrUndefined(shared.text),
  };
  yield* validateOutput(outputOptions).pipe(
    Effect.mapError(
      (error) => new CommandFailure({ code: exitUsage, message: error.message })
    )
  );
  const projected =
    outputOptions.text !== undefined || outputOptions.decode !== undefined;
  const config = yield* resolveConfig({
    apiUrl: Option.getOrUndefined(shared.apiUrl),
    configPath: Option.getOrUndefined(shared.configPath),
    timeoutMs: shared.timeout * 1000,
  });
  const request = yield* requestPlan(plan, raw);
  const run = Effect.gen(function* () {
    const client = yield* CrwClient;
    const initial = yield* client.request(request);
    const result =
      plan.wait === undefined
        ? settleReply(initial, plan)
        : yield* waitForJob(
            initial,
            plan.wait,
            (path) => client.request({ method: "GET", path }),
            (id) =>
              Effect.andThen(
                Console.error(
                  `crw-remote: Submitted job ${id}; waiting for it to finish`
                ),
                reportRejectedUrls(initial)
              )
          );
    const { reply, id } = result;
    if (reply.status === 401 && config.unsentKeySource !== undefined) {
      yield* Console.error(unsentKeyHints[config.unsentKeySource]);
    }
    const write = (options: OutputOptions) =>
      writeReply(reply.body, reply.raw, options).pipe(
        Effect.mapError((error) =>
          id === undefined
            ? error
            : new CommandFailure({
                code: Runtime.getErrorExitCode(error),
                message: `Submitted job ${id}, but could not write output: ${error.message}`,
              })
        )
      );
    const failure = failureMessage(result, plan, raw);
    if (failure === undefined) {
      return yield* write(outputOptions);
    }
    yield* write(projected ? {} : { output: outputOptions.output });
    return yield* new CommandFailure({ code: exitFailure, message: failure });
  });
  yield* run.pipe(
    Effect.provide(
      CrwClient.layer(config).pipe(Layer.provide(NoRedirectHttpClientLayer))
    )
  );
});

const rawApi = Command.make(
  "api",
  {
    data: optional("data", "JSON body: inline text, @file, or - for stdin"),
    method: Argument.String("method").pipe(
      Argument.withDescription("HTTP method (e.g. GET or POST)")
    ),
    path: Argument.String("path").pipe(
      Argument.withDescription("API path beginning with / (not a URL)")
    ),
  },
  ({ data, method, path }) =>
    execute(
      { data: Option.getOrUndefined(data), method: method.toUpperCase(), path },
      true
    )
).pipe(
  Command.withDescription(
    "Call any exposed REST route on the configured server"
  )
);

const app = root.pipe(
  Command.withSubcommands([...operationCommands(execute), rawApi])
);

const cliConfig = CliConfig.layer({
  builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions],
});

const markRequired = (flag: HelpDoc.FlagDoc): HelpDoc.FlagDoc =>
  flag.required
    ? {
        ...flag,
        description: Option.some(
          Option.match(flag.description, {
            onNone: () => "(required)",
            onSome: (text) => `${text} (required)`,
          })
        ),
      }
    : flag;

const markRequiredFlags = (doc: HelpDoc.HelpDoc): HelpDoc.HelpDoc => ({
  ...doc,
  flags: doc.flags.map(markRequired),
});

const presenter = CliOutput.layerPresenter({
  present: Effect.fnUntraced(function* (event) {
    const formatter = yield* CliOutput.Formatter;
    switch (event._tag) {
      case "Help": {
        const text = formatter.formatHelpDoc(markRequiredFlags(event.helpDoc));
        return yield* event.reason === "Requested"
          ? Console.log(text)
          : Console.error(text);
      }
      case "Version": {
        return yield* Console.log(
          formatter.formatVersion(event.name, event.version)
        );
      }
      default:
    }
  }),
});

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({ name: Schema.Literal("crw-remote"), version: Schema.String })
);

const packageVersion = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* path.fromFileUrl(
    new URL("../package.json", import.meta.url)
  );
  const text = yield* fs.readFileString(file);
  const manifest = yield* Schema.decodeEffect(PackageManifest)(text);
  return manifest.version;
}).pipe(Effect.orElseSucceed(() => "unknown"));

const maxMessageLength = 500;

const isControl = (code: number) =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f);

const clean = (text: string) => {
  const escaped = Array.from(text, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return isControl(code)
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : character;
  }).join("");
  return escaped.length > maxMessageLength
    ? `${escaped.slice(0, maxMessageLength)}...`
    : escaped;
};

const ExpectedFailure = Schema.Struct({
  _tag: Schema.Literals([
    "ClientError",
    "CommandFailure",
    "ConfigError",
    "IoError",
    "JobError",
    "OperationUsageError",
  ]),
  message: Schema.String,
});
const isExpectedFailure = Schema.is(ExpectedFailure);

const fail = (code: number, lines: readonly string[]) =>
  Effect.andThen(
    Effect.forEach(lines, (line) => Console.error(line), { discard: true }),
    Effect.fail(new CommandFailure({ code, message: "Reported" }))
  );

const report = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.failCause(cause);
  }
  const error = Cause.findErrorOption(cause);
  if (Option.isNone(error)) {
    return fail(exitFailure, [
      "crw-remote: Unexpected internal error; no details are shown to avoid leaking request data",
    ]);
  }
  const { value } = error;
  if (CliError.isCliError(value) && value._tag === "ShowHelp") {
    const command = describeCommandPath(value.commandPath);
    return fail(exitUsage, [
      ...value.errors.map(
        (item) => `crw-remote: ${clean(describeArgumentError(item))}`
      ),
      ...(value.errors.length > 0
        ? [`Run "${clean(command)} --help" for usage.`]
        : []),
    ]);
  }
  if (CliError.isCliError(value)) {
    return fail(exitUsage, [
      `crw-remote: ${clean(describeArgumentError(value))}`,
    ]);
  }
  if (isExpectedFailure(value)) {
    const code =
      value._tag === "OperationUsageError"
        ? exitUsage
        : Runtime.getErrorExitCode(value);
    return fail(code, [
      `crw-remote: ${clean(value.message || "Command failed")}`,
    ]);
  }
  return fail(exitFailure, ["crw-remote: Command failed"]);
};

const program = Effect.gen(function* () {
  const version = yield* packageVersion;
  yield* app.pipe(Command.run({ renderErrors: true, version }));
}).pipe(
  Effect.catchCause(report),
  Effect.provide(
    Layer.mergeAll(cliConfig, presenter).pipe(Layer.provideMerge(nodeServices))
  )
);

runMain(program, { disableErrorReporting: true });
