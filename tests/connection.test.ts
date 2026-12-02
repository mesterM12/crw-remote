import { describe, expect, it } from "@effect/vitest";
import { Option, Redacted, Schema } from "effect";

import {
  ApiBaseUrl,
  ApiBaseUrlFromString,
  ApiKeyFromString,
  TimeoutMillis,
} from "../src/connection.js";

const decodeBase = Schema.decodeUnknownOption(ApiBaseUrlFromString);
const isBase = Schema.is(ApiBaseUrl);

describe("shared connection schemas", () => {
  it.each([
    ["https://SAVED.example:443/gateway/", "https://saved.example/gateway"],
    ["https://saved.example/", "https://saved.example"],
    ["http://localhost:8123", "http://localhost:8123"],
    ["http://127.1/x", "http://127.0.0.1/x"],
    ["http://[::1]:8123/base/", "http://[::1]:8123/base"],
  ])("canonicalizes %s", (raw, expected) => {
    const decoded = decodeBase(raw);
    expect(Option.getOrUndefined(decoded)).toBe(expected);
    expect(isBase(expected)).toBeTruthy();
    expect(Option.getOrUndefined(decodeBase(expected))).toBe(expected);
  });

  it.each([
    "https://saved.example/",
    "https://SAVED.example",
    "https://saved.example:443",
    "http://saved.example",
    "https://saved.example/a/../b",
    "",
  ])("rejects %j as an already-validated base URL", (raw) => {
    expect(isBase(raw)).toBeFalsy();
  });

  it("bounds timeouts to whole milliseconds that Node timers accept", () => {
    const isTimeout = Schema.is(TimeoutMillis);
    expect([1, 2_147_483_647].every(isTimeout)).toBeTruthy();
    expect([0, -1, 1.5, 2_147_483_648, Number.NaN].some(isTimeout)).toBeFalsy();
  });

  it("accepts only header-safe keys and keeps them redacted", () => {
    const decodeKey = Schema.decodeUnknownOption(ApiKeyFromString);
    const key = Option.getOrThrow(decodeKey("synthetic key-1"));
    expect(Redacted.value(key)).toBe("synthetic key-1");
    expect(String(key)).not.toContain("synthetic");
    for (const raw of ["", " padded", "line\nbreak", "naïve"]) {
      expect(Option.isNone(decodeKey(raw))).toBeTruthy();
    }
  });
});
