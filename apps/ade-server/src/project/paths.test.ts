import { describe, expect, test } from "bun:test";

import { folderName, pathKey, withoutRemoteUrlCredentials } from "./paths.ts";

describe("pathKey", () => {
  test("on Windows, case and slashes do not matter", () => {
    expect(pathKey("c:/Dev/App/", "win32")).toBe("c:\\dev\\app");
    expect(pathKey("C:\\dev\\app", "win32")).toBe(pathKey("C:/DEV/APP", "win32"));
    expect(pathKey("C:\\", "win32")).toBe("c:\\");
  });

  test("elsewhere, the path is case-sensitive", () => {
    expect(pathKey("/home/me/App/", "linux")).toBe("/home/me/App");
    expect(pathKey("/home/me/App", "linux")).not.toBe(pathKey("/home/me/app", "linux"));
  });
});

test("folderName is the last segment", () => {
  expect(folderName("C:\\dev\\disruptive\\", "win32")).toBe("disruptive");
  expect(folderName("/srv/repos/app", "linux")).toBe("app");
});

describe("withoutRemoteUrlCredentials", () => {
  test("drops user and token from https URLs", () => {
    expect(withoutRemoteUrlCredentials("https://x-access-token:ghp_secret@github.com/o/r.git")).toBe(
      "https://github.com/o/r.git",
    );
  });
  test("keeps scp-style and ssh users", () => {
    expect(withoutRemoteUrlCredentials("git@github.com:o/r.git")).toBe("git@github.com:o/r.git");
    expect(withoutRemoteUrlCredentials("ssh://git:pw@github.com/o/r.git")).toBe("ssh://git@github.com/o/r.git");
  });
});
