import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { beforeAll, describe, expect, it as base } from "vitest";

interface Request {
  readonly authorization: string | undefined;
  readonly body: Buffer;
  readonly contentType: string | undefined;
  readonly route: string;
}

interface Reply {
  readonly body: string;
  readonly status: number;
}

interface CliResult {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;
}

const repo = fileURLToPath(new URL("../", import.meta.url));
const entry = path.join(repo, "dist", "cli.js");
const key = "synthetic-crw-test-key";
const pageUrl = "https://page.invalid/docs";
const otherUrl = "https://page.invalid/guide";
const jobId = "5f0c2a8e-3b1d-4c6f-9a7e-1d2b3c4d5e6f";
const exec = promisify(execFile);

const json = (body: unknown, status = 200): Reply => ({
  body: JSON.stringify(body),
  status,
});

const parsed = (request: Request | undefined): unknown =>
  JSON.parse(request?.body.toString() ?? "null");

const exists = async (file: string) => {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
};

const serve = (routes: Map<string, Reply[]>, requests: Request[]) =>
  createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const route = `${request.method} ${request.url}`;
      requests.push({
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks),
        contentType: request.headers["content-type"],
        route,
      });
      const queue = routes.get(route);
      const reply =
        (queue !== undefined && queue.length > 1
          ? queue.shift()
          : queue?.[0]) ??
        json({ error: `Unexpected ${route}`, success: false }, 404);
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(reply.body);
    });
  });

const runCli = async (
  dir: string,
  apiUrl: string,
  args: string[],
  input?: string,
  env?: Readonly<Record<string, string>>
): Promise<CliResult> => {
  const result = exec(process.execPath, [entry, ...args], {
    cwd: dir,
    env: env ?? {
      CRW_API_KEY: key,
      CRW_API_URL: apiUrl,
      HOME: dir,
      USERPROFILE: dir,
      XDG_CONFIG_HOME: dir,
    },
    killSignal: "SIGKILL",
    timeout: 6000,
  });
  result.child.stdin?.end(input);
  try {
    return { ...(await result), code: 0 };
  } catch (error) {
    const failure = error as Partial<CliResult>;
    if (
      typeof failure.code !== "number" ||
      failure.stderr === undefined ||
      failure.stdout === undefined
    ) {
      throw error;
    }
    return {
      code: failure.code,
      stderr: failure.stderr,
      stdout: failure.stdout,
    };
  }
};

interface Fixture {
  readonly baseUrl: string;
  readonly cli: (args: string[], stdin?: string) => Promise<CliResult>;
  readonly cliWithEnv: (
    env: Readonly<Record<string, string>>,
    args: string[]
  ) => Promise<CliResult>;
  readonly dir: string;
  readonly requests: Request[];
  readonly respond: (route: string, ...replies: Reply[]) => void;
  readonly routes: () => string[];
}

const it = base.extend<{ api: Fixture }>({
  api: async ({ onTestFinished }, use) => {
    const dir = await mkdtemp(path.join(tmpdir(), "crw-remote-e2e-"));
    const requests: Request[] = [];
    const routes = new Map<string, Reply[]>();
    const server = serve(routes, requests);
    onTestFinished(async () => {
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
      await rm(dir, { force: true, recursive: true });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected an HTTP server on loopback");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    await use({
      baseUrl,
      cli: (args, input) => runCli(dir, baseUrl, args, input),
      cliWithEnv: (env, args) => runCli(dir, baseUrl, args, undefined, env),
      dir,
      requests,
      respond: (route, ...replies) => {
        routes.set(route, replies);
      },
      routes: () => requests.map(({ route }) => route),
    });
  },
});

const submissions: Record<string, Record<string, unknown>> = {
  "/v1/batch/scrape": { invalidUrls: [] },
  "/v1/crawl": {},
  "/v1/extract": { status: "processing", urls: 1 },
};

const submitted = (v1Base: string) =>
  json({ id: jobId, success: true, ...submissions[v1Base] });

const v2Page = (
  api: Fixture,
  v2Base: string,
  status: string,
  data: unknown[],
  next: number | null = null
) => ({
  blocked: 0,
  completed: data.length,
  creditsUsed: data.length,
  data,
  expiresAt: "2026-12-03T00:00:00Z",
  next:
    next === null && status !== "scraping"
      ? null
      : `${api.baseUrl}${v2Base}/${jobId}?skip=${next ?? data.length}`,
  status,
  success: status !== "failed",
  total: data.length,
});

const document = (url: string, markdown: string) => ({
  markdown,
  metadata: { sourceURL: url, statusCode: 200 },
});

const secret = "synthetic-arg-secret";

const savedKey = "synthetic-saved-test-key";

const writeClientFile = async (dir: string, apiUrl: string) => {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "config.toml"),
    `[client]\napi_url = "${apiUrl}"\napi_key = "${savedKey}"\n`,
    { mode: 0o600 }
  );
};

describe("crw-remote CLI", () => {
  beforeAll(async () => {
    try {
      await exec("pnpm", ["build"], { cwd: repo, timeout: 25_000 });
    } catch (error) {
      const { stdout, stderr } = error as Partial<CliResult>;
      throw new Error(
        `Could not compile the CLI:\n${stdout ?? ""}${stderr ?? ""}`,
        {
          cause: error,
        }
      );
    }
  }, 30_000);

  it("scrapes a URL and prints only the selected text field", async ({
    api,
  }) => {
    api.respond(
      "POST /v1/scrape",
      json({ data: document(pageUrl, "# Fixture"), success: true })
    );

    const result = await api.cli([
      "scrape",
      pageUrl,
      "--text",
      "data.markdown",
    ]);

    expect(result).toStrictEqual({
      code: 0,
      stderr: "",
      stdout: "# Fixture\n",
    });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.authorization).toBe(`Bearer ${key}`);
    expect(parsed(api.requests[0])).toMatchObject({ url: pageUrl });
  });

  it("uses native search and preserves the response envelope", async ({
    api,
  }) => {
    const reply = {
      data: {
        results: [
          {
            description: "Docs",
            position: 1,
            snippet: "Docs",
            title: "Fixture docs",
            url: pageUrl,
          },
        ],
      },
      success: true,
    };
    api.respond("POST /v1/search", json(reply));

    const result = await api.cli([
      "search",
      "fixture docs",
      "--limit",
      "2",
      "--lang",
      "en",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toStrictEqual(reply);
    expect(parsed(api.requests[0])).toStrictEqual({
      lang: "en",
      limit: 2,
      query: "fixture docs",
    });
  });

  it("returns the crawl submission without polling unless --wait is set", async ({
    api,
  }) => {
    const reply = submitted("/v1/crawl");
    api.respond("POST /v1/crawl", reply);

    const result = await api.cli([
      "crawl",
      pageUrl,
      "--depth",
      "1",
      "--limit",
      "3",
    ]);

    expect(result).toStrictEqual({ code: 0, stderr: "", stdout: reply.body });
    expect(api.routes()).toStrictEqual(["POST /v1/crawl"]);
    expect(parsed(api.requests[0])).toStrictEqual({
      maxDepth: 1,
      maxPages: 3,
      url: pageUrl,
    });
  });

  it("a crawl --limit flag replaces every page-limit alias in --data", async ({
    api,
  }) => {
    api.respond("POST /v1/crawl", submitted("/v1/crawl"));

    const result = await api.cli([
      "crawl",
      "--data",
      JSON.stringify({ limit: 50, max_pages: 40, maxPages: 30, url: pageUrl }),
      "--limit",
      "3",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(parsed(api.requests[0])).toStrictEqual({
      maxPages: 3,
      url: pageUrl,
    });
  });

  it("submits a batch of URLs and an extraction with a prompt", async ({
    api,
  }) => {
    api.respond("POST /v1/batch/scrape", submitted("/v1/batch/scrape"));
    api.respond("POST /v1/extract", submitted("/v1/extract"));

    const batch = await api.cli([
      "batch",
      pageUrl,
      otherUrl,
      "--format",
      "markdown",
    ]);
    const extract = await api.cli([
      "extract",
      pageUrl,
      "--prompt",
      "Find the title",
    ]);

    expect(batch.code, batch.stderr).toBe(0);
    expect(extract.code, extract.stderr).toBe(0);
    expect(JSON.parse(batch.stdout)).toMatchObject({
      id: jobId,
      success: true,
    });
    expect(api.routes()).toStrictEqual([
      "POST /v1/batch/scrape",
      "POST /v1/extract",
    ]);
    expect(api.requests.map((request) => parsed(request))).toStrictEqual([
      { formats: ["markdown"], urls: [pageUrl, otherUrl] },
      { prompt: "Find the title", urls: [pageUrl] },
    ]);
  });

  it("reads one v2 page and does not follow the absolute next URL", async ({
    api,
  }) => {
    const route = `GET /v2/batch/scrape/${jobId}?skip=1&limit=1`;
    const page = v2Page(
      api,
      "/v2/batch/scrape",
      "completed",
      [document(otherUrl, "Second")],
      2
    );
    api.respond(route, json(page));

    const result = await api.cli([
      "batch",
      "page",
      jobId,
      "--skip",
      "1",
      "--limit",
      "1",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toStrictEqual(page);
    expect(api.routes()).toStrictEqual([route]);
  });

  it("routes job status, cancel, and errors to native v1 and v2 paths", async ({
    api,
  }) => {
    api.respond(
      `GET /v1/crawl/${jobId}`,
      json({
        blocked: 0,
        completed: 0,
        data: [],
        status: "scraping",
        success: true,
        total: 1,
      })
    );
    api.respond(
      `DELETE /v1/batch/scrape/${jobId}`,
      json({ message: `Crawl job ${jobId} cancelled`, success: true })
    );
    api.respond(
      `GET /v2/crawl/${jobId}/errors`,
      json({ errors: [], robotsBlocked: [], success: true })
    );

    const results = [
      await api.cli(["crawl", "status", jobId]),
      await api.cli(["batch", "cancel", jobId]),
      await api.cli(["crawl", "errors", jobId]),
    ];

    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
    }
    expect(api.routes()).toStrictEqual([
      `GET /v1/crawl/${jobId}`,
      `DELETE /v1/batch/scrape/${jobId}`,
      `GET /v2/crawl/${jobId}/errors`,
    ]);
  });

  it("reads a named request from a JSON file", async ({ api }) => {
    const body = { formats: ["markdown"], renderJs: true, url: pageUrl };
    await writeFile(path.join(api.dir, "request.json"), JSON.stringify(body));
    api.respond("POST /v1/scrape", json({ data: {}, success: true }));

    const result = await api.cli(["scrape", "--data", "@request.json"]);

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toStrictEqual({
      data: {},
      success: true,
    });
    expect(parsed(api.requests[0])).toStrictEqual(body);
  });

  it("sends stdin as a raw API body without wrapping a JSON array", async ({
    api,
  }) => {
    api.respond("POST /v2/custom?mode=fixture", json({ accepted: true }));

    const result = await api.cli(
      ["api", "POST", "/v2/custom?mode=fixture", "--data", "-"],
      '["one",{"count":2},null]'
    );

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toStrictEqual({ accepted: true });
    expect(parsed(api.requests[0])).toStrictEqual(["one", { count: 2 }, null]);
  });

  it("passes a raw API success:false body through with exit 0", async ({
    api,
  }) => {
    const reply = json({ error: "Not enabled", success: false });
    api.respond("GET /v1/custom", reply);

    const result = await api.cli(["api", "GET", "/v1/custom"]);

    expect(result).toStrictEqual({ code: 0, stderr: "", stdout: reply.body });
  });

  it("rejects malformed --data JSON with exit 1 before a request", async ({
    api,
  }) => {
    const result = await api.cli(["scrape", "--data", '{"url":']);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Expected a JSON object in --data");
    expect(api.requests).toStrictEqual([]);
  });

  it.for([
    { args: ["scrape"], message: "Provide url" },
    { args: ["scrape", "--bogus"], message: "" },
    { args: ["scrape", "ftp://page.invalid/docs"], message: "" },
    {
      args: ["crawl", pageUrl, "--wait-timeout-ms", "1000"],
      message: "--wait",
    },
    { args: ["crawl", "status", "../etc"], message: "" },
    { args: ["scrape", pageUrl, "--decode", "data.screenshot"], message: "" },
    { args: ["scrape", pageUrl, "--timeout", "0"], message: "" },
    { args: ["--log-level", "debug", "health"], message: "" },
  ])(
    "rejects invalid usage of $args with exit 2 and no output or request",
    async ({ args, message }, { api }) => {
      const result = await api.cli(args);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^crw-remote: /u);
      expect(result.stderr).toContain(message);
      expect(api.requests).toStrictEqual([]);
    }
  );

  it.for([
    ["scrape", `file:///page.invalid/?key=${secret}`],
    ["scrape", `--bogus=${secret}`],
    ["scrape", pageUrl, secret],
  ])(
    "does not echo rejected argument values from %j",
    async (args, { api }) => {
      const result = await api.cli(args);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^crw-remote: /u);
      expect(result.stderr).not.toContain(secret);
      expect(api.requests).toStrictEqual([]);
    }
  );

  it("does not start the interactive wizard", async ({ api }) => {
    const result = await api.cli(["--wizard"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("wizard mode");
    expect(api.requests).toStrictEqual([]);
  });

  it.for([
    { body: '{"error":"Unauthorized","success":false}', status: 401 },
    { body: "<html>Upstream unavailable</html>", status: 502 },
  ])(
    "reports HTTP $status separately from the server body",
    async (reply, { api }) => {
      api.respond("POST /v1/scrape", reply);

      const result = await api.cli([
        "scrape",
        pageUrl,
        "--text",
        "data.markdown",
      ]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe(reply.body);
      expect(result.stderr).toContain(`HTTP ${reply.status}`);
      expect(result.stderr).not.toContain(key);
    }
  );

  it("writes an unprojected failure envelope to --output", async ({ api }) => {
    const reply = json({ error: "Page blocked", success: false });
    api.respond("POST /v1/scrape", reply);

    const result = await api.cli([
      "scrape",
      pageUrl,
      "--output",
      "failure.json",
    ]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("application failure");
    await expect(
      readFile(path.join(api.dir, "failure.json"), "utf-8")
    ).resolves.toBe(reply.body);
  });

  it.for([
    ["--text", "data.markdown"],
    ["--decode", "data.screenshot"],
  ])(
    "prints a failure envelope instead of creating a %s artifact",
    async (projection, { api }) => {
      const reply = json({ error: "Page blocked", success: false });
      api.respond("POST /v1/scrape", reply);

      const result = await api.cli([
        "scrape",
        pageUrl,
        ...projection,
        "--output",
        "artifact.out",
      ]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe(reply.body);
      expect(result.stderr).toContain("application failure");
      await expect(
        exists(path.join(api.dir, "artifact.out"))
      ).resolves.toBeFalsy();
    }
  );

  it("does not create an artifact when the selected field is missing", async ({
    api,
  }) => {
    api.respond("POST /v1/scrape", json({ data: {}, success: true }));

    const result = await api.cli([
      "scrape",
      pageUrl,
      "--text",
      "data.markdown",
      "--output",
      "page.md",
    ]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "The selected response field is missing: data.markdown"
    );
    await expect(exists(path.join(api.dir, "page.md"))).resolves.toBeFalsy();
  });

  it("reports a present field that is not a string without an artifact", async ({
    api,
  }) => {
    api.respond(
      "POST /v1/scrape",
      json({ data: { markdown: 7 }, success: true })
    );

    const result = await api.cli([
      "scrape",
      pageUrl,
      "--text",
      "data.markdown",
      "--output",
      "page.md",
    ]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "The selected response field is not a string"
    );
    expect(result.stderr).not.toContain("missing");
    await expect(exists(path.join(api.dir, "page.md"))).resolves.toBeFalsy();
  });

  it("names a missing --text field on stderr without writing stdout", async ({
    api,
  }) => {
    api.respond("GET /health", json({ status: "ok" }));

    const result = await api.cli(["health", "--text", "nosuch"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "The selected response field is missing: nosuch"
    );
  });

  it("marks required flags in help and leaves optional flags unmarked", async ({
    api,
  }) => {
    const result = await api.cli(["research", "similar", "--help"]);
    const line = (flag: string) =>
      result.stdout
        .split("\n")
        .find((text) => text.trimStart().startsWith(flag));

    expect(result.code).toBe(0);
    expect(line("--intent ")).toMatch(/\(required\)$/u);
    expect([line("--k "), line("--mode ")]).toStrictEqual([
      expect.stringMatching(/^\s*--k integer\s+Maximum results to return$/u),
      expect.stringMatching(/^\s*--mode choice\s+\(choices: [a-z, ]+\)$/u),
    ]);
    expect(api.requests).toStrictEqual([]);
  });

  it("does not mark a repeatable optional flag as required", async ({
    api,
  }) => {
    const result = await api.cli(["scrape", "--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--format string");
    expect(result.stdout).not.toContain("(required)");
  });

  it("rejects an existing --output path before sending a request", async ({
    api,
  }) => {
    await writeFile(path.join(api.dir, "page.json"), "keep");
    api.respond("POST /v1/scrape", json({ data: {}, success: true }));

    const result = await api.cli(["scrape", pageUrl, "--output", "page.json"]);

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "Output file already exists; choose a new path"
    );
    expect(api.requests).toStrictEqual([]);
    await expect(
      readFile(path.join(api.dir, "page.json"), "utf-8")
    ).resolves.toBe("keep");
  });

  it("rejects a non-PDF parse input before sending a request", async ({
    api,
  }) => {
    await writeFile(path.join(api.dir, "notes.pdf"), "<html>not a PDF</html>");
    api.respond(
      "POST /v2/parse",
      json({ data: { markdown: "PDF text" }, success: true })
    );

    const result = await api.cli(["parse", "notes.pdf"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Input is not a PDF file");
    expect(api.requests).toStrictEqual([]);
  });

  it("preserves a paper DOI as a single encoded route segment", async ({
    api,
  }) => {
    const reply = json({ data: { id: "doi:10.1234/example" }, success: true });
    api.respond(
      "GET /v1/search/research/papers/doi%3A10.1234%2Fexample",
      reply
    );
    const result = await api.cli(["research", "paper", "doi:10.1234/example"]);
    expect(result).toStrictEqual({ code: 0, stderr: "", stdout: reply.body });
  });

  it("uploads a PDF and JSON options as multipart fields", async ({ api }) => {
    const pdf = Buffer.from("%PDF-1.7\n%\u0000ÿ\n%%EOF\n", "latin1");
    const options = '{"formats":["markdown"]}';
    await writeFile(path.join(api.dir, "input.pdf"), pdf);
    api.respond(
      "POST /v2/parse",
      json({ data: { markdown: "PDF text" }, success: true })
    );

    const result = await api.cli([
      "parse",
      "input.pdf",
      "--data",
      options,
      "--text",
      "data.markdown",
    ]);

    expect(result).toStrictEqual({ code: 0, stderr: "", stdout: "PDF text\n" });
    const [request] = api.requests;
    if (request?.contentType === undefined) {
      throw new Error(
        "Expected a multipart request with a content-type header"
      );
    }
    const form = await new Response(new Uint8Array(request.body), {
      headers: { "content-type": request.contentType },
    }).formData();
    const file = form.get("file");
    expect(file).toBeInstanceOf(File);
    if (!(file instanceof File)) {
      throw new TypeError("Expected the multipart file field to contain a PDF");
    }
    expect(file.type).toBe("application/pdf");
    expect(Buffer.from(await file.arrayBuffer())).toStrictEqual(pdf);
    expect(JSON.parse(String(form.get("options")))).toStrictEqual({
      formats: ["markdown"],
    });
  });

  it("writes decoded response bytes to a file instead of stdout", async ({
    api,
  }) => {
    api.respond(
      "POST /v1/scrape",
      json({
        data: { screenshot: "data:image/png;base64,AP+A" },
        success: true,
      })
    );

    const result = await api.cli([
      "scrape",
      pageUrl,
      "--decode",
      "data.screenshot",
      "--output",
      "image.png",
    ]);

    expect(result).toStrictEqual({ code: 0, stderr: "", stdout: "" });
    await expect(
      readFile(path.join(api.dir, "image.png"))
    ).resolves.toStrictEqual(Buffer.from([0, 255, 128]));
  });

  it.for([
    { command: "crawl", input: [pageUrl], v2: "/v2/crawl" },
    { command: "batch", input: [pageUrl, otherUrl], v2: "/v2/batch/scrape" },
  ])(
    "$command --wait polls one-item v2 pages, then prints the raw first page",
    async ({ command, input, v2 }, { api }) => {
      const v1 = v2.replace("/v2/", "/v1/");
      const probe = `GET ${v2}/${jobId}?limit=1`;
      const final = `GET ${v2}/${jobId}`;
      const page = `${JSON.stringify(
        v2Page(api, v2, "completed", [document(pageUrl, "Done")], 1),
        undefined,
        2
      )}\n`;
      api.respond(`POST ${v1}`, submitted(v1));
      api.respond(
        probe,
        json(v2Page(api, v2, "scraping", [])),
        json(v2Page(api, v2, "completed", [document(pageUrl, "Done")], 1))
      );
      api.respond(final, { body: page, status: 200 });

      const result = await api.cli([command, ...input, "--wait"]);

      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe(page);
      expect(result.stderr).toContain(jobId);
      expect(api.routes()).toStrictEqual([`POST ${v1}`, probe, probe, final]);
    }
  );

  it("batch --wait reports URLs the server rejected at submission", async ({
    api,
  }) => {
    const v2 = "/v2/batch/scrape";
    const probe = `GET ${v2}/${jobId}?limit=1`;
    const final = `GET ${v2}/${jobId}`;
    const done = v2Page(api, v2, "completed", [document(pageUrl, "Done")], 1);
    api.respond(
      "POST /v1/batch/scrape",
      json({ id: jobId, invalidUrls: [otherUrl], success: true })
    );
    api.respond(probe, json(done));
    api.respond(final, json(done));

    const result = await api.cli(["batch", pageUrl, otherUrl, "--wait"]);
    const lines = result.stderr.trimEnd().split("\n");

    expect(result.code, result.stderr).toBe(0);
    expect(lines).toStrictEqual([
      `crw-remote: Submitted job ${jobId}; waiting for it to finish`,
      `crw-remote: The server rejected 1 URL(s) before the job started (invalidUrls): ${otherUrl}`,
    ]);
  });

  it("extract --wait polls the native v1 status until it is terminal", async ({
    api,
  }) => {
    const extractStatus = {
      creditsUsed: 0,
      expiresAt: "2026-12-03T00:00:00Z",
      id: jobId,
      tokensUsed: 0,
    };
    const done = json({
      ...extractStatus,
      creditsUsed: 1,
      results: [
        { data: { title: "Fixture" }, status: "completed", url: pageUrl },
      ],
      status: "completed",
      success: true,
      tokensUsed: 42,
    });
    api.respond("POST /v1/extract", submitted("/v1/extract"));
    api.respond(
      `GET /v1/extract/${jobId}`,
      json({ ...extractStatus, status: "processing", success: true }),
      done
    );

    const result = await api.cli([
      "extract",
      pageUrl,
      "--prompt",
      "Find the title",
      "--wait",
      "--text",
      "status",
    ]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("completed\n");
    expect(result.stderr).toContain(jobId);
    expect(api.routes()).toStrictEqual([
      "POST /v1/extract",
      `GET /v1/extract/${jobId}`,
      `GET /v1/extract/${jobId}`,
    ]);
  });

  it.for(["failed", "cancelled"])(
    "a %s job exits 1 and keeps its status envelope without a final fetch",
    async (status, { api }) => {
      const probe = json(v2Page(api, "/v2/crawl", status, []));
      api.respond("POST /v1/crawl", submitted("/v1/crawl"));
      api.respond(`GET /v2/crawl/${jobId}?limit=1`, probe);

      const result = await api.cli([
        "crawl",
        pageUrl,
        "--wait",
        "--output",
        "crawl.json",
      ]);

      expect(result).toStrictEqual({
        code: 1,
        stderr: expect.stringContaining(jobId),
        stdout: "",
      });
      expect(result.stderr).toContain(
        `The job ${status === "failed" ? "failed" : "was cancelled"}`
      );
      await expect(
        readFile(path.join(api.dir, "crawl.json"), "utf-8")
      ).resolves.toBe(probe.body);
      expect(api.routes()).toStrictEqual([
        "POST /v1/crawl",
        `GET /v2/crawl/${jobId}?limit=1`,
      ]);
    }
  );

  it("a failed job with --text prints its envelope and creates no artifact", async ({
    api,
  }) => {
    const probe = json({
      creditsUsed: 0,
      error: "Extraction failed",
      expiresAt: "2026-12-03T00:00:00Z",
      id: jobId,
      results: [{ error: "Extraction failed", status: "failed", url: pageUrl }],
      status: "failed",
      success: false,
      tokensUsed: 0,
    });
    api.respond("POST /v1/extract", submitted("/v1/extract"));
    api.respond(`GET /v1/extract/${jobId}`, probe);

    const result = await api.cli([
      "extract",
      pageUrl,
      "--prompt",
      "Find the title",
      "--wait",
      "--text",
      "data.title",
      "--output",
      "title.txt",
    ]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(probe.body);
    expect(result.stderr).toContain(jobId);
    await expect(exists(path.join(api.dir, "title.txt"))).resolves.toBeFalsy();
  });

  it("a wait timeout reports the job ID and does not cancel the job", async ({
    api,
  }) => {
    api.respond("POST /v1/crawl", submitted("/v1/crawl"));
    api.respond(
      `GET /v2/crawl/${jobId}?limit=1`,
      json(v2Page(api, "/v2/crawl", "scraping", []))
    );

    const result = await api.cli([
      "crawl",
      pageUrl,
      "--wait",
      "--wait-timeout-ms",
      "1500",
      "--output",
      "crawl.json",
    ]);

    expect(result).toStrictEqual({
      code: 1,
      stderr: expect.stringContaining(jobId),
      stdout: "",
    });
    expect(result.stderr).toContain("not cancelled");
    expect(
      api.routes().filter((route) => route.startsWith("DELETE"))
    ).toStrictEqual([]);
    await expect(exists(path.join(api.dir, "crawl.json"))).resolves.toBeFalsy();
  });

  it("--wait names the job on stderr before polling fails", async ({ api }) => {
    api.respond("POST /v1/crawl", submitted("/v1/crawl"));
    api.respond(`GET /v2/crawl/${jobId}?limit=1`, {
      body: "<html>Bad gateway</html>",
      status: 502,
    });

    const result = await api.cli(["crawl", pageUrl, "--wait"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("<html>Bad gateway</html>");
    expect(result.stderr.split("\n")[0]).toContain(jobId);
    expect(result.stderr).toContain("HTTP 502");
  });

  it("does not send an unpaired CRW_API_KEY to an --api-url override", async ({
    api,
  }) => {
    api.respond("GET /health", json({ error: "Unauthorized" }, 401));

    const result = await api.cliWithEnv({ CRW_API_KEY: key, HOME: api.dir }, [
      "--api-url",
      api.baseUrl,
      "health",
    ]);

    expect(result.code).toBe(1);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.authorization).toBeUndefined();
    expect(result.stderr).toContain("CRW_API_KEY was not sent");
    expect(result.stderr).not.toContain(key);
  });

  it("keeps an env key bound to the official HOME client URL when XDG points elsewhere", async ({
    api,
  }) => {
    await writeClientFile(
      path.join(api.dir, ".config", "crw"),
      "https://saved.invalid"
    );
    api.respond("GET /health", json({ status: "ok" }));

    const result = await api.cliWithEnv(
      {
        CRW_API_KEY: key,
        HOME: api.dir,
        XDG_CONFIG_HOME: path.join(api.dir, "missing"),
      },
      ["--api-url", api.baseUrl, "health"]
    );

    expect(result.code).toBe(0);
    expect(api.requests[0]?.authorization).toBeUndefined();
    expect(result.stderr).not.toContain(key);
    expect(result.stdout).not.toContain(savedKey);
  });

  it("reads the client file from CRW_USER_CONFIG_DIR and ignores XDG_CONFIG_HOME", async ({
    api,
  }) => {
    const official = path.join(api.dir, "official");
    await writeClientFile(official, api.baseUrl);
    await mkdir(path.join(api.dir, "xdg", "crw"), { recursive: true });
    await writeFile(
      path.join(api.dir, "xdg", "crw", "config.toml"),
      `[client]\napi_url = "${api.baseUrl}"\napi_key = "synthetic-xdg-key"\n`
    );
    api.respond("GET /health", json({ status: "ok" }));

    const result = await api.cliWithEnv(
      {
        CRW_USER_CONFIG_DIR: official,
        HOME: api.dir,
        XDG_CONFIG_HOME: path.join(api.dir, "xdg"),
      },
      ["health"]
    );

    expect(result.code).toBe(0);
    expect(api.requests[0]?.authorization).toBe(`Bearer ${savedKey}`);
  });

  it.for([
    ["--api-url", "ftp://page.invalid", "health"],
    ["api", "TRACE", "/health"],
    ["api", "GET", "/health", "--data", "{}"],
    ["api", "GET", "health"],
    ["crawl", "status", "active"],
  ])(
    "treats local usage problem %j as exit 2 without a request",
    async (args, { api }) => {
      const result = await api.cli(args);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^crw-remote: /u);
      expect(api.requests).toStrictEqual([]);
    }
  );

  it.for([
    [secret],
    ["research", secret],
    ["crawl", "status", secret],
    ["scrape", pageUrl, `--${secret}`],
    [`--${secret}=1`, "health"],
  ])(
    "does not echo rejected command or flag names from %j",
    async (args, { api }) => {
      const result = await api.cli(args);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain(secret);
      expect(api.requests).toStrictEqual([]);
    }
  );

  it("suggests only recognized command names for a near-miss", async ({
    api,
  }) => {
    const result = await api.cli(["research", "githbu", "query"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("github");
    expect(result.stderr).not.toContain("githbu");
  });

  it("stops at a success:false submission without polling", async ({ api }) => {
    const reply = json({ error: "Rejected", id: jobId, success: false });
    api.respond("POST /v1/crawl", reply);

    const result = await api.cli(["crawl", pageUrl, "--wait"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe(reply.body);
    expect(result.stderr).toContain("application failure");
    expect(api.routes()).toStrictEqual(["POST /v1/crawl"]);
  });

  it.for([[], ["--wait"]])(
    "keeps a submission reply without a job ID as the error body (%j)",
    async (flags, { api }) => {
      const reply = json({ success: true });
      api.respond("POST /v1/crawl", reply);

      const result = await api.cli(["crawl", pageUrl, ...flags]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe(reply.body);
      expect(result.stderr).toContain("did not contain a valid job ID");
      expect(api.routes()).toStrictEqual(["POST /v1/crawl"]);
    }
  );

  it("names the accepted job when its output cannot be written", async ({
    api,
  }) => {
    api.respond("POST /v1/crawl", submitted("/v1/crawl"));

    const result = await api.cli(["crawl", pageUrl, "--text", "data.missing"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Submitted job ${jobId}`);
    expect(result.stderr).toContain("could not write output");
  });

  it("status exits 0 for a cancelled job", async ({ api }) => {
    const reply = json({ id: jobId, status: "cancelled", success: true });
    api.respond(`GET /v1/crawl/${jobId}`, reply);

    const result = await api.cli(["crawl", "status", jobId]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(reply.body);
  });

  it("sends raw api --data text unchanged, including large integers", async ({
    api,
  }) => {
    const body = '{"seed": 12345678901234567890123, "nested": {"n": 1.50}}';
    api.respond("POST /v1/scrape", json({ success: true }));

    const result = await api.cli(["api", "POST", "/v1/scrape", "--data", body]);

    expect(result.code).toBe(0);
    expect(api.requests[0]?.body.toString()).toBe(body);
    expect(api.requests[0]?.contentType).toContain("application/json");
  });

  it("encodes DOI punctuation into one paper route segment", async ({
    api,
  }) => {
    const route =
      "GET /v1/search/research/papers/10.1002%2F%28SICI%291097-4636%28199706%2935%3A3%3C303%3A%3AAID-JBM5%3E3.0.CO%3B2-L";
    api.respond(route, json({ success: true }));

    const result = await api.cli([
      "research",
      "paper",
      "10.1002/(SICI)1097-4636(199706)35:3<303::AID-JBM5>3.0.CO;2-L",
    ]);

    expect(result.code).toBe(0);
    expect(api.routes()).toStrictEqual([route]);
  });
});
