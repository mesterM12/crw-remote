import type { RequestListener, Server } from "node:http";
import { createServer } from "node:http";

import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Runtime,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";

import type { ClientConfig, Request } from "../src/client.js";
import { CrwClient, NoRedirectHttpClientLayer } from "../src/client.js";
import { ApiBaseUrlFromString, TimeoutMillis } from "../src/connection.js";
import { encodePaperId, PaperId } from "../src/paper.js";

const key = "synthetic-transport-test-key";
const baseUrl = "https://api.example.invalid";
const fakeHttp = (
  respond: (url: URL, authorization: string | undefined) => Response
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(
          request,
          respond(url, request.headers["authorization"])
        )
      )
    )
  );

const request = (input: Request) =>
  CrwClient.pipe(Effect.flatMap((client) => client.request(input)));
const endpointOf = Schema.decodeSync(ApiBaseUrlFromString);
const layer = (
  endpoint: string,
  http: typeof NoRedirectHttpClientLayer,
  apiKey = Redacted.make(key)
) =>
  CrwClient.layer({
    apiKey,
    baseUrl: endpointOf(endpoint),
    timeoutMs: TimeoutMillis.make(1000),
  }).pipe(Layer.provide(http));
const untypedLayer = (
  config: Record<keyof ClientConfig, unknown>,
  http: typeof NoRedirectHttpClientLayer
) => CrwClient.layer(config as ClientConfig).pipe(Layer.provide(http));

const onLoopback = (handler: RequestListener) =>
  Effect.acquireRelease(
    Effect.callback<Server>((resume) => {
      const server = createServer(handler);
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<Server>((resume) => {
        server.close(() => resume(Effect.succeed(server)));
        server.closeAllConnections();
      })
  ).pipe(
    Effect.flatMap((server) => {
      const address = server.address();
      return address === null || typeof address === "string"
        ? Effect.die(new Error("Expected a loopback HTTP server"))
        : Effect.succeed({ origin: `http://127.0.0.1:${address.port}` });
    })
  );

const forbiddenPaths = [
  "https://outside.invalid/secret",
  "//outside.invalid/secret",
  "/\\outside.invalid/secret",
  " /v1/scrape",
  "/v1//scrape",
  "/v1/scrape#fragment",
  "/../secret",
  "/./secret",
  "/%2e%2E/secret",
  "/%252e%252e/secret",
  "/%2fsecret",
  "/%5Csecret",
  "/%E2%88%95secret",
  "/%09secret",
  "/%3Fsecret",
  "/%23secret",
  "/..;secret",
  "/v1/scrape\n",
  "/v1/\tsecret",
];

describe("fastCRW HTTP transport", () => {
  it.effect.each(forbiddenPaths)(
    "rejects unsafe path %# before transport",
    (path) =>
      Effect.gen(function* () {
        const transport = fakeHttp(() => {
          throw new Error("request should not be sent");
        });
        const failure = yield* request({ method: "GET", path }).pipe(
          Effect.provide(layer(`${baseUrl}/gateway/crw`, transport)),
          Effect.flip
        );
        expect(failure._tag).toBe("ClientError");
        expect(failure.reason).toBe("InvalidPath");
        expect(failure.message).toMatch(/^The API path must start with \//u);
        expect(Runtime.getErrorExitCode(failure)).toBe(2);
        expect(JSON.stringify(failure)).not.toContain(key);
      })
  );

  it.effect.each([
    "file:///etc/passwd",
    "http://api.example.invalid",
    "https://user:synthetic-password@api.example.invalid",
    `${baseUrl}/gateway/..`,
    `${baseUrl}/gateway/%2E`,
    `${baseUrl}/gateway//crw`,
    `${baseUrl}/gateway/`,
    `${baseUrl}/gateway?debug=1`,
    `${baseUrl}/gateway#fragment`,
    "https://API.example.invalid",
  ])("rejects a non-canonical or unsafe base URL %# before transport", (url) =>
    Effect.gen(function* () {
      const transport = fakeHttp(() => {
        throw new Error("request should not be sent");
      });
      const failure = yield* request({ method: "GET", path: "/health" }).pipe(
        Effect.provide(
          untypedLayer(
            { apiKey: Redacted.make(key), baseUrl: url, timeoutMs: 1000 },
            transport
          )
        ),
        Effect.flip
      );
      expect(failure.reason).toBe("InvalidBaseUrl");
      expect(failure.message).toMatch(/^The API base URL/u);
      expect(JSON.stringify(failure)).not.toContain("example.invalid");
      expect(String(failure)).not.toContain("example.invalid");
    })
  );

  it.effect.each([
    [{ timeoutMs: 0 }, "InvalidTimeout"],
    [{ timeoutMs: 1.5 }, "InvalidTimeout"],
    [{ timeoutMs: 2_147_483_648 }, "InvalidTimeout"],
    [{ apiKey: Redacted.make(`${key}\nX-Injected: 1`) }, "InvalidApiKey"],
    [{ apiKey: `Bearer ${key}` }, "InvalidApiKey"],
  ] as const)(
    "rejects invalid timeout or key %# without disclosing the key",
    ([override, reason]) =>
      Effect.gen(function* () {
        const transport = fakeHttp(() => {
          throw new Error("request should not be sent");
        });
        const failure = yield* request({ method: "GET", path: "/health" }).pipe(
          Effect.provide(
            untypedLayer(
              {
                apiKey: Redacted.make(key),
                baseUrl,
                timeoutMs: 1000,
                ...override,
              },
              transport
            )
          ),
          Effect.flip
        );
        expect(failure.reason).toBe(reason);
        expect(JSON.stringify(failure)).not.toContain(key);
        expect(String(failure)).not.toContain(key);
      })
  );

  it.effect.each([`${baseUrl}/gateway/crw`, `${baseUrl}/gateway/crw/`])(
    "keeps Bearer authentication inside the configured prefix %#",
    (endpoint) =>
      Effect.gen(function* () {
        const transport = fakeHttp((url, authorization) => {
          expect(url.href).toBe(
            `${baseUrl}/gateway/crw/v1/search/research/papers/arxiv:1706.03762?query=related%20work&k=4`
          );
          expect(authorization).toBe(`Bearer ${key}`);
          return Response.json(
            { success: false },
            { headers: { "x-request-id": "test" }, status: 401 }
          );
        });
        const reply = yield* request({
          method: "GET",
          path: "/v1/search/research/papers/arxiv:1706.03762?query=related%20work&k=4",
        }).pipe(Effect.provide(layer(endpoint, transport)));
        expect(reply.status).toBe(401);
        expect(reply.body).toStrictEqual({ success: false });
        expect(reply.headers["x-request-id"]).toBe("test");
        expect(new TextDecoder().decode(reply.raw)).toBe('{"success":false}');
      })
  );

  it.effect(
    "omits authorization when no key was configured and accepts an empty body",
    () =>
      Effect.gen(function* () {
        const transport = fakeHttp((_url, authorization) => {
          expect(authorization).toBeUndefined();
          return new Response(null, { status: 204 });
        });
        const reply = yield* request({ method: "GET", path: "/health" }).pipe(
          Effect.provide(
            CrwClient.layer({
              baseUrl: endpointOf(baseUrl),
              timeoutMs: TimeoutMillis.make(1000),
            }).pipe(Layer.provide(transport))
          )
        );
        expect(reply.status).toBe(204);
        expect(reply.body).toBeNull();
        expect(reply.raw).toHaveLength(0);
      })
  );

  it.effect("reports transport failures without their cause or request", () =>
    Effect.gen(function* () {
      const untrusted = "server detail that must not appear";
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((httpRequest) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                cause: new Error(`${key} ${untrusted}`),
                description: untrusted,
                request: httpRequest,
              }),
            })
          )
        )
      );
      const failure = yield* request({ method: "GET", path: "/health" }).pipe(
        Effect.provide(layer(baseUrl, transport)),
        Effect.flip
      );
      expect(failure.reason).toBe("Transport");
      expect(failure.message).toBe("Could not reach the API server");
      expect(Runtime.getErrorExitCode(failure)).toBe(1);
      expect(failure.cause).toBeUndefined();
      for (const text of [JSON.stringify(failure), String(failure)]) {
        expect(text).not.toContain(key);
        expect(text).not.toContain(untrusted);
        expect(text).not.toContain("example.invalid");
      }
    })
  );

  it.effect("keeps programming defects distinct from transport failures", () =>
    Effect.gen(function* () {
      const transport = fakeHttp(() => {
        throw new Error("synthetic defect");
      });
      const exit = yield* request({ method: "GET", path: "/health" }).pipe(
        Effect.provide(layer(baseUrl, transport)),
        Effect.exit
      );
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBeTruthy();
      expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBeFalsy();
    })
  );

  it.effect(
    "bounds chunked response bytes without relying on Content-Length",
    () =>
      Effect.gen(function* () {
        const chunk = new Uint8Array(1024 * 1024);
        let reads = 0;
        let cancelled = false;
        const transport = fakeHttp(
          () =>
            new Response(
              new ReadableStream({
                cancel: () => {
                  cancelled = true;
                },
                pull: (controller) => {
                  reads += 1;
                  controller.enqueue(chunk);
                },
              })
            )
        );
        const failure = yield* request({ method: "GET", path: "/health" }).pipe(
          Effect.provide(layer(baseUrl, transport)),
          Effect.flip
        );
        expect(failure.reason).toBe("ResponseTooLarge");
        expect(failure.message).toBe("The API response exceeds 64 MiB");
        expect(reads).toBeGreaterThan(64);
        expect(cancelled).toBeTruthy();
      })
  );

  it.effect("times out while reading and releases the response", () =>
    Effect.gen(function* () {
      let cancelled = false;
      let resolved = false;
      const transport = fakeHttp(() => {
        resolved = true;
        return new Response(
          new ReadableStream({
            cancel: () => {
              cancelled = true;
            },
          })
        );
      });
      const fiber = yield* request({ method: "GET", path: "/health" }).pipe(
        Effect.provide(layer(baseUrl, transport)),
        Effect.forkChild
      );
      yield* TestClock.adjust(1000);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBeTruthy();
      expect(String(exit)).toContain("The API request timed out");
      expect(resolved).toBeTruthy();
      expect(cancelled).toBeTruthy();
    })
  );

  it.effect(
    "never follows redirects, including redirects to the same origin outside the prefix",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const receivedKeys: (string | undefined)[] = [];
        const target = yield* onLoopback((_incoming, response) => {
          calls.push("other origin");
          response.end();
        });
        const source = yield* onLoopback((incoming, response) => {
          calls.push(incoming.url ?? "");
          receivedKeys.push(incoming.headers.authorization);
          switch (incoming.url) {
            case "/crw/other-origin": {
              response.writeHead(307, {
                location: `${target.origin}/elsewhere`,
              });
              break;
            }
            case "/crw/same-origin": {
              response.writeHead(302, { location: "/elsewhere" });
              break;
            }
            default: {
              response.writeHead(404);
            }
          }
          response.end();
        });
        const provided = layer(
          `${source.origin}/crw`,
          NoRedirectHttpClientLayer
        );
        const send = (path: string) =>
          request({ method: "GET", path }).pipe(
            Effect.provide(provided),
            Effect.provideService(FetchHttpClient.RequestInit, {
              redirect: "follow",
            })
          );
        const crossOrigin = yield* send("/other-origin");
        const sameOrigin = yield* send("/same-origin");
        expect(crossOrigin.status).toBe(307);
        expect(sameOrigin.status).toBe(302);
        expect(calls).toStrictEqual(["/crw/other-origin", "/crw/same-origin"]);
        expect(receivedKeys).toStrictEqual([`Bearer ${key}`, `Bearer ${key}`]);
      }).pipe(TestClock.withLive)
  );

  it.effect.each([
    [{ method: "BREW", path: "/health" }, "InvalidMethod"],
    [{ method: "TRACE", path: "/health" }, "InvalidMethod"],
    [
      { json: { url: "https://page.invalid" }, method: "GET", path: "/v1/x" },
      "BodyNotAllowed",
    ],
    [{ jsonText: "{}", method: "HEAD", path: "/v1/x" }, "BodyNotAllowed"],
    [{ form: new FormData(), method: "GET", path: "/v1/x" }, "BodyNotAllowed"],
  ] as const)(
    "rejects local usage problem %# with exit code 2 before transport",
    ([input, reason]) =>
      Effect.gen(function* () {
        const transport = fakeHttp(() => {
          throw new Error("request should not be sent");
        });
        const failure = yield* request(input).pipe(
          Effect.provide(layer(baseUrl, transport)),
          Effect.flip
        );
        expect(failure.reason).toBe(reason);
        expect(Runtime.getErrorExitCode(failure)).toBe(2);
        expect(failure.message).not.toContain("encoded");
        expect(failure.message).not.toContain("BREW");
      })
  );

  it.effect.each([
    { json: {}, jsonText: "{}", method: "POST", path: "/v1/x" },
    { form: new FormData(), json: {}, method: "POST", path: "/v1/x" },
    { form: new FormData(), jsonText: "{}", method: "POST", path: "/v1/x" },
  ])("refuses more than one request body %#", (input) =>
    Effect.gen(function* () {
      const transport = fakeHttp(() => {
        throw new Error("request should not be sent");
      });
      const failure = yield* request(input).pipe(
        Effect.provide(layer(baseUrl, transport)),
        Effect.flip
      );
      expect(failure.reason).toBe("MultipleBodies");
    })
  );

  it.effect("keeps a separate reason for bodies that cannot be encoded", () =>
    Effect.gen(function* () {
      const transport = fakeHttp(() => {
        throw new Error("request should not be sent");
      });
      const failure = yield* request({
        json: { count: 1n },
        method: "POST",
        path: "/v1/x",
      }).pipe(Effect.provide(layer(baseUrl, transport)), Effect.flip);
      expect(failure.reason).toBe("InvalidBody");
      expect(failure.message).toBe("The request body could not be encoded");
      expect(Runtime.getErrorExitCode(failure)).toBe(1);
    })
  );

  it.effect("sends raw JSON text unchanged as an application/json body", () =>
    Effect.gen(function* () {
      const text = '{"id":12345678901234567890,"n":1.50}';
      const seen: { body?: string; contentType?: string | undefined } = {};
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((httpRequest) =>
          Effect.sync(() => {
            const { body } = httpRequest;
            seen.contentType = httpRequest.headers["content-type"];
            if (body._tag === "Uint8Array") {
              seen.body = new TextDecoder().decode(body.body);
            }
            return HttpClientResponse.fromWeb(
              httpRequest,
              new Response(null, { status: 204 })
            );
          })
        )
      );
      yield* request({ jsonText: text, method: "POST", path: "/v1/x" }).pipe(
        Effect.provide(layer(baseUrl, transport))
      );
      expect(seen.body).toBe(text);
      expect(seen.contentType).toBe("application/json");
    })
  );

  const validPaperIds = [
    "arxiv:1706.03762",
    "arXiv:1706.03762v3",
    "arxiv:hep-th/9901001",
    "arxiv:math.GT/0309136",
    "W2741809807",
    "doi:10.1234/example",
    "doi:10.1093/nar/gkab1112",
    "doi:10.1016/S0140-6736(20)30183-5",
    "doi:10.1002/(SICI)1097-4636(199706)35:4::AID-JBM5;3.0.CO;2-O",
    "doi:10.1000/a;b=c,d+e&f$g@h",
    "doi:10.1000/o'brien!*[1]",
    "doi:10.1007/978-3-030-58452-8_13",
    "doi:10.1000/x~y_z:é",
    "doi:10.1000/a..b/.c/d.",
  ];

  it.effect.each(validPaperIds)(
    "round-trips paper ID %s as one encoded route segment",
    (id) =>
      Effect.gen(function* () {
        expect(Schema.is(PaperId)(id)).toBeTruthy();
        const segment = encodePaperId(id);
        expect(segment).toMatch(/^(?:[\w.~-]|%[\dA-F]{2})+$/u);
        expect(decodeURIComponent(segment)).toBe(id);
        const sent: string[] = [];
        const transport = fakeHttp((url, authorization) => {
          sent.push(url.pathname);
          expect(authorization).toBe(`Bearer ${key}`);
          return Response.json({ success: true });
        });
        const provided = layer(`${baseUrl}/gateway`, transport);
        for (const path of [
          `/v1/search/research/papers/${segment}?query=x`,
          `/v1/search/research/papers/${segment}/similar?intent=y`,
        ]) {
          yield* request({ method: "GET", path }).pipe(
            Effect.provide(provided)
          );
        }
        expect(sent).toStrictEqual([
          `/gateway/v1/search/research/papers/${segment}`,
          `/gateway/v1/search/research/papers/${segment}/similar`,
        ]);
      })
  );

  it.effect("accepts lowercase percent escapes in an encoded paper ID", () =>
    Effect.gen(function* () {
      const transport = fakeHttp((url) => {
        expect(url.pathname).toBe(
          "/v1/search/research/papers/doi%3a10.1234%2fexample"
        );
        return Response.json({ success: true });
      });
      const reply = yield* request({
        method: "GET",
        path: "/v1/search/research/papers/doi%3a10.1234%2fexample",
      }).pipe(Effect.provide(layer(baseUrl, transport)));
      expect(reply.status).toBe(200);
    })
  );

  it.each([
    "",
    ".",
    "..",
    "../secret",
    "doi:10.1000/..",
    "doi:10.1000/../secret",
    "doi:10.1000/./secret",
    "doi:10.1000/a\\b",
    "doi:10.1000/a b",
    "doi:10.1000/a\tb",
    "doi:10.1000/a\u0000b",
    "doi:10.1000/a\u200Eb",
    "doi:10.1000/a\u00A0b",
    "doi:10.1000/%2e%2e",
    "doi:10.1000/\uD800",
    "x".repeat(1025),
  ])("rejects unsafe paper ID %j", (id) => {
    expect(Schema.is(PaperId)(id)).toBeFalsy();
  });

  it.effect.each([
    "/v1/search/research/papers/..",
    "/v1/search/research/papers/%2E%2E",
    "/v1/search/research/papers/doi%3A10.1000%2F..%2Fsecret",
    "/v1/search/research/papers/doi%3A10.1000%2F.%2Fsecret",
    "/v1/search/research/papers/doi%3A10.1000%2F%2E%2E",
    "/v1/search/research/papers/doi%3A10.1000%5Csecret",
    "/v1/search/research/papers/doi%3A10.1000%20secret",
    "/v1/search/research/papers/doi%3A10.1000%09secret",
    "/v1/search/research/papers/doi%3A10.1000%252E%252E",
    "/v1/search/research/papers/doi%3A10.1000%2F(x)",
    "/v1/search/research/papers/doi%3A10.1000%2Fx/extra",
    "/v1/scrape/doi%3A10.1000%2Fx",
  ])("rejects paper traversal or non-canonical path %j", (path) =>
    Effect.gen(function* () {
      const transport = fakeHttp(() => {
        throw new Error("request should not be sent");
      });
      const failure = yield* request({ method: "GET", path }).pipe(
        Effect.provide(layer(baseUrl, transport)),
        Effect.flip
      );
      expect(failure.reason).toBe("InvalidPath");
    })
  );
});
