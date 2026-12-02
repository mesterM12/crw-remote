import { Array as Arr, Effect, Option, Predicate, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type { CliError } from "effect/cli";

import {
  batch,
  commandGroups,
  crawl,
  diff,
  enrich,
  extract,
  health,
  map,
  nativePath,
  openapi,
  parse,
  ready,
  research,
  scrape,
  scrapeRenderers,
  screen,
  search,
  serverCapabilities,
} from "./capabilities.js";
import type {
  Capability,
  ChoiceQuery,
  CountQuery,
  JobPage,
  JobRoute,
  JobRoutes,
  JsonBody,
  PathParam,
  RequiredInput,
  StaticCapability,
  TextQuery,
} from "./capabilities.js";
import type { WaitOptions } from "./jobs.js";

export type { RequiredInput } from "./capabilities.js";

export interface OperationPlan {
  readonly method: string;
  readonly path: string;
  readonly data?: string | undefined;
  readonly fields?: Readonly<Record<string, unknown>> | undefined;
  readonly aliases?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly required?: readonly RequiredInput[] | undefined;
  readonly file?: string | undefined;
  readonly statusCommand?: string | undefined;
  readonly wait?: WaitOptions | undefined;
}

export const mergeJsonBody = (
  data: unknown,
  plan: Pick<OperationPlan, "aliases" | "fields">
): Record<string, unknown> => {
  const fields = plan.fields ?? {};
  const replaced = new Set(
    Object.keys(fields).flatMap((key) => plan.aliases?.[key] ?? [])
  );
  const base = Predicate.isObject(data)
    ? Object.entries(data).filter(([key]) => !replaced.has(key))
    : [];
  return { ...Object.fromEntries(base), ...fields };
};

type Execute<E, R> = (plan: OperationPlan) => Effect.Effect<void, E, R>;

export class OperationUsageError extends Schema.TaggedError<
  OperationUsageError,
  { readonly brand: unique symbol }
>()("OperationUsageError", { message: Schema.String }) {}

const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const nonBlank = Schema.String.check(Schema.isPattern(/\S/u));

const requiredInputs: Record<
  RequiredInput,
  { readonly accepts: (body: unknown) => boolean; readonly message: string }
> = {
  instructions: {
    accepts: Schema.is(
      Schema.Union([
        Schema.Struct({ prompt: nonBlank }),
        Schema.Struct({
          schema: Schema.Unknown.check(
            Schema.makeFilter(Predicate.isNotNullish)
          ),
        }),
      ])
    ),
    message: "Provide --prompt, or a prompt or schema in --data",
  },
  query: {
    accepts: Schema.is(Schema.Struct({ query: nonBlank })),
    message: "Provide query as an argument or with --data",
  },
  url: {
    accepts: Schema.is(Schema.Struct({ url: nonBlank })),
    message: "Provide url as an argument or with --data",
  },
  urls: {
    accepts: Schema.is(
      Schema.Struct({ urls: Schema.NonEmptyArray(Schema.Unknown) })
    ),
    message: "Provide urls as arguments or with --data",
  },
};

export const checkRequiredInputs = Effect.fnUntraced(function* (
  body: unknown,
  required: readonly RequiredInput[] | undefined
): Effect.fn.Return<void, OperationUsageError> {
  for (const input of required ?? []) {
    const { accepts, message } = requiredInputs[input];
    if (!accepts(body)) {
      return yield* new OperationUsageError({ message });
    }
  }
});

const safeName = /^[A-Za-z][\w-]*$/u;
const safeFlag = /^--?[A-Za-z][\w-]*$/u;

const suggest = (suggestions: readonly string[]) => {
  const names = suggestions.filter(
    (name) => safeFlag.test(name) || safeName.test(name)
  );
  return names.length > 0 ? ` (did you mean ${names.join(" or ")}?)` : "";
};

const named = (prefix: string, name: string, suffix = "") =>
  safeName.test(name) ? ` ${prefix}${name}${suffix}` : "";

export const describeArgumentError = (error: CliError.CliError): string => {
  switch (error._tag) {
    case "InvalidValue": {
      return error.kind === "argument"
        ? `Invalid value for argument${named("<", error.option, ">")}`
        : `Invalid value for flag${named("--", error.option)}`;
    }
    case "MissingArgument": {
      return `Missing required argument${named("<", error.argument, ">")}`;
    }
    case "MissingOption": {
      return `Missing required flag${named("--", error.option)}`;
    }
    case "UnexpectedArgument": {
      return error.arguments.length === 1
        ? "Unexpected extra argument"
        : `Unexpected extra arguments (${error.arguments.length})`;
    }
    case "UnknownSubcommand": {
      return `Unknown subcommand${suggest(error.suggestions)}`;
    }
    case "UnrecognizedOption": {
      return `Unrecognized flag${suggest(error.suggestions)}`;
    }
    case "DuplicateOption": {
      return "Conflicting flag definitions";
    }
    default: {
      return "Invalid arguments";
    }
  }
};

export const describeCommandPath = (path: readonly string[]) =>
  path.length > 0 && path.every((name) => safeName.test(name))
    ? path.join(" ")
    : "crw-remote";
const textArgument = (name: string, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.withSchema(nonBlank)
  );
const textFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.withSchema(nonBlank)
  );
const intFlag = (name: string, description: string, allowZero = false) =>
  Flag.Int(name).pipe(
    Flag.withDescription(description),
    Flag.withSchema(allowZero ? Schema.Natural : positiveInt),
    Flag.optional
  );

const queryArgument = <const K extends string>(
  query: Readonly<Record<K, TextQuery>>,
  name: K
) => textArgument(name, query[name].description);
const requiredQueryFlag = <const K extends string>(
  query: Readonly<Record<K, TextQuery>>,
  name: K
) => textFlag(name, query[name].description);
const optionalQueryFlag = <const K extends string>(
  query: Readonly<Record<K, TextQuery>>,
  name: K
) => requiredQueryFlag(query, name).pipe(Flag.optional);
const countFlag = <const K extends string>(
  query: Readonly<Record<K, CountQuery>>,
  name: K
) => intFlag(name, query[name].description, query[name].allowZero);
const choiceFlag = <const K extends string>(
  query: Readonly<Record<K, ChoiceQuery>>,
  name: K
) => Flag.Literals(name, query[name].values).pipe(Flag.optional);

const data = Flag.String("data").pipe(
  Flag.withDescription("JSON object: inline, @file, or - for stdin")
);
const parsesAsUrl = Schema.decodeUnknownOption(Schema.URLFromString);
const httpUrl = Schema.String.check(
  Schema.isPattern(/^https?:\/\/[^/\\?#\s][^\\\s]*$/iu, {
    message: "Expected an absolute HTTP(S) URL",
  }),
  Schema.makeFilter((value) => Option.isSome(parsesAsUrl(value)), {
    message: "Expected a valid HTTP(S) URL",
  })
);
const url = Argument.String("url").pipe(
  Argument.withDescription("Page URL (or set url in --data)"),
  Argument.withSchema(httpUrl),
  Argument.optional
);
const urls = Argument.String("urls").pipe(
  Argument.withDescription("Page URLs (or set urls in --data)"),
  Argument.withSchema(httpUrl),
  Argument.variadic
);
const format = textFlag(
  "format",
  "Server result format (repeat for multiple formats)"
).pipe(Flag.atLeast(0));
const depth = intFlag("depth", "Maximum discovery depth", true);
const waitFlags = {
  wait: Flag.Boolean("wait").pipe(
    Flag.withDescription("Wait for a terminal job status"),
    Flag.withDefault(false)
  ),
  waitTimeoutMs: intFlag(
    "wait-timeout-ms",
    "Polling deadline in milliseconds (default: 120000)"
  ),
};
const defaultWaitMs = 120_000;
const jobIdArgument = (param: PathParam) =>
  Argument.String("id").pipe(
    Argument.withDescription(param.description),
    Argument.withSchema(param.schema)
  );
const paperIdArgument = (param: PathParam) =>
  textArgument("id", param.description).pipe(Argument.withSchema(param.schema));

const formatField = (values: readonly string[]) =>
  values.length > 0 ? values : undefined;

const leaf = (capability: Capability) => Arr.lastNonEmpty(capability.command);

interface JsonCapability extends StaticCapability {
  readonly body: JsonBody;
}

type BodyFields<C extends JsonCapability> = Readonly<
  Partial<Record<C["body"]["fields"][number], unknown>>
>;

const postPlan = <C extends JsonCapability>(
  capability: C,
  body: Option.Option<string>,
  candidates: BodyFields<C>
): OperationPlan => {
  const target: JsonCapability = capability;
  const fields = Object.fromEntries(
    Object.entries(candidates).filter(([, value]) => value !== undefined)
  );
  const relevant = Object.entries(target.body.aliases).filter(
    ([key]) => key in fields
  );
  return {
    method: target.method,
    path: nativePath(target),
    data: Option.getOrUndefined(body),
    fields,
    required: target.body.required,
    ...(relevant.length > 0 ? { aliases: Object.fromEntries(relevant) } : {}),
  };
};

const postWithInput = <E, R>(
  execute: Execute<E, R>,
  plan: OperationPlan
): Effect.Effect<void, E | OperationUsageError, R> =>
  plan.data === undefined
    ? Effect.andThen(
        checkRequiredInputs(plan.fields, plan.required),
        execute(plan)
      )
    : execute(plan);

const statusCommandFor = (job: JobRoutes) =>
  `crw-remote ${job.status.command.join(" ")}`;

const submitJob = <E, R>(
  execute: Execute<E, R>,
  plan: OperationPlan,
  wait: boolean,
  waitTimeoutMs: Option.Option<number>,
  job: JobRoutes
): Effect.Effect<void, E | OperationUsageError, R> => {
  if (!wait && Option.isSome(waitTimeoutMs)) {
    return Effect.fail(
      new OperationUsageError({ message: "--wait-timeout-ms requires --wait" })
    );
  }
  const statusCommand = statusCommandFor(job);
  const { page } = job;
  const result = page ?? job.status;
  return postWithInput(execute, {
    ...plan,
    statusCommand,
    wait: wait
      ? {
          pathFor: (id) => nativePath(result, { params: { id } }),
          pollPathFor:
            page === undefined
              ? undefined
              : (id) =>
                  nativePath(page, { params: { id }, query: { limit: 1 } }),
          statusCommand,
          timeoutMs: Option.getOrElse(waitTimeoutMs, () => defaultWaitMs),
        }
      : undefined,
  });
};

const jobDescription = (capability: Capability) =>
  capability.job?.page === undefined
    ? capability.description
    : `${capability.description}; --wait returns only the first v2 page`;

const getCommand = <E, R>(
  capability: StaticCapability,
  execute: Execute<E, R>
) =>
  Command.make(leaf(capability), {}, () =>
    execute({ method: capability.method, path: nativePath(capability) })
  ).pipe(Command.withDescription(capability.description));

const dataCommand = <E, R>(
  capability: JsonCapability,
  execute: Execute<E, R>
) =>
  Command.make(leaf(capability), { data }, ({ data: body }) =>
    execute({
      method: capability.method,
      path: nativePath(capability),
      data: body,
    })
  ).pipe(Command.withDescription(capability.description));

const idCommand = <E, R>(route: JobRoute, execute: Execute<E, R>) =>
  Command.make(leaf(route), { id: jobIdArgument(route.params.id) }, ({ id }) =>
    execute({
      method: route.method,
      path: nativePath(route, { params: { id } }),
    })
  ).pipe(Command.withDescription(route.description));

const pageCommand = <E, R>(page: JobPage, execute: Execute<E, R>) =>
  Command.make(
    leaf(page),
    {
      id: jobIdArgument(page.params.id),
      skip: countFlag(page.query, "skip"),
      limit: countFlag(page.query, "limit"),
    },
    ({ id, skip, limit }) =>
      execute({
        method: page.method,
        path: nativePath(page, {
          params: { id },
          query: {
            skip: Option.getOrUndefined(skip),
            limit: Option.getOrUndefined(limit),
          },
        }),
      })
  ).pipe(Command.withDescription(page.description));

const jobCommands = <E, R>(job: JobRoutes, execute: Execute<E, R>) =>
  [
    idCommand(job.status, execute),
    idCommand(job.cancel, execute),
    ...(job.errors === undefined ? [] : [idCommand(job.errors, execute)]),
    ...(job.page === undefined ? [] : [pageCommand(job.page, execute)]),
    ...(job.active === undefined ? [] : [getCommand(job.active, execute)]),
  ] as const;

const researchCommand = <E, R>(execute: Execute<E, R>) => {
  const papers = Command.make(
    leaf(research.papers),
    {
      query: queryArgument(research.papers.query, "query"),
      k: countFlag(research.papers.query, "k"),
      authors: optionalQueryFlag(research.papers.query, "authors"),
      categories: optionalQueryFlag(research.papers.query, "categories"),
      from: optionalQueryFlag(research.papers.query, "from"),
      to: optionalQueryFlag(research.papers.query, "to"),
    },
    ({ query, k, authors, categories, from, to }) =>
      execute({
        method: research.papers.method,
        path: nativePath(research.papers, {
          query: {
            query,
            k: Option.getOrUndefined(k),
            authors: Option.getOrUndefined(authors),
            categories: Option.getOrUndefined(categories),
            from: Option.getOrUndefined(from),
            to: Option.getOrUndefined(to),
          },
        }),
      })
  ).pipe(Command.withDescription(research.papers.description));

  const paper = Command.make(
    leaf(research.paper),
    {
      id: paperIdArgument(research.paper.params.id),
      query: optionalQueryFlag(research.paper.query, "query"),
      k: countFlag(research.paper.query, "k"),
    },
    ({ id, query, k }) =>
      execute({
        method: research.paper.method,
        path: nativePath(research.paper, {
          params: { id },
          query: {
            query: Option.getOrUndefined(query),
            k: Option.getOrUndefined(k),
          },
        }),
      })
  ).pipe(Command.withDescription(research.paper.description));

  const similar = Command.make(
    leaf(research.similar),
    {
      id: paperIdArgument(research.similar.params.id),
      intent: requiredQueryFlag(research.similar.query, "intent"),
      mode: choiceFlag(research.similar.query, "mode"),
      k: countFlag(research.similar.query, "k"),
    },
    ({ id, intent, mode, k }) =>
      execute({
        method: research.similar.method,
        path: nativePath(research.similar, {
          params: { id },
          query: {
            intent,
            mode: Option.getOrUndefined(mode),
            k: Option.getOrUndefined(k),
          },
        }),
      })
  ).pipe(Command.withDescription(research.similar.description));

  const github = Command.make(
    leaf(research.github),
    {
      query: queryArgument(research.github.query, "query"),
      k: countFlag(research.github.query, "k"),
    },
    ({ query, k }) =>
      execute({
        method: research.github.method,
        path: nativePath(research.github, {
          query: { query, k: Option.getOrUndefined(k) },
        }),
      })
  ).pipe(Command.withDescription(research.github.description));

  return Command.make("research").pipe(
    Command.withDescription(commandGroups.research),
    Command.withSubcommands([papers, paper, similar, github])
  );
};

export const operationCommands = <E, R>(execute: Execute<E, R>) => {
  const scrapeCommand = Command.make(
    leaf(scrape),
    {
      url,
      data: Flag.optional(data),
      format,
      renderer: Flag.Literals("renderer", scrapeRenderers).pipe(
        Flag.withDescription("Pin a renderer available on the server"),
        Flag.optional
      ),
    },
    ({ url: target, data: body, format: formats, renderer }) =>
      postWithInput(
        execute,
        postPlan(scrape, body, {
          url: Option.getOrUndefined(target),
          formats: formatField(formats),
          renderer: Option.getOrUndefined(renderer),
        })
      )
  ).pipe(Command.withDescription(scrape.description));

  const searchCommand = Command.make(
    leaf(search),
    {
      query: textArgument(
        "query",
        "Search terms (or set query in --data)"
      ).pipe(Argument.optional),
      data: Flag.optional(data),
      limit: intFlag("limit", "Maximum results per source"),
      lang: textFlag("lang", "Search language").pipe(Flag.optional),
    },
    ({ query, data: body, limit, lang }) =>
      postWithInput(
        execute,
        postPlan(search, body, {
          query: Option.getOrUndefined(query),
          limit: Option.getOrUndefined(limit),
          lang: Option.getOrUndefined(lang),
        })
      )
  ).pipe(Command.withDescription(search.description));

  const mapCommand = Command.make(
    leaf(map),
    {
      url,
      data: Flag.optional(data),
      depth,
      limit: intFlag(
        "limit",
        "Maximum URLs to discover (0 uses the server ceiling)",
        true
      ),
    },
    ({ url: target, data: body, depth: maxDepth, limit }) =>
      postWithInput(
        execute,
        postPlan(map, body, {
          url: Option.getOrUndefined(target),
          maxDepth: Option.getOrUndefined(maxDepth),
          limit: Option.getOrUndefined(limit),
        })
      )
  ).pipe(Command.withDescription(map.description));

  const crawlCommand = Command.make(
    leaf(crawl),
    {
      url,
      data: Flag.optional(data),
      depth,
      format,
      limit: intFlag("limit", "Maximum pages to crawl"),
      ...waitFlags,
    },
    ({
      url: target,
      data: body,
      depth: maxDepth,
      format: formats,
      limit,
      wait,
      waitTimeoutMs,
    }) =>
      submitJob(
        execute,
        postPlan(crawl, body, {
          url: Option.getOrUndefined(target),
          maxDepth: Option.getOrUndefined(maxDepth),
          formats: formatField(formats),
          maxPages: Option.getOrUndefined(limit),
        }),
        wait,
        waitTimeoutMs,
        crawl.job
      )
  ).pipe(
    Command.withDescription(jobDescription(crawl)),
    Command.withSubcommands(jobCommands(crawl.job, execute))
  );

  const batchCommand = Command.make(
    leaf(batch),
    {
      urls,
      data: Flag.optional(data),
      format,
      ...waitFlags,
    },
    ({ urls: targets, data: body, format: formats, wait, waitTimeoutMs }) =>
      submitJob(
        execute,
        postPlan(batch, body, {
          urls: targets.length > 0 ? targets : undefined,
          formats: formatField(formats),
        }),
        wait,
        waitTimeoutMs,
        batch.job
      )
  ).pipe(
    Command.withDescription(jobDescription(batch)),
    Command.withSubcommands(jobCommands(batch.job, execute))
  );

  const extractCommand = Command.make(
    leaf(extract),
    {
      urls,
      data: Flag.optional(data),
      prompt: textFlag("prompt", "Describe what to extract").pipe(
        Flag.optional
      ),
      ...waitFlags,
    },
    ({ urls: targets, data: body, prompt, wait, waitTimeoutMs }) =>
      submitJob(
        execute,
        postPlan(extract, body, {
          urls: targets.length > 0 ? targets : undefined,
          prompt: Option.getOrUndefined(prompt),
        }),
        wait,
        waitTimeoutMs,
        extract.job
      )
  ).pipe(
    Command.withDescription(jobDescription(extract)),
    Command.withSubcommands(jobCommands(extract.job, execute))
  );

  const parseCommand = Command.make(
    leaf(parse),
    {
      file: textArgument("file", "Path to a PDF to upload"),
      data: Flag.optional(data).pipe(
        Flag.withDescription(
          "Multipart options JSON: inline, @file, or - for stdin"
        )
      ),
    },
    ({ file, data: options }) =>
      execute({
        method: parse.method,
        path: nativePath(parse),
        file,
        data: Option.getOrUndefined(options),
      })
  ).pipe(Command.withDescription(parse.description));

  const openapiCommand = Command.make(
    leaf(openapi),
    {
      spec: Flag.Literals("spec", ["3.1", "3.0"]).pipe(
        Flag.withDescription("OpenAPI specification version"),
        Flag.withDefault("3.1")
      ),
    },
    ({ spec }) =>
      execute({
        method: openapi.method,
        path: spec === "3.0" ? openapi.variants[spec] : nativePath(openapi),
      })
  ).pipe(Command.withDescription(openapi.description));

  return [
    scrapeCommand,
    searchCommand,
    mapCommand,
    crawlCommand,
    batchCommand,
    extractCommand,
    dataCommand(enrich, execute),
    dataCommand(screen, execute),
    dataCommand(diff, execute),
    researchCommand(execute),
    getCommand(health, execute),
    getCommand(ready, execute),
    getCommand(serverCapabilities, execute),
    openapiCommand,
    parseCommand,
  ] as const;
};
