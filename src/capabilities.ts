import type { Schema } from "effect";

import { JobId } from "./jobs.js";
import { encodePaperId, PaperId } from "./paper.js";

export type HttpMethod = "DELETE" | "GET" | "POST";
export type RequiredInput = "instructions" | "query" | "url" | "urls";
export type NativePath = `/${string}`;

export interface PathParam {
  readonly description: string;
  readonly schema: Schema.String;
  readonly encode: (value: string) => string;
}

export interface TextQuery {
  readonly kind: "text";
  readonly required: boolean;
  readonly description: string;
}

export interface CountQuery {
  readonly kind: "count";
  readonly allowZero: boolean;
  readonly description: string;
}

export interface ChoiceQuery {
  readonly kind: "choice";
  readonly values: readonly [string, ...string[]];
}

export type QueryParam = ChoiceQuery | CountQuery | TextQuery;

export interface NoBody {
  readonly _tag: "None";
}

export interface JsonBody {
  readonly _tag: "Json";
  readonly fields: readonly string[];
  readonly required: readonly RequiredInput[];
  readonly aliases: Readonly<Record<string, readonly string[]>>;
}

export interface MultipartBody {
  readonly _tag: "Multipart";
  readonly file: string;
  readonly options: string;
}

export type Body = JsonBody | MultipartBody | NoBody;

export interface StaticCapability extends Capability {
  readonly params: Readonly<Record<never, PathParam>>;
}

export interface JobRoute extends Capability {
  readonly params: { readonly id: PathParam };
}

export interface JobPage extends JobRoute {
  readonly query: { readonly skip: CountQuery; readonly limit: CountQuery };
}

export interface JobRoutes {
  readonly status: JobRoute;
  readonly cancel: JobRoute;
  readonly errors?: JobRoute | undefined;
  readonly page?: JobPage | undefined;
  readonly active?: StaticCapability | undefined;
}

export interface Capability {
  readonly id: string;
  readonly command: readonly [string, ...string[]];
  readonly method: HttpMethod;
  readonly path: NativePath;
  readonly params: Readonly<Record<string, PathParam>>;
  readonly query: Readonly<Record<string, QueryParam>>;
  readonly body: Body;
  readonly variants?: Readonly<Record<string, NativePath>> | undefined;
  readonly job?: JobRoutes | undefined;
  readonly description: string;
}

const define = <const C extends Capability>(capability: C): C => capability;

const none = { _tag: "None" } as const satisfies NoBody;
const json = <
  const Fields extends readonly string[],
  const Required extends readonly RequiredInput[],
>(
  fields: Fields,
  required: Required,
  aliases: Readonly<Record<string, readonly string[]>> = {}
) => ({ _tag: "Json", fields, required, aliases }) as const;

const text = (description: string) =>
  ({ kind: "text", required: false, description }) as const;
const requiredText = (description: string) =>
  ({ kind: "text", required: true, description }) as const;
const count = (description: string, allowZero = false) =>
  ({ kind: "count", allowZero, description }) as const;
const choice = <const Values extends readonly [string, ...string[]]>(
  values: Values
) => ({ kind: "choice", values }) as const;

const jobId = {
  description: "Job ID (UUID) from submission",
  schema: JobId,
  encode: encodeURIComponent,
} as const satisfies PathParam;

const paperId = {
  description: "Paper ID (e.g. arxiv:1706.03762)",
  schema: PaperId,
  encode: encodePaperId,
} as const satisfies PathParam;

const jobLifecycle = <const Command extends string>(
  command: Command,
  base: NativePath
) => ({
  status: define({
    id: `${command}.status`,
    command: [command, "status"],
    method: "GET",
    path: `${base}/{id}`,
    params: { id: jobId },
    query: {},
    body: none,
    description: "Get native v1 job status and results",
  }),
  cancel: define({
    id: `${command}.cancel`,
    command: [command, "cancel"],
    method: "DELETE",
    path: `${base}/{id}`,
    params: { id: jobId },
    query: {},
    body: none,
    description: "Cancel a running job using the native v1 API",
  }),
});

const pagedJob = <const Command extends string>(
  command: Command,
  base: NativePath
) => ({
  errors: define({
    id: `${command}.errors`,
    command: [command, "errors"],
    method: "GET",
    path: `${base}/{id}/errors`,
    params: { id: jobId },
    query: {},
    body: none,
    description: "Get job and per-URL errors (v2 only)",
  }),
  page: define({
    id: `${command}.page`,
    command: [command, "page"],
    method: "GET",
    path: `${base}/{id}`,
    params: { id: jobId },
    query: {
      skip: count("Number of results to skip", true),
      limit: count("Maximum results on this page"),
    },
    body: none,
    description: "Get one page of job results (v2 only)",
  }),
});

export const scrapeRenderers = [
  "auto",
  "lightpanda",
  "chrome",
  "chrome_proxy",
  "playwright",
  "camoufox",
  "impersonated-http",
] as const;

export const scrape = define({
  id: "scrape",
  command: ["scrape"],
  method: "POST",
  path: "/v1/scrape",
  params: {},
  query: {},
  body: json(["url", "formats", "renderer"], ["url"]),
  description: "Fetch and process a web page",
});

export const search = define({
  id: "search",
  command: ["search"],
  method: "POST",
  path: "/v1/search",
  params: {},
  query: {},
  body: json(["query", "limit", "lang"], ["query"]),
  description: "Search the web using the server's search backend",
});

export const map = define({
  id: "map",
  command: ["map"],
  method: "POST",
  path: "/v1/map",
  params: {},
  query: {},
  body: json(["url", "maxDepth", "limit"], ["url"]),
  description: "Discover URLs on a site without returning page content",
});

export const crawlJob = {
  ...jobLifecycle("crawl", "/v1/crawl"),
  ...pagedJob("crawl", "/v2/crawl"),
  active: define({
    id: "crawl.active",
    command: ["crawl", "active"],
    method: "GET",
    path: "/v2/crawl/active",
    params: {},
    query: {},
    body: none,
    description: "List active crawl job IDs (v2 only)",
  }),
};

export const crawl = define({
  id: "crawl",
  command: ["crawl"],
  method: "POST",
  path: "/v1/crawl",
  params: {},
  query: {},
  body: json(["url", "maxDepth", "formats", "maxPages"], ["url"], {
    maxPages: ["limit", "max_pages"],
  }),
  job: crawlJob,
  description: "Submit a native v1 crawl",
});

export const batchJob = {
  ...jobLifecycle("batch", "/v1/batch/scrape"),
  ...pagedJob("batch", "/v2/batch/scrape"),
};

export const batch = define({
  id: "batch",
  command: ["batch"],
  method: "POST",
  path: "/v1/batch/scrape",
  params: {},
  query: {},
  body: json(["urls", "formats"], ["urls"]),
  job: batchJob,
  description: "Submit a native v1 batch scrape",
});

export const extractJob = jobLifecycle("extract", "/v1/extract");

export const extract = define({
  id: "extract",
  command: ["extract"],
  method: "POST",
  path: "/v1/extract",
  params: {},
  query: {},
  body: json(["urls", "prompt"], ["urls", "instructions"]),
  job: extractJob,
  description: "Submit a native v1 structured extraction job",
});

export const enrich = define({
  id: "enrich",
  command: ["enrich"],
  method: "POST",
  path: "/v1/enrich",
  params: {},
  query: {},
  body: json([], []),
  description: "Fill table cells with data from the web",
});

export const screen = define({
  id: "screen",
  command: ["screen"],
  method: "POST",
  path: "/v1/search/screen",
  params: {},
  query: {},
  body: json([], []),
  description: "Check search results against server safety rules",
});

export const diff = define({
  id: "diff",
  command: ["diff"],
  method: "POST",
  path: "/v1/change-tracking/diff",
  params: {},
  query: {},
  body: json([], []),
  description: "Compare content snapshots",
});

const k = count("Maximum results to return");

export const research = {
  papers: define({
    id: "research.papers",
    command: ["research", "papers"],
    method: "GET",
    path: "/v1/search/research/papers",
    params: {},
    query: {
      query: requiredText("Paper search query"),
      k,
      authors: text("Filter by authors"),
      categories: text("Filter by subject categories"),
      from: text("Filter by earliest publication date"),
      to: text("Filter by latest publication date"),
    },
    body: none,
    description: "Search for papers",
  }),
  paper: define({
    id: "research.paper",
    command: ["research", "paper"],
    method: "GET",
    path: "/v1/search/research/papers/{id}",
    params: { id: paperId },
    query: {
      query: text("Find passages in the paper abstract"),
      k,
    },
    body: none,
    description: "Get paper metadata or find matching passages in its abstract",
  }),
  similar: define({
    id: "research.similar",
    command: ["research", "similar"],
    method: "GET",
    path: "/v1/search/research/papers/{id}/similar",
    params: { id: paperId },
    query: {
      intent: requiredText("Purpose of the paper search"),
      mode: choice(["similar", "references", "citers"]),
      k,
    },
    body: none,
    description: "Find similar papers, references, or citing papers",
  }),
  github: define({
    id: "research.github",
    command: ["research", "github"],
    method: "GET",
    path: "/v1/search/research/github",
    params: {},
    query: {
      query: requiredText("GitHub search query"),
      k,
    },
    body: none,
    description: "Search GitHub repositories and READMEs",
  }),
};

export const commandGroups = {
  research: "Search papers, citation graphs, and GitHub",
} as const;

export const health = define({
  id: "health",
  command: ["health"],
  method: "GET",
  path: "/health",
  params: {},
  query: {},
  body: none,
  description: "Check server liveness",
});

export const ready = define({
  id: "ready",
  command: ["ready"],
  method: "GET",
  path: "/ready",
  params: {},
  query: {},
  body: none,
  description: "Check whether the server is ready",
});

export const serverCapabilities = define({
  id: "capabilities",
  command: ["capabilities"],
  method: "GET",
  path: "/v1/capabilities",
  params: {},
  query: {},
  body: none,
  description: "List this server's available features",
});

export const openapi = define({
  id: "openapi",
  command: ["openapi"],
  method: "GET",
  path: "/openapi.json",
  params: {},
  query: {},
  body: none,
  variants: { "3.0": "/openapi-3.0.json" },
  description: "Get the server's OpenAPI document",
});

export const parse = define({
  id: "parse",
  command: ["parse"],
  method: "POST",
  path: "/v2/parse",
  params: {},
  query: {},
  body: { _tag: "Multipart", file: "file", options: "options" },
  description: "Upload and parse a local PDF (v2 only)",
});

export const capabilities: readonly [Capability, ...Capability[]] = [
  scrape,
  search,
  map,
  crawl,
  crawlJob.status,
  crawlJob.cancel,
  crawlJob.errors,
  crawlJob.page,
  crawlJob.active,
  batch,
  batchJob.status,
  batchJob.cancel,
  batchJob.errors,
  batchJob.page,
  extract,
  extractJob.status,
  extractJob.cancel,
  enrich,
  screen,
  diff,
  research.papers,
  research.paper,
  research.similar,
  research.github,
  health,
  ready,
  serverCapabilities,
  openapi,
  parse,
];

type ParamValues<C extends Capability> = {
  readonly [K in keyof C["params"]]: string;
};

type QueryValues<C extends Capability> = {
  readonly [K in keyof C["query"]]?: number | string | undefined;
};

export interface PathInput<C extends Capability> {
  readonly params?: ParamValues<C> | undefined;
  readonly query?: QueryValues<C> | undefined;
}

type PathArguments<C extends Capability> = [keyof C["params"]] extends [never]
  ? [input?: PathInput<C>]
  : [input: PathInput<C> & { readonly params: ParamValues<C> }];

export const nativePath = <C extends Capability>(
  capability: C,
  ...[input]: PathArguments<C>
): string => {
  const values: Readonly<Record<string, string>> = input?.params ?? {};
  const path = capability.path.replaceAll(
    /\{(?<name>\w+)\}/gu,
    (_, name: string) =>
      capability.params[name]?.encode(values[name] ?? "") ?? ""
  );
  const query = new URLSearchParams();
  const given: Readonly<Record<string, number | string | undefined>> =
    input?.query ?? {};
  for (const name of Object.keys(capability.query)) {
    const value = given[name];
    if (value !== undefined) {
      query.set(name, String(value));
    }
  }
  const encoded = query.toString();
  return encoded ? `${path}?${encoded}` : path;
};
