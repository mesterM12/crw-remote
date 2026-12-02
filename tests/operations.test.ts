import { describe, expect, it } from "@effect/vitest";
import { Effect, Ref } from "effect";
import { CliError, Command } from "effect/cli";

import type { Capability } from "../src/capabilities.js";
import {
  capabilities,
  commandGroups,
  nativePath,
  research,
} from "../src/capabilities.js";
import type { OperationPlan, RequiredInput } from "../src/operations.js";
import {
  checkRequiredInputs,
  describeArgumentError,
  describeCommandPath,
  mergeJsonBody,
  operationCommands,
} from "../src/operations.js";
import { NodeServicesLayer as nodeServices } from "../src/platform.js";

const url = "https://example.test/docs";
const anotherUrl = "https://example.test/guide";
const id = "5d1e0c2b-7a3f-4b9e-8d6c-2f1a0e9b8c7d";

const dispatch = Effect.fnUntraced(function* (args: readonly string[]) {
  const plans = yield* Ref.make<OperationPlan[]>([]);
  const root = Command.make("test-crw");
  const commands = operationCommands((plan) =>
    Effect.gen(function* () {
      yield* root;
      yield* Ref.update(plans, (prior) => [...prior, plan]);
    })
  );
  const app = root.pipe(Command.withSubcommands(commands));
  const result = yield* Command.runWith(app, {
    version: "0.0.0",
    renderErrors: false,
  })(args).pipe(Effect.result);
  return { result, plans: yield* Ref.get(plans) };
}, Effect.provide(nodeServices));

const baseCases = [
  { args: ["health"], plan: { method: "GET", path: "/health" } },
  { args: ["ready"], plan: { method: "GET", path: "/ready" } },
  { args: ["capabilities"], plan: { method: "GET", path: "/v1/capabilities" } },
  { args: ["openapi"], plan: { method: "GET", path: "/openapi.json" } },
  {
    args: ["openapi", "--spec", "3.0"],
    plan: { method: "GET", path: "/openapi-3.0.json" },
  },
  {
    args: [
      "scrape",
      url,
      "--data",
      '{"url":"https://ignored.test","formats":["links"],"renderer":"auto"}',
      "--format",
      "markdown",
      "--format",
      "html",
      "--renderer",
      "chrome",
    ],
    plan: {
      method: "POST",
      path: "/v1/scrape",
      data: '{"url":"https://ignored.test","formats":["links"],"renderer":"auto"}',
      fields: { url, formats: ["markdown", "html"], renderer: "chrome" },
      required: ["url"],
    },
  },
  {
    args: ["search", "remote client", "--limit", "3", "--lang", "en"],
    plan: {
      method: "POST",
      path: "/v1/search",
      data: undefined,
      fields: { query: "remote client", limit: 3, lang: "en" },
      required: ["query"],
    },
  },
  {
    args: ["map", url, "--depth", "0", "--limit", "0"],
    plan: {
      method: "POST",
      path: "/v1/map",
      data: undefined,
      fields: { url, maxDepth: 0, limit: 0 },
      required: ["url"],
    },
  },
  {
    args: ["crawl", "--data", "@crawl.json", "--depth", "2", "--limit", "4"],
    plan: {
      method: "POST",
      path: "/v1/crawl",
      data: "@crawl.json",
      fields: { maxDepth: 2, maxPages: 4 },
      required: ["url"],
      aliases: { maxPages: ["limit", "max_pages"] },
      statusCommand: "crw-remote crawl status",
      wait: undefined,
    },
  },
  {
    args: ["batch", url, anotherUrl, "--format", "markdown"],
    plan: {
      method: "POST",
      path: "/v1/batch/scrape",
      data: undefined,
      fields: { urls: [url, anotherUrl], formats: ["markdown"] },
      required: ["urls"],
      statusCommand: "crw-remote batch status",
      wait: undefined,
    },
  },
  {
    args: ["extract", url, "--prompt", "Find the title"],
    plan: {
      method: "POST",
      path: "/v1/extract",
      data: undefined,
      fields: { urls: [url], prompt: "Find the title" },
      required: ["urls", "instructions"],
      statusCommand: "crw-remote extract status",
      wait: undefined,
    },
  },
  {
    args: ["enrich", "--data", "-"],
    plan: { method: "POST", path: "/v1/enrich", data: "-" },
  },
  {
    args: ["screen", "--data", "@results.json"],
    plan: { method: "POST", path: "/v1/search/screen", data: "@results.json" },
  },
  {
    args: ["diff", "--data", '{"current":{"markdown":"test"}}'],
    plan: {
      method: "POST",
      path: "/v1/change-tracking/diff",
      data: '{"current":{"markdown":"test"}}',
    },
  },
  {
    args: ["parse", "a paper.pdf", "--data", "@options.json"],
    plan: {
      method: "POST",
      path: "/v2/parse",
      file: "a paper.pdf",
      data: "@options.json",
    },
  },
  {
    args: ["crawl", url, "--depth", "1"],
    plan: {
      method: "POST",
      path: "/v1/crawl",
      data: undefined,
      fields: { url, maxDepth: 1 },
      required: ["url"],
      statusCommand: "crw-remote crawl status",
      wait: undefined,
    },
  },
  {
    args: ["crawl", "active"],
    plan: { method: "GET", path: "/v2/crawl/active" },
  },
  {
    args: ["crawl", "page", id],
    plan: { method: "GET", path: `/v2/crawl/${id}` },
  },
  {
    args: ["batch", "page", id, "--skip", "0", "--limit", "8"],
    plan: { method: "GET", path: `/v2/batch/scrape/${id}?skip=0&limit=8` },
  },
  {
    args: [
      "research",
      "papers",
      "rust & web",
      "--k",
      "16",
      "--categories",
      "cs.IR,cs.AI",
      "--from",
      "2024-01-01",
    ],
    plan: {
      method: "GET",
      path: "/v1/search/research/papers?query=rust+%26+web&k=16&categories=cs.IR%2Ccs.AI&from=2024-01-01",
    },
  },
  {
    args: ["research", "paper", "arxiv:1706.03762"],
    plan: {
      method: "GET",
      path: "/v1/search/research/papers/arxiv%3A1706.03762",
    },
  },
  {
    args: ["research", "paper", "doi:10.1234/example", "--query", "results?"],
    plan: {
      method: "GET",
      path: "/v1/search/research/papers/doi%3A10.1234%2Fexample?query=results%3F",
    },
  },
  {
    args: [
      "research",
      "similar",
      "arxiv:1706.03762",
      "--intent",
      "related work",
      "--mode",
      "references",
      "--k",
      "7",
    ],
    plan: {
      method: "GET",
      path: "/v1/search/research/papers/arxiv%3A1706.03762/similar?intent=related+work&mode=references&k=7",
    },
  },
  {
    args: ["research", "github", "topic:typescript"],
    plan: {
      method: "GET",
      path: "/v1/search/research/github?query=topic%3Atypescript",
    },
  },
] as const;

const lifecycleCases = [
  {
    command: "crawl",
    v1: "/v1/crawl",
    poll: "/v2/crawl",
    paged: true,
    options: [],
  },
  {
    command: "batch",
    v1: "/v1/batch/scrape",
    poll: "/v2/batch/scrape",
    paged: true,
    options: [],
  },
  {
    command: "extract",
    v1: "/v1/extract",
    poll: "/v1/extract",
    paged: false,
    options: ["--prompt", "Find the title"],
  },
] as const;

describe("named operation dispatch", () => {
  it.effect.each(baseCases)(
    "maps $args to one request plan",
    ({ args, plan }) =>
      Effect.gen(function* () {
        const { result, plans } = yield* dispatch(args);
        expect(result._tag).toBe("Success");
        expect(plans).toStrictEqual([plan]);
      })
  );

  it.effect.each(lifecycleCases)(
    "uses v1 for $command status and cancellation",
    ({ command, v1 }) =>
      Effect.gen(function* () {
        const status = yield* dispatch([command, "status", id]);
        const cancel = yield* dispatch([command, "cancel", id]);
        expect(status.result._tag).toBe("Success");
        expect(status.plans).toStrictEqual([
          { method: "GET", path: `${v1}/${id}` },
        ]);
        expect(cancel.result._tag).toBe("Success");
        expect(cancel.plans).toStrictEqual([
          { method: "DELETE", path: `${v1}/${id}` },
        ]);
      })
  );

  it.effect.each(lifecycleCases)(
    "uses only the first status page for $command --wait",
    ({ command, v1, poll, paged, options }) =>
      Effect.gen(function* () {
        const { result, plans } = yield* dispatch([
          command,
          url,
          ...options,
          "--wait",
          "--wait-timeout-ms",
          "5000",
        ]);
        expect(result._tag).toBe("Success");
        expect(plans).toHaveLength(1);
        expect(plans[0]).toMatchObject({
          method: "POST",
          path: v1,
          statusCommand: `crw-remote ${command} status`,
          wait: {
            statusCommand: `crw-remote ${command} status`,
            timeoutMs: 5000,
          },
        });
        expect(plans[0]?.wait?.pathFor(id)).toBe(`${poll}/${id}`);
        expect(plans[0]?.wait?.pollPathFor?.(id)).toBe(
          paged ? `${poll}/${id}?limit=1` : undefined
        );
      })
  );

  it.effect("uses the default wait deadline when none is set", () =>
    Effect.gen(function* () {
      const { result, plans } = yield* dispatch(["crawl", url, "--wait"]);
      expect(result._tag).toBe("Success");
      expect(plans[0]?.wait?.timeoutMs).toBe(120_000);
    })
  );

  it.effect.each([
    { command: "crawl", v2: "/v2/crawl" },
    { command: "batch", v2: "/v2/batch/scrape" },
  ])("uses v2 for $command error details", ({ command, v2 }) =>
    Effect.gen(function* () {
      const { result, plans } = yield* dispatch([command, "errors", id]);
      expect(result._tag).toBe("Success");
      expect(plans).toStrictEqual([
        { method: "GET", path: `${v2}/${id}/errors` },
      ]);
    })
  );

  it.effect.each(
    [
      ["crawl"],
      ["search", "--limit", "3"],
      ["crawl", url, "--wait-timeout-ms", "5000"],
      ["batch", url, "--wait", "--wait-timeout-ms", "0"],
      ["extract", "page", id],
      ["batch", "active"],
      ["batch", url, "file:///invalid"],
      ["scrape", "https://"],
      ["scrape", "https://:443"],
      ["scrape", url, "--renderer", "unknown"],
      ["map", "/docs"],
      ["crawl", "cancel", "../private"],
      ["crawl", "status", "active"],
      ["crawl", "status", "mock-job-123"],
      ["batch", "errors", "x".repeat(129)],
      ["extract", "cancel", `${id}/errors`],
      ["extract", url],
      ["extract", url, "--prompt", " "],
      ["batch", "--format", "markdown"],
      ["search", " "],
      ["crawl", "page", id, "--skip", "-1"],
      ["research", "similar", "arxiv:1706.03762"],
      ["research", "paper", ".."],
      ["parse"],
      ["enrich"],
    ].map((args) => ({ args }))
  )("rejects $args before executing", ({ args }) =>
    Effect.gen(function* () {
      const { result, plans } = yield* dispatch(args);
      expect(result._tag).toBe("Failure");
      expect(plans).toStrictEqual([]);
    })
  );
});

describe("JSON body merging", () => {
  it("lets a flag replace its server alias in --data", () => {
    expect(
      mergeJsonBody(
        { url, limit: 100, max_pages: 50, maxDepth: 3 },
        {
          fields: { maxPages: 4 },
          aliases: { maxPages: ["limit", "max_pages"] },
        }
      )
    ).toStrictEqual({ url, maxDepth: 3, maxPages: 4 });
  });

  it("keeps --data aliases when the flag is not set", () => {
    expect(
      mergeJsonBody(
        { url, limit: 100 },
        { fields: { maxDepth: 1 }, aliases: { maxPages: ["limit"] } }
      )
    ).toStrictEqual({ url, limit: 100, maxDepth: 1 });
  });

  it("lets a flag replace the same key and ignores non-object data", () => {
    expect(
      mergeJsonBody({ query: "old", limit: 9 }, { fields: { query: "new" } })
    ).toStrictEqual({ query: "new", limit: 9 });
    expect(mergeJsonBody(undefined, { fields: { url } })).toStrictEqual({
      url,
    });
  });

  it.effect("sends crawl --limit as the only page-limit spelling", () =>
    Effect.gen(function* () {
      const { plans } = yield* dispatch([
        "crawl",
        "--data",
        "{}",
        "--limit",
        "4",
      ]);
      expect(plans).toHaveLength(1);
      expect(mergeJsonBody({ url, limit: 100 }, { ...plans[0] })).toStrictEqual(
        {
          url,
          maxPages: 4,
        }
      );
    })
  );
});

type AnyCommand = ReturnType<typeof operationCommands>[number];
interface Node {
  readonly name: string;
  readonly description: string | undefined;
  readonly subcommands: readonly { readonly commands: readonly Node[] }[];
}

const inventory = (nodes: readonly Node[], prefix = ""): string[] =>
  nodes.flatMap((node) => {
    const path = prefix ? `${prefix} ${node.name}` : node.name;
    return [
      path,
      ...inventory(
        node.subcommands.flatMap((group) => group.commands),
        path
      ),
    ];
  });

const commandPath = (args: readonly string[]): string => {
  let nodes: readonly Node[] = operationCommands(() => Effect.void);
  const path: string[] = [];
  for (const arg of args) {
    const next = nodes.find((node) => node.name === arg);
    if (next === undefined) {
      break;
    }
    path.push(next.name);
    nodes = next.subcommands.flatMap((group) => group.commands);
  }
  return path.join(" ");
};

const routes = [
  "scrape",
  "search",
  "map",
  "crawl",
  "crawl status",
  "crawl cancel",
  "crawl errors",
  "crawl page",
  "crawl active",
  "batch",
  "batch status",
  "batch cancel",
  "batch errors",
  "batch page",
  "extract",
  "extract status",
  "extract cancel",
  "enrich",
  "screen",
  "diff",
  "research",
  "research papers",
  "research paper",
  "research similar",
  "research github",
  "health",
  "ready",
  "capabilities",
  "openapi",
  "parse",
] as const;
const groups = new Set(["research"]);

describe("route inventory", () => {
  it("lists exactly the expected routes", () => {
    const commands: readonly AnyCommand[] = operationCommands(
      () => Effect.void
    );
    expect(inventory(commands).toSorted()).toStrictEqual(
      [...routes].toSorted()
    );
  });

  it("covers every runnable route with a successful dispatch case", () => {
    const covered = new Set([
      ...baseCases.map(({ args }) => commandPath(args)),
      ...lifecycleCases.flatMap(({ command }) => [
        command,
        `${command} status`,
        `${command} cancel`,
      ]),
      "crawl errors",
      "batch errors",
    ]);
    const missing = routes.filter(
      (route) => !groups.has(route) && !covered.has(route)
    );
    expect(missing).toStrictEqual([]);
  });
});

const escapeRegExp = (text: string) =>
  text.replaceAll(/[$()*+.?[\\\]^|{}]/gu, String.raw`\$&`);

const matchesTemplate = (template: string, path: string) =>
  new RegExp(
    `^${template
      .split(/\{\w+\}/u)
      .map(escapeRegExp)
      .join("[^/?]+")}$`,
    "u"
  ).test(path);

const acceptsPlan = (capability: Capability, plan: OperationPlan) => {
  const [path = "", query = ""] = plan.path.split("?");
  const templates = [
    capability.path,
    ...Object.values(capability.variants ?? {}),
  ];
  return (
    plan.method === capability.method &&
    templates.some((template) => matchesTemplate(template, path)) &&
    [...new URLSearchParams(query).keys()].every((key) =>
      Object.hasOwn(capability.query, key)
    )
  );
};

const findCommand = (path: readonly string[]): Node | undefined => {
  let nodes: readonly Node[] = operationCommands(() => Effect.void);
  let found: Node | undefined;
  for (const name of path) {
    found = nodes.find((node) => node.name === name);
    nodes = found?.subcommands.flatMap((group) => group.commands) ?? [];
  }
  return found;
};

describe("capability model", () => {
  it("maps every runnable command to exactly one capability and back", () => {
    const commandPaths = capabilities.map(({ command }) => command.join(" "));
    expect(new Set(commandPaths).size).toBe(capabilities.length);
    expect(new Set(capabilities.map((capability) => capability.id)).size).toBe(
      capabilities.length
    );
    expect(
      [...commandPaths, ...Object.keys(commandGroups)].toSorted()
    ).toStrictEqual(inventory(operationCommands(() => Effect.void)).toSorted());
  });

  it("takes command descriptions from the model", () => {
    for (const capability of capabilities) {
      const description = findCommand(capability.command)?.description ?? "";
      expect(
        description.slice(0, capability.description.length),
        capability.id
      ).toBe(capability.description);
    }
    expect(findCommand(["research"])?.description).toBe(commandGroups.research);
  });

  it("declares every path template parameter", () => {
    for (const capability of capabilities) {
      const names = [...capability.path.matchAll(/\{(?<name>\w+)\}/gu)].map(
        (match) => match.groups?.["name"]
      );
      expect(names.toSorted(), capability.id).toStrictEqual(
        Object.keys(capability.params).toSorted()
      );
    }
  });

  it.effect("dispatches every capability to its method and native path", () =>
    Effect.gen(function* () {
      const invocations: readonly (readonly string[])[] = [
        ...baseCases.map(({ args }) => args),
        ...lifecycleCases.flatMap(({ command }) => [
          [command, "status", id],
          [command, "cancel", id],
        ]),
        ["crawl", "errors", id],
        ["batch", "errors", id],
      ];
      const seen = new Map<string, OperationPlan[]>();
      for (const args of invocations) {
        const { plans } = yield* dispatch(args);
        const key = commandPath(args);
        seen.set(key, [...(seen.get(key) ?? []), ...plans]);
      }
      for (const capability of capabilities) {
        const plans = seen.get(capability.command.join(" ")) ?? [];
        expect(plans.length, capability.id).toBeGreaterThan(0);
        expect(
          plans.filter((plan) => !acceptsPlan(capability, plan)),
          capability.id
        ).toStrictEqual([]);
      }
    })
  );

  it("encodes path parameters and orders query values as modelled", () => {
    expect(
      nativePath(research.paper, {
        params: { id: "doi:10.1234/x y" },
        query: { k: 2, query: "a&b" },
      })
    ).toBe("/v1/search/research/papers/doi%3A10.1234%2Fx%20y?query=a%26b&k=2");
    expect(nativePath(research.github, { query: { query: undefined } })).toBe(
      "/v1/search/research/github"
    );
  });
});

describe("required inputs after merging --data", () => {
  it.effect.each([
    { required: ["url"], body: { url } },
    { required: ["query"], body: { query: "remote client" } },
    { required: ["urls"], body: { urls: [url] } },
    { required: ["urls", "instructions"], body: { urls: [url], prompt: "x" } },
    {
      required: ["urls", "instructions"],
      body: { urls: [url], prompt: " ", schema: { type: "object" } },
    },
    {
      required: ["url"],
      body: mergeJsonBody({ url, limit: 2 }, { fields: { maxDepth: 1 } }),
    },
  ] satisfies { required: RequiredInput[]; body: unknown }[])(
    "accepts $body for $required",
    ({ required, body }) => checkRequiredInputs(body, required)
  );

  const secret = "synthetic-body-secret";

  it.effect.each([
    { required: ["url"], body: {}, message: "Provide url" },
    { required: ["url"], body: { url: " " }, message: "Provide url" },
    { required: ["url"], body: { url: 7 }, message: "Provide url" },
    { required: ["url"], body: { link: secret }, message: "Provide url" },
    { required: ["query"], body: { query: "" }, message: "Provide query" },
    { required: ["urls"], body: { urls: [] }, message: "Provide urls" },
    { required: ["urls"], body: { urls: secret }, message: "Provide urls" },
    {
      required: ["urls", "instructions"],
      body: { urls: [url] },
      message: "Provide --prompt",
    },
    {
      required: ["urls", "instructions"],
      body: { urls: [url], prompt: " ", schema: null },
      message: "Provide --prompt",
    },
    {
      required: ["urls", "instructions"],
      body: { prompt: secret },
      message: "Provide urls",
    },
    {
      required: ["url"],
      body: mergeJsonBody({ limit: 2, note: secret }, { fields: {} }),
      message: "Provide url",
    },
  ] satisfies { required: RequiredInput[]; body: unknown; message: string }[])(
    "rejects $body for $required without echoing it",
    ({ required, body, message }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(checkRequiredInputs(body, required));
        expect(error._tag).toBe("OperationUsageError");
        expect(error.message).toContain(message);
        expect(error.message).not.toContain(secret);
      })
  );
});

describe("argument diagnostics", () => {
  const secret = "synthetic-arg-secret";

  const diagnostics = Effect.fnUntraced(function* (args: readonly string[]) {
    const { result, plans } = yield* dispatch(args);
    if (result._tag !== "Failure" || !CliError.isCliError(result.failure)) {
      return expect.unreachable("expected an argument error");
    }
    const error = result.failure;
    const errors = error._tag === "ShowHelp" ? error.errors : [error];
    const path = error._tag === "ShowHelp" ? error.commandPath : [];
    return {
      lines: errors.map(describeArgumentError),
      path: describeCommandPath(path),
      plans,
    };
  });

  it.effect.each([
    { args: [secret], expected: "Unknown subcommand" },
    { args: ["research", secret], expected: "Unknown subcommand" },
    { args: ["scrape", url, `--${secret}`], expected: "Unrecognized flag" },
    { args: ["scrape", url, `--${secret}=x`], expected: "Unrecognized flag" },
    {
      args: ["scrape", url, `--bogus=${secret}`],
      expected: "Unrecognized flag",
    },
    { args: ["scrape", url, secret], expected: "Unexpected extra argument" },
    {
      args: ["scrape", `file:///page.invalid/?key=${secret}`],
      expected: "Invalid value for argument <url>",
    },
    {
      args: ["map", url, "--limit", secret],
      expected: "Invalid value for flag --limit",
    },
    {
      args: ["crawl", "status", secret],
      expected: "Invalid value for argument <id>",
    },
    { args: ["crawl", "page", id, "--skip", secret], expected: "--skip" },
  ])("reports $expected without echoing input", ({ args, expected }) =>
    Effect.gen(function* () {
      const { lines, path, plans } = yield* diagnostics(args);
      expect(plans).toStrictEqual([]);
      expect(lines.join("\n")).toContain(expected);
      expect([...lines, path].join("\n")).not.toContain(secret);
    })
  );

  it.effect.each([
    { args: ["scrapx"], suggestion: "scrape", typo: "scrapx" },
    { args: ["research", "githbu", "x"], suggestion: "github", typo: "githbu" },
    {
      args: ["scrape", url, "--formt", "markdown"],
      suggestion: "--format",
      typo: "formt",
    },
  ])(
    "suggests $suggestion without echoing $typo",
    ({ args, suggestion, typo }) =>
      Effect.gen(function* () {
        const { lines, plans } = yield* diagnostics(args);
        expect(plans).toStrictEqual([]);
        expect(lines.join("\n")).toContain(`did you mean ${suggestion}?`);
        expect(lines.join("\n")).not.toContain(typo);
      })
  );

  it.effect("names only recognized commands in the help path", () =>
    Effect.gen(function* () {
      const { path, plans } = yield* diagnostics([
        "crawl",
        "page",
        id,
        "--skip",
        "-1",
      ]);
      expect(plans).toStrictEqual([]);
      expect(path).toBe("test-crw crawl page");
    })
  );

  it.each([
    new CliError.UnknownSubcommand({
      subcommand: secret,
      parent: ["crw-remote"],
      suggestions: [`${secret} x`, "--a\u001B[31m"],
    }),
    new CliError.UnrecognizedOption({ option: `--${secret}`, suggestions: [] }),
    new CliError.UnexpectedArgument({ arguments: [secret, secret] }),
    new CliError.InvalidValue({
      option: `${secret} value`,
      value: secret,
      expected: secret,
      kind: "flag",
    }),
    new CliError.MissingArgument({ argument: `<${secret}>` }),
    new CliError.MissingOption({ option: `${secret}=` }),
    new CliError.DuplicateOption({
      option: secret,
      parentCommand: secret,
      childCommand: secret,
    }),
    new CliError.ValidationError({ message: secret }),
    new CliError.UserError({ cause: new Error(secret), userMessage: secret }),
    new CliError.ShowHelp({ commandPath: [secret], errors: [] }),
  ])("never echoes user text from $_tag", (error) => {
    expect(describeArgumentError(error)).not.toContain(secret);
  });

  it("falls back to the program name for an unexpected help path", () => {
    expect(describeCommandPath(["crw-remote", "crawl"])).toBe(
      "crw-remote crawl"
    );
    expect(describeCommandPath(["crw-remote", `${secret} x`])).toBe(
      "crw-remote"
    );
    expect(describeCommandPath([])).toBe("crw-remote");
  });
});
