import {
  Context,
  Effect,
  Layer,
  Option,
  Runtime,
  Schema,
  Stream,
} from "effect";
import type { HttpClientError, HttpClientResponse } from "effect/http";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpMethod,
} from "effect/http";

import { collectBounded } from "./bounded.js";
import type { ClientConfig } from "./connection.js";
import { ApiBaseUrl, ApiKey, TimeoutMillis } from "./connection.js";
import { encodePaperId, PaperId } from "./paper.js";

export type { ClientConfig } from "./connection.js";

export interface Request {
  readonly method: string;
  readonly path: string;
  readonly json?: unknown;
  readonly jsonText?: string;
  readonly form?: FormData;
}

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  readonly raw: Uint8Array;
}

const messages = {
  InvalidApiKey: "The API key must be printable ASCII",
  InvalidBaseUrl:
    "The API base URL must be an HTTPS URL (HTTP only on loopback) with an optional safe path prefix",
  BodyNotAllowed: "This HTTP method does not accept a request body",
  InvalidBody: "The request body could not be encoded",
  InvalidMethod: "Unsupported HTTP method",
  InvalidPath:
    "The API path must start with / and must not contain traversal, unsafe separators, or a fragment",
  InvalidTimeout: "The API timeout must be a positive number of milliseconds",
  MultipleBodies: "A request can carry only one body",
  ResponseTooLarge: "The API response exceeds 64 MiB",
  ResponseUnreadable: "Could not read the API response",
  Timeout: "The API request timed out",
  Transport: "Could not reach the API server",
} as const;

export type ClientErrorReason = keyof typeof messages;

const reasons = Object.keys(messages) as [
  ClientErrorReason,
  ...ClientErrorReason[],
];

const usageReasons: ReadonlySet<ClientErrorReason> = new Set([
  "BodyNotAllowed",
  "InvalidMethod",
  "InvalidPath",
]);

export class ClientError extends Schema.TaggedError<
  ClientError,
  { readonly brand: unique symbol }
>()("ClientError", { reason: Schema.Literals(reasons) }) {
  override get message(): string {
    return messages[this.reason];
  }

  override get [Runtime.errorExitCode](): number {
    return usageReasons.has(this.reason) ? 2 : 1;
  }
}

const failure = (reason: ClientErrorReason) => new ClientError({ reason });

const noRedirectOptions = { credentials: "omit", redirect: "manual" } as const;

export const NoRedirectHttpClientLayer = Layer.effect(
  HttpClient.HttpClient,
  HttpClient.HttpClient.pipe(
    Effect.map(
      HttpClient.transformResponse(
        Effect.provideService(FetchHttpClient.RequestInit, noRedirectOptions)
      )
    )
  )
).pipe(Layer.provide(FetchHttpClient.layer));

const isBaseUrl = Schema.is(ApiBaseUrl);
const isTimeout = Schema.is(TimeoutMillis);
const isApiKey = Schema.is(ApiKey);
const isPaperId = Schema.is(PaperId);
const SafeEndpointSegment = /^[\w.~:-]+$/u;
const PaperRoute =
  /^\/v1\/search\/research\/papers\/(?<id>[^/]+)(?:\/similar)?$/u;
const SafeEndpoint =
  /^(?<path>\/(?:[\w.~:%-]+\/)*[\w.~:%-]*)(?<query>\?(?:[\w.~!$&'()*+,;=:@/?-]|%[a-f\d]{2})*)?$/iu;
const BodyJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);
const maxResponseBytes = 64 * 1024 * 1024;

const checkConfig = (config: ClientConfig): ClientErrorReason | undefined => {
  if (!isBaseUrl(config.baseUrl)) {
    return "InvalidBaseUrl";
  }
  if (!isTimeout(config.timeoutMs)) {
    return "InvalidTimeout";
  }
  return config.apiKey !== undefined && !isApiKey(config.apiKey)
    ? "InvalidApiKey"
    : undefined;
};

const splitBase = (baseUrl: ApiBaseUrl) => {
  const url = new URL(baseUrl);
  return {
    origin: url.origin,
    prefix: url.pathname === "/" ? "" : url.pathname,
  };
};

const safeTarget = (
  base: { origin: string; prefix: string },
  input: string
) => {
  const parts = SafeEndpoint.exec(input)?.groups;
  const path = parts?.["path"];
  if (path === undefined) {
    return;
  }
  const paperSegment = PaperRoute.exec(path)?.groups?.["id"];
  try {
    for (const segment of path.slice(1).split("/")) {
      const decoded = decodeURIComponent(segment);
      if (
        segment === paperSegment &&
        isPaperId(decoded) &&
        encodePaperId(decoded) ===
          segment.replaceAll(/%[\da-f]{2}/giu, (escape) => escape.toUpperCase())
      ) {
        continue;
      }
      if (
        segment !== "" &&
        (!SafeEndpointSegment.test(decoded) ||
          decoded === "." ||
          decoded === "..")
      ) {
        return;
      }
    }
  } catch {
    return;
  }
  const url = new URL(base.origin);
  const pathname = base.prefix + path;
  url.pathname = pathname;
  url.search = parts?.["query"] ?? "";
  return url.pathname === pathname ? url : undefined;
};

const exchangeFailure = (error: HttpClientError.HttpClientError) => {
  switch (error.reason._tag) {
    case "EncodeError": {
      return failure("InvalidBody");
    }
    case "InvalidUrlError": {
      return failure("InvalidPath");
    }
    default: {
      return failure("Transport");
    }
  }
};

const readBody = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse
) {
  const source = response.stream.pipe(
    Stream.catchTag("HttpClientError", (error) =>
      error.reason._tag === "EmptyBodyError"
        ? Stream.empty
        : Stream.fail(failure("ResponseUnreadable"))
    )
  );
  return yield* collectBounded(source, maxResponseBytes, () =>
    failure("ResponseTooLarge")
  );
});

export class CrwClient extends Context.Service<
  CrwClient,
  {
    readonly request: (input: Request) => Effect.Effect<Reply, ClientError>;
  }
>()("crw-remote/client/CrwClient") {
  static readonly layer = (config: ClientConfig) =>
    Layer.effect(
      CrwClient,
      Effect.gen(function* () {
        const invalid = checkConfig(config);
        if (invalid !== undefined) {
          return yield* failure(invalid);
        }
        const client = HttpClient.withScope(yield* HttpClient.HttpClient);
        const base = splitBase(config.baseUrl);
        const request = Effect.fnUntraced(function* (input: Request) {
          const url = safeTarget(base, input.path);
          if (url === undefined) {
            return yield* failure("InvalidPath");
          }
          const method = input.method.toUpperCase();
          if (!HttpMethod.isHttpMethod(method) || method === "TRACE") {
            return yield* failure("InvalidMethod");
          }
          const { json, jsonText, form } = input;
          const bodies = [json, jsonText, form].filter(
            (body) => body !== undefined
          ).length;
          if (bodies > 1) {
            return yield* failure("MultipleBodies");
          }
          if (bodies === 1 && !HttpMethod.hasBody(method)) {
            return yield* failure("BodyNotAllowed");
          }
          let httpRequest = HttpClientRequest.make(method)(url.href);
          if (json !== undefined) {
            httpRequest = yield* HttpClientRequest.bodyJson(
              httpRequest,
              json
            ).pipe(Effect.mapError(() => failure("InvalidBody")));
          } else if (jsonText !== undefined) {
            httpRequest = HttpClientRequest.bodyText(
              httpRequest,
              jsonText,
              "application/json"
            );
          } else if (form !== undefined) {
            httpRequest = HttpClientRequest.bodyFormData(httpRequest, form);
          }
          if (config.apiKey !== undefined) {
            httpRequest = HttpClientRequest.bearerToken(
              httpRequest,
              config.apiKey
            );
          }
          const exchange = Effect.gen(function* () {
            const response = yield* client
              .execute(httpRequest)
              .pipe(
                Effect.catchTag("HttpClientError", (error) =>
                  Effect.fail(exchangeFailure(error))
                )
              );
            const raw = yield* readBody(response);
            const text = new TextDecoder().decode(raw);
            const body =
              raw.length === 0
                ? null
                : Option.getOrElse(BodyJson(text), () => text);
            return {
              body,
              headers: response.headers,
              raw,
              status: response.status,
            };
          });
          return yield* exchange.pipe(
            Effect.scoped,
            Effect.withTracerEnabled(false),
            Effect.timeoutOrElse({
              duration: config.timeoutMs,
              orElse: () => Effect.fail(failure("Timeout")),
            })
          );
        });
        return CrwClient.of({ request });
      })
    );
}
