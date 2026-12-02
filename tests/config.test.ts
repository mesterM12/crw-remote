import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import {
  ByteSize,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Redacted,
  Result,
  Runtime,
  Stream,
} from "effect";

import { resolveConfig } from "../src/config.js";

const savedFile = `[client]
api_url = "https://SAVED.example:443/gateway/"
api_key = "synthetic-saved-key"
telemetry = false

[renderer]
mode = "auto"
`;

interface SyntheticEntry {
  readonly type: FileSystem.File.Type;
  readonly size?: number;
  readonly bytes?: Uint8Array;
}

type Files = Record<string, string | SyntheticEntry>;

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    method,
    module: "FileSystem",
    pathOrDescriptor: path,
  });

const entryOf = (file: string | SyntheticEntry): SyntheticEntry =>
  typeof file === "string"
    ? { bytes: new TextEncoder().encode(file), type: "File" }
    : file;

const infoOf = (entry: SyntheticEntry): FileSystem.File.Info => ({
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 1n,
  gid: Option.none(),
  ino: Option.none(),
  mode: 0o600,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(entry.size ?? entry.bytes?.byteLength ?? 0),
  type: entry.type,
  uid: Option.none(),
});

const syntheticFs = (files: Files) =>
  FileSystem.makeNoop({
    stat(path) {
      const file = files[path];
      return file === undefined
        ? Effect.fail(notFound("stat", path))
        : Effect.succeed(infoOf(entryOf(file)));
    },
    stream(path, options) {
      const file = files[path];
      const bytes = file === undefined ? undefined : entryOf(file).bytes;
      if (bytes === undefined) {
        return Stream.fail(notFound("stream", path));
      }
      const limit =
        typeof options?.bytesToRead === "number"
          ? options.bytesToRead
          : bytes.byteLength;
      return Stream.make(bytes.subarray(0, limit));
    },
  });

const resolve = (
  options: Partial<Parameters<typeof resolveConfig>[0]> = {},
  env: Record<string, string> = {},
  files: Files = {}
) => {
  const syntheticEnv = ConfigProvider.fromEnvRecord({
    HOME: "/synthetic-home",
    ...env,
  });
  return resolveConfig({ timeoutMs: 4000, ...options }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, syntheticEnv),
    Effect.provideService(FileSystem.FileSystem, syntheticFs(files)),
    Effect.provide(Path.layer)
  );
};

const resolveOnDisk = (
  options: Partial<Parameters<typeof resolveConfig>[0]>,
  env: Record<string, string>
) =>
  resolveConfig({ timeoutMs: 4000, ...options }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(env)
    ),
    Effect.result
  );

const revealKey = (config: { apiKey?: Redacted.Redacted<string> }) =>
  config.apiKey === undefined ? undefined : Redacted.value(config.apiKey);

const failureOf = <A, E extends Error>(result: Result.Result<A, E>) => {
  if (Result.isFailure(result)) {
    return result.failure;
  }
  throw new Error("Expected config resolution to fail");
};

const failureMessage = <A, E extends Error>(result: Result.Result<A, E>) =>
  failureOf(result).message;

const exitCodeOf = <A, E extends Error>(result: Result.Result<A, E>) =>
  Runtime.getErrorExitCode(failureOf(result));

const defaultFile = { "/synthetic-home/.config/crw/config.toml": savedFile };

describe("remote config", () => {
  it.effect(
    "reads native [client] settings without using renderer or telemetry settings",
    () =>
      Effect.gen(function* () {
        const config = yield* resolve({}, {}, defaultFile);
        expect(config.baseUrl).toBe("https://saved.example/gateway");
        expect(config.timeoutMs).toBe(4000);
        expect(revealKey(config)).toBe("synthetic-saved-key");
        expect(String(config.apiKey)).not.toContain("synthetic-saved-key");
        expect(JSON.stringify(config)).not.toContain("synthetic-saved-key");
      })
  );

  it.effect(
    "selects --config, then CRW_USER_CONFIG_DIR, then HOME, and ignores XDG_CONFIG_HOME",
    () =>
      Effect.gen(function* () {
        const files = {
          ...defaultFile,
          "/explicit.toml": savedFile.replace(
            "SAVED.example",
            "explicit.example"
          ),
          "/native/config.toml": savedFile.replace(
            "SAVED.example",
            "native.example"
          ),
          "/xdg/crw/config.toml": savedFile.replace(
            "SAVED.example",
            "xdg.example"
          ),
        };
        const env = { CRW_USER_CONFIG_DIR: "/native", XDG_CONFIG_HOME: "/xdg" };
        const explicit = yield* resolve(
          { configPath: "/explicit.toml" },
          env,
          files
        );
        const native = yield* resolve({}, env, files);
        const xdg = yield* resolve({}, { XDG_CONFIG_HOME: "/xdg" }, files);
        expect(explicit.baseUrl).toBe("https://explicit.example/gateway");
        expect(native.baseUrl).toBe("https://native.example/gateway");
        expect(xdg.baseUrl).toBe("https://saved.example/gateway");
      })
  );

  it.effect(
    "prefers explicit URL over environment and environment over the file",
    () =>
      Effect.gen(function* () {
        const env = {
          CRW_API_KEY: "synthetic-env-key",
          CRW_API_URL: "https://env.example/base/",
        };
        const fromEnv = yield* resolve({}, env, defaultFile);
        const fromExplicit = yield* resolve(
          { apiUrl: "https://explicit.example" },
          env,
          defaultFile
        );
        expect(fromEnv.baseUrl).toBe("https://env.example/base");
        expect(revealKey(fromEnv)).toBe("synthetic-env-key");
        expect(fromExplicit.baseUrl).toBe("https://explicit.example");
        expect(revealKey(fromExplicit)).toBeUndefined();
      })
  );

  it.effect(
    "sends the saved key to its normalized endpoint, including base path",
    () =>
      Effect.gen(function* () {
        const matching = yield* resolve(
          { apiUrl: "https://saved.example/gateway" },
          {},
          defaultFile
        );
        expect(revealKey(matching)).toBe("synthetic-saved-key");
        expect(matching.unsentKeySource).toBeUndefined();
      })
  );

  it.effect("withholds the saved key from a different base path", () =>
    Effect.gen(function* () {
      const otherPath = yield* resolve(
        { apiUrl: "https://saved.example/other" },
        {},
        defaultFile
      );
      expect(revealKey(otherPath)).toBeUndefined();
      expect(otherPath.unsentKeySource).toBe("[client].api_key");
    })
  );

  it.effect("withholds the saved key from a different port", () =>
    Effect.gen(function* () {
      const otherPort = yield* resolve(
        {},
        { CRW_API_URL: "https://saved.example:8443/gateway/" },
        defaultFile
      );
      expect(revealKey(otherPort)).toBeUndefined();
    })
  );

  it.effect("withholds a saved key that has no saved URL to bind it to", () =>
    Effect.gen(function* () {
      const withoutSavedUrl = yield* resolve(
        { apiUrl: "https://saved.example/gateway" },
        {},
        {
          "/synthetic-home/.config/crw/config.toml":
            "[client]\napi_key = 'synthetic-unbound-key'",
        }
      );
      expect(revealKey(withoutSavedUrl)).toBeUndefined();
      expect(withoutSavedUrl.unsentKeySource).toBe("[client].api_key");
      expect(JSON.stringify(withoutSavedUrl)).not.toContain(
        "synthetic-unbound-key"
      );
    })
  );

  it.effect(
    "prefers an eligible environment key and never rebinds it to a different base path",
    () =>
      Effect.gen(function* () {
        const env = {
          CRW_API_KEY: "synthetic-env-key",
          CRW_API_URL: "https://ENV.example:443/gateway/",
        };
        const matching = yield* resolve(
          { apiUrl: "https://env.example/gateway" },
          env,
          defaultFile
        );
        const mismatch = yield* resolve(
          { apiUrl: "https://env.example/other" },
          env,
          defaultFile
        );
        const matchingSaved = yield* resolve(
          { apiUrl: "https://saved.example/gateway" },
          env,
          defaultFile
        );
        const invalidEnvUrl = yield* resolve(
          { apiUrl: "https://env.example/gateway" },
          { ...env, CRW_API_URL: "not a URL" },
          defaultFile
        );
        expect(revealKey(matching)).toBe("synthetic-env-key");
        expect(revealKey(mismatch)).toBeUndefined();
        expect(revealKey(matchingSaved)).toBe("synthetic-saved-key");
        expect(revealKey(invalidEnvUrl)).toBeUndefined();
      })
  );

  it.effect(
    "binds an environment key without an environment URL to the saved URL when one exists",
    () =>
      Effect.gen(function* () {
        const env = { CRW_API_KEY: "synthetic-env-key" };
        const fromFile = yield* resolve({}, env, defaultFile);
        const explicitSaved = yield* resolve(
          { apiUrl: "https://SAVED.example/gateway/" },
          env,
          defaultFile
        );
        const explicitOther = yield* resolve(
          { apiUrl: "https://explicit.example" },
          env,
          defaultFile
        );
        const explicitOtherConfig = yield* resolve(
          { apiUrl: "https://explicit.example", configPath: "/explicit.toml" },
          env,
          { "/explicit.toml": savedFile }
        );
        const invalidSavedUrl = yield* resolve(
          { apiUrl: "https://explicit.example" },
          env,
          {
            "/synthetic-home/.config/crw/config.toml":
              "[client]\napi_url = 'http://saved.example'",
          }
        );
        expect(revealKey(fromFile)).toBe("synthetic-env-key");
        expect(revealKey(explicitSaved)).toBe("synthetic-env-key");
        expect(revealKey(explicitOther)).toBeUndefined();
        expect(revealKey(explicitOtherConfig)).toBeUndefined();
        expect(revealKey(invalidSavedUrl)).toBeUndefined();
      })
  );

  it.effect(
    "never sends an environment key without an authoritative URL to --api-url",
    () =>
      Effect.gen(function* () {
        const env = { CRW_API_KEY: "synthetic-env-key" };
        const withoutFile = yield* resolve(
          { apiUrl: "https://explicit.example" },
          env
        );
        const keyOnlyFile = yield* resolve(
          { apiUrl: "https://explicit.example" },
          env,
          {
            "/synthetic-home/.config/crw/config.toml":
              "[client]\napi_key = 'synthetic-saved-key'",
          }
        );
        expect(revealKey(withoutFile)).toBeUndefined();
        expect(withoutFile.unsentKeySource).toBe("CRW_API_KEY");
        expect(revealKey(keyOnlyFile)).toBeUndefined();
        expect(keyOnlyFile.unsentKeySource).toBe("CRW_API_KEY");
        for (const config of [withoutFile, keyOnlyFile]) {
          expect(JSON.stringify(config)).not.toContain("synthetic-env-key");
          expect(JSON.stringify(config)).not.toContain("synthetic-saved-key");
        }
      })
  );

  it.effect(
    "keeps an unpaired environment key on the official saved endpoint when XDG points elsewhere",
    () =>
      Effect.gen(function* () {
        const config = yield* resolve(
          { apiUrl: "https://other-host.example" },
          {
            CRW_API_KEY: "synthetic-env-key",
            XDG_CONFIG_HOME: "/synthetic-missing-xdg",
          },
          defaultFile
        );
        expect(config.baseUrl).toBe("https://other-host.example");
        expect(config.apiKey).toBeUndefined();
        expect(config.unsentKeySource).toBe("CRW_API_KEY");
        expect(JSON.stringify(config)).not.toContain("synthetic-env-key");
        expect(JSON.stringify(config)).not.toContain("synthetic-saved-key");
      })
  );

  it.effect(
    "binds the environment key to CRW_API_URL even when --api-url names the saved endpoint",
    () =>
      Effect.gen(function* () {
        const config = yield* resolve(
          { apiUrl: "https://saved.example/gateway" },
          {
            CRW_API_KEY: "synthetic-env-key",
            CRW_API_URL: "https://env.example",
          },
          defaultFile
        );
        expect(revealKey(config)).toBe("synthetic-saved-key");
        expect(config.unsentKeySource).toBeUndefined();
      })
  );

  it.effect("honors CRW_USER_CONFIG_DIR over HOME and USERPROFILE", () =>
    Effect.gen(function* () {
      const config = yield* resolve(
        {},
        {
          CRW_USER_CONFIG_DIR: "/synthetic-crw-dir",
          USERPROFILE: "/synthetic-profile",
        },
        {
          ...defaultFile,
          "/synthetic-crw-dir/config.toml": savedFile.replace(
            "SAVED.example",
            "dir.example"
          ),
        }
      );
      expect(config.baseUrl).toBe("https://dir.example/gateway");
      expect(revealKey(config)).toBe("synthetic-saved-key");
    })
  );

  it.effect(
    "treats empty or whitespace-only discovery variables as unset",
    () =>
      Effect.gen(function* () {
        const files = {
          ...defaultFile,
          "/config.toml": savedFile.replace("SAVED.example", "cwd.example"),
          "/synthetic-profile/.config/crw/config.toml": savedFile.replace(
            "SAVED.example",
            "profile.example"
          ),
          "config.toml": savedFile.replace("SAVED.example", "cwd.example"),
        };
        const emptyDir = yield* resolve({}, { CRW_USER_CONFIG_DIR: "" }, files);
        const blankDir = yield* resolve(
          {},
          { CRW_USER_CONFIG_DIR: "  " },
          files
        );
        const profile = yield* resolve(
          {},
          { HOME: " ", USERPROFILE: "/synthetic-profile" },
          files
        );
        const nowhere = yield* Effect.result(
          resolve({}, { HOME: "", USERPROFILE: "\t" }, files)
        );
        expect(emptyDir.baseUrl).toBe("https://saved.example/gateway");
        expect(blankDir.baseUrl).toBe("https://saved.example/gateway");
        expect(profile.baseUrl).toBe("https://profile.example/gateway");
        expect(failureMessage(nowhere)).toContain("No fastCRW API URL");
      })
  );

  it.effect("treats a whitespace-only CRW_API_URL as unset", () =>
    Effect.gen(function* () {
      const blankUrl = yield* resolve(
        {},
        { CRW_API_KEY: "synthetic-env-key", CRW_API_URL: "  " },
        defaultFile
      );
      expect(blankUrl.baseUrl).toBe("https://saved.example/gateway");
      expect(revealKey(blankUrl)).toBe("synthetic-env-key");
    })
  );

  it.effect("treats an empty CRW_API_URL as unset", () =>
    Effect.gen(function* () {
      const emptyUrl = yield* resolve({}, { CRW_API_URL: "" }, defaultFile);
      expect(emptyUrl.baseUrl).toBe("https://saved.example/gateway");
      expect(revealKey(emptyUrl)).toBe("synthetic-saved-key");
    })
  );

  it.effect("treats a whitespace-only CRW_API_KEY as unset", () =>
    Effect.gen(function* () {
      const blankKey = yield* resolve({}, { CRW_API_KEY: " \t " }, defaultFile);
      expect(revealKey(blankKey)).toBe("synthetic-saved-key");
      expect(blankKey.unsentKeySource).toBeUndefined();
    })
  );

  it.effect(
    "trims surrounding whitespace from CRW_API_URL and CRW_API_KEY",
    () =>
      Effect.gen(function* () {
        const trimmed = yield* resolve(
          {},
          {
            CRW_API_KEY: "  synthetic-env-key  ",
            CRW_API_URL: "  https://env.example  ",
          }
        );
        expect(trimmed.baseUrl).toBe("https://env.example");
        expect(revealKey(trimmed)).toBe("synthetic-env-key");
      })
  );

  it.effect("returns the canonical endpoint form used for key binding", () =>
    Effect.gen(function* () {
      const config = yield* resolve(
        { apiUrl: "http://127.1:80/Base/" },
        {},
        {}
      );
      expect(config.baseUrl).toBe("http://127.0.0.1/Base");
    })
  );

  it.effect.each([
    "http://localhost:8123/base",
    "http://127.0.0.2:8123/base",
    "http://[::1]:8123/base",
  ])("allows loopback HTTP (%s)", (apiUrl) =>
    Effect.gen(function* () {
      expect((yield* resolve({ apiUrl })).baseUrl).toBe(apiUrl);
    })
  );

  it.effect.each([
    "http://outside.example",
    "http://localhost.outside.example",
    "ftp://outside.example",
    "https:outside.example",
    "https://user:synthetic-url-secret@outside.example",
    "https://@outside.example",
    "https://outside.example?",
    "https://outside.example#",
    "https://outside.example?key=synthetic-url-secret",
    "https://outside.example#synthetic-url-secret",
    "",
  ])(
    "rejects unsafe explicit URLs without fallback or value disclosure (%s)",
    (apiUrl) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(
          resolve(
            { apiUrl },
            { CRW_API_URL: "https://env.example" },
            defaultFile
          )
        );
        const message = failureMessage(result);
        expect(message).toContain("Invalid --api-url");
        expect(message).not.toContain("synthetic-url-secret");
        expect(exitCodeOf(result)).toBe(2);
      })
  );

  it.effect.each([
    "/tenant/../gateway",
    "/tenant/./gateway",
    "/tenant/%2e%2e/gateway",
    "/tenant/%252e%252e/gateway",
    "/tenant%2fgateway",
    "/tenant%252fgateway",
    "/tenant%5cgateway",
    "/tenant\\gateway",
    "/tenant//gateway",
    "/tenant//",
    "/tenant;gateway",
    "/tenant/gatéway",
    "/gateway/\u0000",
  ])("rejects ambiguous path syntax before binding credentials (%j)", (path) =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        resolve({ apiUrl: `https://saved.example${path}` }, {}, defaultFile)
      );
      expect(failureMessage(result)).toContain("Invalid --api-url");
    })
  );

  it.effect(
    "never binds a saved key from an endpoint with ambiguous path syntax",
    () =>
      Effect.gen(function* () {
        const files = {
          "/synthetic-home/.config/crw/config.toml": savedFile.replace(
            "/gateway/",
            "/tenant/%2E%2E/gateway/"
          ),
        };
        const config = yield* resolve(
          { apiUrl: "https://saved.example/gateway" },
          {},
          files
        );
        expect(revealKey(config)).toBeUndefined();
        expect(
          failureMessage(yield* Effect.result(resolve({}, {}, files)))
        ).toContain("Invalid [client].api_url");
      })
  );

  it.effect("requires a valid configured URL even with a key", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.result(
        resolve({}, { CRW_API_KEY: "synthetic-env-key" })
      );
      const invalidEnv = yield* Effect.result(
        resolve({}, { CRW_API_URL: "http://env.example" }, defaultFile)
      );
      const wrongDir = yield* Effect.result(
        resolve({}, { CRW_USER_CONFIG_DIR: "/missing" }, defaultFile)
      );
      const invalidSaved = yield* Effect.result(
        resolve(
          {},
          {},
          {
            "/synthetic-home/.config/crw/config.toml":
              "[client]\napi_url = 'http://saved.example'",
          }
        )
      );
      expect(failureMessage(missing)).toContain("No fastCRW API URL");
      expect(failureMessage(invalidEnv)).toContain("Invalid CRW_API_URL");
      expect(failureMessage(wrongDir)).toContain("No fastCRW API URL");
      expect(failureMessage(invalidSaved)).toContain(
        "Invalid [client].api_url"
      );
      for (const result of [missing, invalidEnv, wrongDir, invalidSaved]) {
        expect(exitCodeOf(result)).toBe(1);
      }
    })
  );

  it.effect(
    "reports file and key errors without printing paths, TOML, or secrets",
    () =>
      Effect.gen(function* () {
        const configPath = "/synthetic-private-path.toml";
        const unreadable = yield* Effect.result(resolve({ configPath }));
        const broken = yield* Effect.result(
          resolve(
            { configPath },
            {},
            { [configPath]: '[client]\napi_key = "synthetic-secret' }
          )
        );
        const wrongType = yield* Effect.result(
          resolve(
            { configPath },
            {},
            { [configPath]: '[client]\napi_url = ["synthetic-secret"]' }
          )
        );
        const invalidKey = yield* Effect.result(
          resolve(
            {},
            {
              CRW_API_KEY: "synthetic-secret\nunsafe",
              CRW_API_URL: "https://explicit.example",
            }
          )
        );
        const messages = [unreadable, broken, wrongType, invalidKey].map(
          failureMessage
        );
        expect(messages).toStrictEqual([
          expect.stringContaining("Could not read"),
          expect.stringContaining("Invalid TOML"),
          expect.stringContaining("Invalid [client]"),
          expect.stringContaining("Invalid fastCRW API key"),
        ]);
        for (const message of messages) {
          expect(message).not.toContain("synthetic-secret");
          expect(message).not.toContain(configPath);
        }
      })
  );

  it.effect.each([
    [
      "a directory",
      { type: "Directory" } as SyntheticEntry,
      "must be a regular file",
    ],
    ["a FIFO", { type: "FIFO" } as SyntheticEntry, "must be a regular file"],
    [
      "a file over 1 MiB",
      { size: 1024 * 1024 + 1, type: "File" } as SyntheticEntry,
      "exceeds 1 MiB",
    ],
    [
      "a file that grew after stat",
      {
        bytes: new Uint8Array(1024 * 1024 + 8).fill(0x20),
        size: 10,
        type: "File",
      } as SyntheticEntry,
      "exceeds 1 MiB",
    ],
    [
      "invalid UTF-8",
      { bytes: new Uint8Array([0xff, 0xfe]), type: "File" } as SyntheticEntry,
      "must be UTF-8 text",
    ],
  ] as const)(
    "rejects a config file that is %s with a fixed message",
    ([, entry, expected]) =>
      Effect.gen(function* () {
        const configPath = "/synthetic-private-path.toml";
        const explicit = yield* Effect.result(
          resolve({ configPath }, {}, { [configPath]: entry })
        );
        const discovered = yield* Effect.result(
          resolve(
            { apiUrl: "https://explicit.example" },
            {},
            { "/synthetic-home/.config/crw/config.toml": entry }
          )
        );
        for (const result of [explicit, discovered]) {
          const message = failureMessage(result);
          expect(message).toContain(expected);
          expect(message).not.toContain(configPath);
          expect(exitCodeOf(result)).toBe(1);
        }
      })
  );

  it.effect("accepts a config file of exactly 1 MiB", () =>
    Effect.gen(function* () {
      const text = `${savedFile}#`.padEnd(1024 * 1024, "#");
      const config = yield* resolve(
        {},
        {},
        {
          "/synthetic-home/.config/crw/config.toml": text,
        }
      );
      expect(config.baseUrl).toBe("https://saved.example/gateway");
    })
  );

  it.effect(
    "reads a symlinked regular config file and rejects a directory on disk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({
          prefix: "crw-remote-config-",
        });
        const target = path.join(dir, "managed.toml");
        const crwDir = path.join(dir, "crw");
        yield* fs.writeFileString(target, savedFile);
        yield* fs.makeDirectory(crwDir);
        yield* fs.symlink(target, path.join(crwDir, "config.toml"));
        yield* fs.makeDirectory(path.join(dir, "directory.toml"));
        const linked = yield* resolveOnDisk(
          {},
          { CRW_USER_CONFIG_DIR: crwDir }
        );
        const directory = yield* resolveOnDisk(
          { configPath: path.join(dir, "directory.toml") },
          {}
        );
        expect(Result.isSuccess(linked) && linked.success.baseUrl).toBe(
          "https://saved.example/gateway"
        );
        expect(failureMessage(directory)).toContain("must be a regular file");
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Path.layer)))
  );
});
