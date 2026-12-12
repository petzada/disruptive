import { describe, expect, test } from "bun:test";

import {
  backoffDelay,
  endpointSocketUrl,
  localEndpoint,
  makeObservable,
  parseEndpointUrl,
} from "../src/client/index.ts";
import { adeErrorTags, errorMessageKey, GitHubError, NotFound } from "../src/index.ts";

describe("backoffDelay", () => {
  test("grows exponentially and stops at 5 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map((attempt) => backoffDelay(attempt))).toEqual([
      250, 500, 1000, 2000, 4000, 5000, 5000, 5000,
    ]);
  });

  test("accepts other bounds", () => {
    expect(backoffDelay(3, { initialMs: 10, maxMs: 50 })).toBe(50);
    expect(backoffDelay(1, { initialMs: 10, maxMs: 50 })).toBe(20);
  });
});

describe("endpoints", () => {
  test("puts the token in ?token= and reads it back", () => {
    const endpoint = localEndpoint(4321, "ab".repeat(16));
    expect(endpoint.url).toBe("ws://127.0.0.1:4321/ws");
    const full = endpointSocketUrl(endpoint);
    expect(full).toBe(`ws://127.0.0.1:4321/ws?token=${"ab".repeat(16)}`);
    expect(parseEndpointUrl(full)).toEqual(endpoint);
  });

  test("refuses a URL without a token", () => {
    expect(() => parseEndpointUrl("ws://127.0.0.1:1/ws")).toThrow();
  });
});

describe("makeObservable", () => {
  test("notifies on change only, until unsubscribed", () => {
    const value = makeObservable("a");
    const seen: string[] = [];
    const stop = value.subscribe((next) => seen.push(next));
    value.set("a");
    value.set("b");
    stop();
    value.set("c");
    expect(seen).toEqual(["b"]);
    expect(value.get()).toBe("c");
  });
});

describe("errors", () => {
  test("every error has its _tag and an i18n key", () => {
    expect(new NotFound()._tag).toBe("NotFound");
    expect(errorMessageKey(new NotFound())).toEqual({ key: "errors.NotFound", vars: {} });
    expect(errorMessageKey(new GitHubError({ status: 404, message: "nope" }))).toEqual({
      key: "errors.GitHubError",
      vars: { status: 404, message: "nope" },
    });
    expect(adeErrorTags).toHaveLength(16);
  });
});
