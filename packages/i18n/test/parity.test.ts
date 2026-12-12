import { describe, expect, test } from "bun:test";
import en from "../en.json";
import ptBR from "../pt-BR.json";
import { catalogs, checkParity, collectKeys, hasParity, locales, type MessageTree } from "../src/index.ts";

describe("catalog parity", () => {
  test("every locale has exactly the keys of pt-BR (plural forms included)", () => {
    for (const locale of locales) {
      const report = checkParity(catalogs["pt-BR"], catalogs[locale]);
      expect({ locale, ...report }).toEqual({ locale, missing: [], extra: [] });
    }
  });

  test("en.json and pt-BR.json have the same keys", () => {
    expect(collectKeys(en)).toEqual(collectKeys(ptBR));
  });

  test("includes the RPC contract errors (docs/contracts/ade-rpc.md)", () => {
    const keys = collectKeys(ptBR);
    for (const tag of [
      "NotFound",
      "NotAFolder",
      "GitError",
      "GitHubAuthMissing",
      "GitHubError",
      "ProviderNotInstalled",
      "ProviderNotLoggedIn",
      "WorktreeDirty",
      "Busy",
      "NoChanges",
      "NoRemote",
      "PushNonFastForward",
      "PushRejected",
      "HookFailed",
      "MergeConflict",
      "GitHubRateLimited",
    ]) {
      expect(keys).toContain(`errors.${tag}`);
    }
  });
});

describe("checkParity", () => {
  const reference: MessageTree = {
    app: { name: "disruptive" },
    shell: { newProject: "Novo projeto", count: { one: "{count} item", other: "{count} itens" } },
  };

  test("accepts an identical pair", () => {
    const report = checkParity(reference, structuredClone(reference));
    expect(hasParity(report)).toBe(true);
  });

  test("fails when a key is missing in en", () => {
    const enMissing: MessageTree = {
      app: { name: "disruptive" },
      shell: { count: { one: "{count} item", other: "{count} items" } },
    };
    const report = checkParity(reference, enMissing);
    expect(hasParity(report)).toBe(false);
    expect(report.missing).toEqual(["shell.newProject"]);
    expect(report.extra).toEqual([]);
  });

  test("fails when a plural form is missing", () => {
    const enMissingForm: MessageTree = {
      app: { name: "disruptive" },
      shell: { newProject: "New project", count: { other: "{count} items" } },
    };
    const report = checkParity(reference, enMissingForm);
    expect(report.missing).toEqual(["shell.count#one"]);
  });

  test("reports extra keys and a leaf that became a group", () => {
    const enExtra: MessageTree = {
      app: { name: { short: "disruptive" } },
      shell: { newProject: "New project", count: { one: "{count} item", other: "{count} items" }, more: "x" },
    };
    const report = checkParity(reference, enExtra);
    expect(report.missing).toEqual(["app.name"]);
    expect(report.extra).toEqual(["app.name.short", "shell.more"]);
  });
});
