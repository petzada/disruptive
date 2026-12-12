import { describe, expect, test } from "bun:test";

import { isNetworkFailure, parseCloneTarget } from "./cloneTarget.ts";

describe("parseCloneTarget", () => {
  test("GitHub shorthand and GitHub URLs become owner/name", () => {
    expect(parseCloneTarget("petzada/disruptive")).toEqual({ name: "disruptive", github: "petzada/disruptive" });
    expect(parseCloneTarget(" https://github.com/petzada/disruptive.git ")).toEqual({
      name: "disruptive",
      github: "petzada/disruptive",
    });
    expect(parseCloneTarget("https://github.com/petzada/disruptive/")).toEqual({
      name: "disruptive",
      github: "petzada/disruptive",
    });
    expect(parseCloneTarget("git@github.com:marct-tecnologia/site.git")).toEqual({
      name: "site",
      github: "marct-tecnologia/site",
    });
  });

  test("other hosts keep their URL, without the login", () => {
    expect(parseCloneTarget("https://user:secret@gitlab.com/group/app.git")).toEqual({
      name: "app",
      url: "https://gitlab.com/group/app.git",
    });
    expect(parseCloneTarget("file:///C:/repos/local.git")).toEqual({
      name: "local",
      url: "file:///C:/repos/local.git",
    });
    expect(parseCloneTarget("git@gitlab.com:group/tool.git")).toEqual({
      name: "tool",
      url: "git@gitlab.com:group/tool.git",
    });
    expect(parseCloneTarget("ssh://git@host.example/srv/repo")).toEqual({
      name: "repo",
      url: "ssh://git@host.example/srv/repo",
    });
  });

  test("refuses what git should never be given", () => {
    for (const input of [
      "",
      "../evil",
      "ext::sh -c touch% /tmp/x",
      "--upload-pack=x",
      "C:\\repos\\app",
      "owner/..",
      "a b/c",
    ]) {
      expect(parseCloneTarget(input)).toBeUndefined();
    }
  });
});

test("isNetworkFailure tells an unreachable host from other failures", () => {
  expect(isNetworkFailure("fatal: unable to access 'https://x/': Could not resolve host: x")).toBe(true);
  expect(isNetworkFailure("fatal: unable to access 'http://127.0.0.1:9/': Failed to connect to 127.0.0.1")).toBe(true);
  expect(
    isNetworkFailure("fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403"),
  ).toBe(false);
  expect(isNetworkFailure("fatal: repository 'x' does not exist")).toBe(false);
});
