import {
  ByteSize,
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Runtime,
  Schema,
  Stream,
} from "effect";
import { parse } from "smol-toml";

import type { ApiBaseUrl, ClientConfig } from "./connection.js";
import {
  ApiBaseUrlFromString,
  ApiKeyFromString,
  maxTimeoutMs,
  TimeoutMillis,
} from "./connection.js";

export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", {
  message: Schema.String,
  usage: Schema.optionalKey(Schema.Boolean),
}) {
  override get [Runtime.errorExitCode](): number {
    return this.usage === true ? 2 : 1;
  }
}

export interface ResolvedConfig extends ClientConfig {
  readonly unsentKeySource?: "CRW_API_KEY" | "[client].api_key";
}

interface ConfigOptions {
  readonly apiUrl?: string | undefined;
  readonly configPath?: string | undefined;
  readonly timeoutMs: number;
}

const maxConfigBytes = 1024 * 1024;

const nonBlank = (value: Option.Option<string>): string | undefined => {
  const text = Option.getOrUndefined(value);
  return text === undefined || text.trim() === "" ? undefined : text;
};

const connectionEnv = Config.all({
  apiKey: Config.String("CRW_API_KEY").pipe(Config.option),
  apiUrl: Config.String("CRW_API_URL").pipe(Config.option),
}).pipe(
  Effect.map((env) => {
    const apiKey = nonBlank(env.apiKey)?.trim();
    return {
      apiKey: apiKey === undefined ? undefined : Redacted.make(apiKey),
      apiUrl: nonBlank(env.apiUrl)?.trim(),
    };
  }),
  Effect.mapError(
    () =>
      new ConfigError({ message: "Could not read CRW_API_URL or CRW_API_KEY" })
  )
);

const configDirs = Config.all({
  crw: Config.String("CRW_USER_CONFIG_DIR").pipe(Config.option),
  home: Config.String("HOME").pipe(Config.option),
  userProfile: Config.String("USERPROFILE").pipe(Config.option),
}).pipe(
  Effect.mapError(
    () =>
      new ConfigError({
        message: "Could not resolve the fastCRW config directory",
      })
  )
);

const userConfigPath = Effect.gen(function* () {
  const dirs = yield* configDirs;
  const path = yield* Path.Path;
  const crw = nonBlank(dirs.crw);
  if (crw !== undefined) {
    return path.join(crw, "config.toml");
  }
  const home = nonBlank(dirs.home) ?? nonBlank(dirs.userProfile);
  return home === undefined
    ? undefined
    : path.join(home, ".config", "crw", "config.toml");
});

const decodeClientFile = Schema.decodeUnknownEffect(
  Schema.Struct({
    client: Schema.optionalKey(
      Schema.Struct({
        api_key: Schema.optionalKey(
          Schema.RedactedFromValue(Schema.String, { disallowEncode: true })
        ),
        api_url: Schema.optionalKey(Schema.String),
      })
    ),
  })
);

const unreadableFile = () =>
  new ConfigError({ message: "Could not read the fastCRW client config file" });

const readConfigText = Effect.fnUntraced(function* (
  filePath: string,
  optional: boolean
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(filePath).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      optional && error.reason._tag === "NotFound"
        ? Effect.succeedNone
        : Effect.fail(unreadableFile())
    )
  );
  if (Option.isNone(info)) {
    return;
  }
  if (info.value.type !== "File") {
    return yield* new ConfigError({
      message: "The fastCRW client config file must be a regular file",
    });
  }
  const tooLarge = new ConfigError({
    message: "The fastCRW client config file exceeds 1 MiB",
  });
  if (ByteSize.toBigInt(info.value.size) > BigInt(maxConfigBytes)) {
    return yield* tooLarge;
  }
  const bytes = yield* Stream.mkUint8Array(
    fs.stream(filePath, { bytesToRead: maxConfigBytes + 1 })
  ).pipe(Effect.mapError(unreadableFile));
  if (bytes.byteLength > maxConfigBytes) {
    return yield* tooLarge;
  }
  return yield* Effect.try({
    catch: () =>
      new ConfigError({
        message: "The fastCRW client config file must be UTF-8 text",
      }),
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  });
});

const readClient = Effect.fnUntraced(function* (
  explicitPath: string | undefined
) {
  const filePath = explicitPath ?? (yield* userConfigPath);
  if (filePath === undefined) {
    return;
  }
  const text = yield* readConfigText(filePath, explicitPath === undefined);
  if (text === undefined) {
    return;
  }
  const toml = yield* Effect.try({
    catch: () =>
      new ConfigError({
        message: "Invalid TOML in the fastCRW client config file",
      }),
    try: () => parse(text),
  });
  const config = yield* decodeClientFile(toml).pipe(
    Effect.mapError(
      () =>
        new ConfigError({
          message:
            "Invalid [client] settings; api_url and api_key must be strings",
        })
    )
  );
  return config.client;
});

const decodeEndpoint = Schema.decodeUnknownOption(ApiBaseUrlFromString);
const normalizeEndpoint = (raw: string | undefined): ApiBaseUrl | undefined =>
  raw === undefined ? undefined : Option.getOrUndefined(decodeEndpoint(raw));

const decodeKey = Schema.decodeUnknownEffect(ApiKeyFromString);
const decodeTimeout = Schema.decodeUnknownEffect(TimeoutMillis);

const invalidEndpoint = (
  source: "--api-url" | "CRW_API_URL" | "[client].api_url"
) =>
  new ConfigError({
    message: `Invalid ${source}: use an absolute HTTPS URL (HTTP only on loopback) with a safe base path and no credentials, query, or fragment`,
    ...(source === "--api-url" ? { usage: true } : {}),
  });

interface ClientSection {
  readonly api_url?: string;
  readonly api_key?: Redacted.Redacted<string>;
}

interface KeyCandidate {
  readonly key: Redacted.Redacted<string>;
  readonly endpoint: ApiBaseUrl | undefined;
  readonly source: "CRW_API_KEY" | "[client].api_key";
}

const nonEmptyKey = (key: Redacted.Redacted<string> | undefined) => {
  if (key === undefined) {
    return;
  }
  const text = Redacted.value(key).trim();
  return text === "" ? undefined : Redacted.make(text);
};

const keyCandidates = (
  env: {
    readonly key: Redacted.Redacted<string> | undefined;
    readonly url: string | undefined;
  },
  saved: ClientSection | undefined
): readonly KeyCandidate[] => {
  const candidates: KeyCandidate[] = [];
  const envBinding = env.url ?? saved?.api_url;
  if (env.key !== undefined) {
    candidates.push({
      endpoint: normalizeEndpoint(envBinding),
      key: env.key,
      source: "CRW_API_KEY",
    });
  }
  const savedKey = nonEmptyKey(saved?.api_key);
  if (savedKey !== undefined) {
    candidates.push({
      endpoint: normalizeEndpoint(saved?.api_url),
      key: savedKey,
      source: "[client].api_key",
    });
  }
  return candidates;
};

export const resolveConfig = Effect.fnUntraced(function* (
  options: ConfigOptions
): Effect.fn.Return<
  ResolvedConfig,
  ConfigError,
  FileSystem.FileSystem | Path.Path
> {
  const timeoutMs = yield* decodeTimeout(options.timeoutMs).pipe(
    Effect.mapError(
      () =>
        new ConfigError({
          message: `The request timeout must be a whole number of milliseconds between 1 and ${maxTimeoutMs}`,
        })
    )
  );
  const env = yield* connectionEnv;
  const overrideUrl = options.apiUrl ?? env.apiUrl;
  const overrideEndpoint = normalizeEndpoint(overrideUrl);
  if (overrideUrl !== undefined && overrideEndpoint === undefined) {
    return yield* invalidEndpoint(
      options.apiUrl === undefined ? "CRW_API_URL" : "--api-url"
    );
  }

  const envKeySent =
    env.apiKey !== undefined &&
    env.apiUrl !== undefined &&
    normalizeEndpoint(env.apiUrl) === overrideEndpoint;
  const saved =
    options.configPath !== undefined || !envKeySent
      ? yield* readClient(options.configPath)
      : undefined;
  const baseUrl = overrideEndpoint ?? normalizeEndpoint(saved?.api_url);
  if (baseUrl === undefined) {
    if (saved?.api_url !== undefined) {
      return yield* invalidEndpoint("[client].api_url");
    }
    return yield* new ConfigError({
      message:
        "No fastCRW API URL configured; use --api-url, CRW_API_URL, or [client].api_url",
    });
  }

  const candidates = keyCandidates({ key: env.apiKey, url: env.apiUrl }, saved);
  const selected = candidates.find(
    (candidate) => candidate.endpoint === baseUrl
  );
  if (selected === undefined) {
    const [unsent] = candidates;
    return unsent === undefined
      ? { baseUrl, timeoutMs }
      : { baseUrl, timeoutMs, unsentKeySource: unsent.source };
  }
  const apiKey = yield* decodeKey(Redacted.value(selected.key)).pipe(
    Effect.mapError(
      () =>
        new ConfigError({
          message: "Invalid fastCRW API key: use printable ASCII characters",
        })
    )
  );
  return { apiKey, baseUrl, timeoutMs };
});
