/**
 * `commands.list` pieces: the frontmatter, the scan of temporary `.claude/` folders (project and user),
 * the merge with Claude Code's list, the probe and its cache (over a fake SDK). No network, no model.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { NotFound } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectService, type ProjectServiceShape } from "../project/ProjectService.ts";

import { createProbeCache, probeCommands } from "../provider/claude/claudeCommands.ts";
import { ProviderAdapter, type ProviderAdapterShape, type ProviderCommand } from "../provider/ProviderAdapter.ts";
import { ThreadService, type ThreadServiceShape } from "../thread/ThreadService.ts";
import { make as makeCommands, mergeCommands } from "./CommandsService.ts";
import { firstLine, oneLine, parseFrontmatter, projectRoots, scanCommands, userClaudeDir } from "./scan.ts";

let base: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-commands-test-")));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

describe("frontmatter", () => {
  test("plain, quoted and block values; the body after it", () => {
    const parsed = parseFrontmatter(
      [
        "---",
        "name: deploy",
        'description: "Publica: no staging" # comentário',
        "argument-hint: '<ambiente>'",
        "allowed-tools:",
        "  - Bash",
        "long: >",
        "  primeira linha",
        "  segunda linha",
        "---",
        "# Título",
        "corpo",
      ].join("\n"),
    );
    expect(parsed.fields.name).toBe("deploy");
    expect(parsed.fields.description).toBe("Publica: no staging");
    expect(parsed.fields["argument-hint"]).toBe("<ambiente>");
    expect(parsed.fields.long).toBe("primeira linha segunda linha");
    expect(parsed.body).toBe("# Título\ncorpo");
  });

  test("without frontmatter (or with CRLF and a BOM)", () => {
    expect(parseFrontmatter("só texto").fields).toEqual({});
    expect(parseFrontmatter("﻿---\r\ndescription: x\r\n---\r\nb").fields.description).toBe("x");
    expect(firstLine("\n\n## Revisa o PR\nmais")).toBe("Revisa o PR");
    expect(oneLine(`a\n  b ${"c".repeat(400)}`).length).toBeLessThanOrEqual(240);
  });
});

describe("scan", () => {
  test("project and user commands and skills, nearest first, user-invocable: false left out", async () => {
    const repo = join(base, "repo");
    const cwd = join(repo, "packages", "app");
    const user = join(base, "home", ".claude");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    write(
      join(repo, ".claude", "commands", "review-pr.md"),
      "---\ndescription: Revisa o PR\nargument-hint: <número>\n---\nCorpo",
    );
    write(join(repo, ".claude", "commands", "front", "componente.md"), "Cria um componente Solid\n\nmais");
    write(join(repo, ".claude", "commands", "notes.txt"), "não é comando");
    write(join(cwd, ".claude", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Publica\n---\n");
    write(join(repo, ".claude", "skills", "deploy", "SKILL.md"), "---\ndescription: o de cima, escondido\n---\n");
    write(
      join(repo, ".claude", "skills", "interna", "SKILL.md"),
      "---\ndescription: só o modelo\nuser-invocable: false\n---\n",
    );
    write(join(user, "skills", "resumo", "SKILL.md"), "---\ndescription: |\n  Resume a thread\n  em tópicos\n---\n");
    write(join(user, "commands", "review-pr.md"), "do usuário, escondido pelo do projeto");
    write(join(user, "commands", "standup.md"), "---\ndescription: Escreve o standup\n---\n");

    expect(projectRoots(cwd)).toEqual([cwd, join(repo, "packages"), repo]);
    const found = await scanCommands({ cwd, userDir: user });
    expect(found).toEqual([
      { name: "deploy", description: "Publica", kind: "skill", source: "project" },
      { name: "componente", description: "Cria um componente Solid", kind: "command", source: "project" },
      { name: "review-pr", description: "Revisa o PR", argumentHint: "<número>", kind: "command", source: "project" },
      { name: "resumo", description: "Resume a thread em tópicos", kind: "skill", source: "user" },
      { name: "standup", description: "Escreve o standup", kind: "command", source: "user" },
    ]);
  });

  test("a folder outside a repository is its own only project; missing folders list nothing", async () => {
    const lone = join(base, "lone");
    mkdirSync(lone, { recursive: true });
    expect(projectRoots(lone)).toEqual([lone]);
    expect(await scanCommands({ cwd: lone, userDir: join(base, "nobody") })).toEqual([]);
    expect(userClaudeDir({ CLAUDE_CONFIG_DIR: lone }, "/home/x")).toBe(lone);
    expect(userClaudeDir({}, base)).toBe(join(base, ".claude"));
  });
});

describe("merge", () => {
  test("built-ins first and winning; scanned, then plugins and Claude Code's own; hints filled in", () => {
    const merged = mergeCommands(
      [
        { name: "standup", description: "Escreve o standup", kind: "command", source: "user" },
        { name: "deploy", description: "", kind: "skill", source: "project" },
      ],
      [
        { name: "review", description: "Claude's review", builtin: true },
        { name: "init", description: "Initialize CLAUDE.md", builtin: true },
        { name: "deploy", description: "Deploys", argumentHint: "<env>", builtin: false },
        { name: "cloudflare:wrangler", description: "(cloudflare) Wrangler", builtin: false },
        { name: "bad name", description: "", builtin: false },
      ],
    );
    expect(merged.map((command) => `${command.source}:${command.name}`)).toEqual([
      "builtin:clear",
      "builtin:compact",
      "builtin:model",
      "builtin:permissions",
      "builtin:review",
      "project:deploy",
      "user:standup",
      "plugin:cloudflare:wrangler",
      "claude:init",
    ]);
    expect(merged.find((command) => command.name === "deploy")).toEqual({
      name: "deploy",
      description: "Deploys",
      source: "project",
      kind: "skill",
      argumentHint: "<env>",
    });
  });
});

describe("probe", () => {
  test("asks the commands without sending a message, then closes", async () => {
    let closed = false;
    let sent = 0;
    const fake = ((params: { prompt: AsyncIterable<unknown> }) => {
      void (async () => {
        for await (const _ of params.prompt) sent++;
      })();
      return {
        supportedCommands: async () => [
          { name: "init", description: "Init", argumentHint: "", builtin: true },
          { name: "x:y", description: "Plugin", argumentHint: " <a> " },
        ],
        close: () => {
          closed = true;
        },
        async *[Symbol.asyncIterator]() {},
      } as unknown as Query;
    }) as Parameters<typeof probeCommands>[0];
    const commands = await probeCommands(fake, { cwd: base });
    expect(commands).toEqual([
      { name: "init", description: "Init", builtin: true },
      { name: "x:y", description: "Plugin", argumentHint: "<a>", builtin: false },
    ]);
    expect(closed).toBe(true);
    expect(sent).toBe(0);
  });

  test("a probe that does not answer in time fails", async () => {
    const fake = (() =>
      ({
        supportedCommands: () => new Promise(() => {}),
        close: () => {},
        async *[Symbol.asyncIterator]() {},
      }) as unknown as Query) as Parameters<typeof probeCommands>[0];
    await expect(probeCommands(fake, { cwd: base }, 20)).rejects.toThrow("timed out");
  });

  test("the cache shares a running probe, keeps answers for a while and retries failures", async () => {
    let calls = 0;
    let clock = 0;
    let fail = true;
    const commands: ReadonlyArray<ProviderCommand> = [{ name: "init", description: "", builtin: true }];
    const cache = createProbeCache(
      async () => {
        calls++;
        if (fail) throw new Error("no claude");
        return commands;
      },
      1000,
      () => clock,
    );
    expect(await cache.get(base)).toEqual([]);
    fail = false;
    const [a, b] = await Promise.all([cache.get(base), cache.get(base)]);
    expect(a).toBe(commands);
    expect(b).toBe(commands);
    expect(calls).toBe(2);
    clock = 500;
    await cache.get(base);
    expect(calls).toBe(2);
    clock = 2000;
    await cache.get(base);
    expect(calls).toBe(3);
    cache.put(join(base, "other"), []);
    expect(await cache.get(join(base, "other"))).toEqual([]);
    expect(calls).toBe(3);
  });
});

describe("commands.list", () => {
  test("waits a little for Claude Code; past that, the last list of another folder without its project commands", async () => {
    const one = join(base, "svc-one");
    const two = join(base, "svc-two");
    write(join(one, ".claude", "commands", "local.md"), "do projeto um");
    mkdirSync(two, { recursive: true });
    const projects = [
      { id: "p1", path: one },
      { id: "p2", path: two },
    ];
    const slow = new Map<string, number>([
      [one, 0],
      [two, 200],
    ]);
    const adapter = {
      provider: "claude",
      status: () => Promise.reject(new Error("unused")),
      open: () => {
        throw new Error("unused");
      },
      commands: ({ cwd }: { cwd: string }) =>
        new Promise<ReadonlyArray<ProviderCommand>>((resolve) =>
          setTimeout(
            () =>
              resolve([
                { name: "local", description: "Claude sees it", builtin: false },
                { name: "init", description: "Init", builtin: true },
              ]),
            slow.get(cwd) ?? 0,
          ),
        ),
    } as unknown as ProviderAdapterShape;
    const services = Layer.mergeAll(
      Layer.succeed(ProjectService, { list: Effect.succeed(projects) } as unknown as ProjectServiceShape),
      Layer.succeed(ThreadService, { get: () => Effect.fail(new NotFound()) } as unknown as ThreadServiceShape),
      Layer.succeed(ProviderAdapter, adapter),
    );
    const service = await Effect.runPromise(
      makeCommands({ userDir: join(base, "nobody"), providerWaitMs: 50 }).pipe(Effect.provide(services)),
    );
    const list = (input: { projectId?: string; threadId?: string }) => Effect.runPromise(service.list(input));

    const first = await list({ projectId: "p1" });
    expect(
      first.filter((command) => command.source !== "builtin").map((command) => `${command.source}:${command.name}`),
    ).toEqual(["project:local", "claude:init"]);
    // Project two answers late: the list of project one, without its own `local`.
    const second = await list({ projectId: "p2" });
    expect(second.filter((command) => command.source !== "builtin").map((command) => command.name)).toEqual(["init"]);
    await expect(list({ projectId: "nope" })).rejects.toBeDefined();
  });
});
