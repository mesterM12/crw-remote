import { Option, Schema, SchemaGetter } from "effect";

const loopbackV4 = /^127(?:\.\d+){3}$/u;
const explicitHttpUrl = /^https?:\/\/[^\s/?#@\\]+(?<path>\/[^\s?#\\]*)?$/iu;
const safeSegment = /^[\w.~-]+$/u;
const controls = /\p{Cc}/u;

const hasSafeSyntax = (raw: string): boolean => {
  const match = explicitHttpUrl.exec(raw);
  if (!match || controls.test(raw)) {
    return false;
  }
  const path = match.groups?.["path"];
  return (
    path === undefined ||
    path === "/" ||
    path
      .slice(1)
      .replace(/\/$/u, "")
      .split("/")
      .every(
        (segment) =>
          safeSegment.test(segment) && segment !== "." && segment !== ".."
      )
  );
};

const isAllowedOrigin = (url: URL): boolean =>
  url.protocol === "https:" ||
  (url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      loopbackV4.test(url.hostname)));

const EndpointUrl = Schema.String.check(Schema.makeFilter(hasSafeSyntax))
  .pipe(Schema.decodeTo(Schema.URLFromString))
  .check(Schema.makeFilter(isAllowedOrigin));

const canonical = (url: URL): string =>
  `${url.origin}${url.pathname.replace(/\/$/u, "")}`;

const decodeEndpointUrl = Schema.decodeUnknownOption(EndpointUrl);

export const ApiBaseUrl = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      Option.exists(
        decodeEndpointUrl(value),
        (url) => canonical(url) === value
      ),
    { expected: "a canonical fastCRW API base URL" }
  )
).pipe(Schema.brand("ApiBaseUrl"));
export type ApiBaseUrl = typeof ApiBaseUrl.Type;

export const ApiBaseUrlFromString = EndpointUrl.pipe(
  Schema.decodeTo(ApiBaseUrl, {
    decode: SchemaGetter.transform(canonical),
    encode: SchemaGetter.transform((value: string) => new URL(value)),
  })
);

export const maxTimeoutMs = 2_147_483_647;

export const TimeoutMillis = Schema.Int.check(
  Schema.isBetween({ maximum: maxTimeoutMs, minimum: 1 })
).pipe(Schema.brand("TimeoutMillis"));
export type TimeoutMillis = typeof TimeoutMillis.Type;

const ApiKeyText = Schema.String.check(
  Schema.isPattern(/^[!-~](?:[ -~]*[!-~])?$/u)
);

export const ApiKey = Schema.Redacted(ApiKeyText);
export type ApiKey = typeof ApiKey.Type;

export const ApiKeyFromString = Schema.RedactedFromValue(ApiKeyText, {
  disallowEncode: true,
});

export const ClientConfig = Schema.Struct({
  apiKey: Schema.optionalKey(ApiKey),
  baseUrl: ApiBaseUrl,
  timeoutMs: TimeoutMillis,
});
export type ClientConfig = typeof ClientConfig.Type;
