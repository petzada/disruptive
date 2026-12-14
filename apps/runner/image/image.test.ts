/**
 * Static checks of the runner image (the smoke itself runs on a built image: image/smoke.sh). They keep the
 * Dockerfile honest without Docker: pinned versions, a non-root final user, no host or desktop extras, and a smoke
 * that never starts the browser, logs in or calls a paid service.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
const smoke = readFileSync(join(root, "image/smoke.sh"), "utf8");
const gemini = JSON.parse(readFileSync(join(root, "image/gemini-system-settings.json"), "utf8")) as {
  general: { enableAutoUpdate: boolean; enableAutoUpdateNotification: boolean };
  privacy: { usageStatisticsEnabled: boolean };
  telemetry: { enabled: boolean };
};

/** Lines that are instructions, without comments. */
const instructions = dockerfile.split("\n").filter((line) => line.trim() && !line.trimStart().startsWith("#"));
const finalStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
const code = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

describe("gemini settings file and pinned versions in the smoke", () => {
  test("the settings file is root:root 0644, so the CLI does not skip it as insecure", () => {
    expect(finalStage).toContain(
      "COPY --chown=root:root --chmod=0644 apps/runner/image/gemini-system-settings.json /etc/gemini-cli/settings.json",
    );
    expect(code(smoke)).toContain('check_mode /etc/gemini-cli/settings.json "644 root root"');
    expect(code(smoke)).toContain("GEMINI_TELEMETRY_ENABLED");
  });

  test("the settings directory is created root:root 0755 before the COPY, so the bot can traverse it", () => {
    const mkdir = finalStage.indexOf("RUN install -d -o root -g root -m 0755 /etc/gemini-cli\n");
    const copy = finalStage.indexOf(
      "COPY --chown=root:root --chmod=0644 apps/runner/image/gemini-system-settings.json",
    );
    expect(mkdir).toBeGreaterThan(-1);
    expect(copy).toBeGreaterThan(mkdir);
    // And both modes are set again after the COPY, whatever the builder did to the parent directory.
    const after = finalStage.slice(copy);
    expect(after).toMatch(/chown root:root \/etc\/gemini-cli \/etc\/gemini-cli\/settings\.json/);
    expect(after).toMatch(/chmod 0755 \/etc\/gemini-cli\b(?!\/)/);
    expect(after).toMatch(/chmod 0644 \/etc\/gemini-cli\/settings\.json/);
    expect(code(smoke)).toContain('check_mode /etc/gemini-cli "755 root root"');
    expect(code(smoke).indexOf('check_mode /etc/gemini-cli "755 root root"')).toBeLessThan(
      code(smoke).indexOf('check_mode /etc/gemini-cli/settings.json "644 root root"'),
    );
  });

  test("git is checked by its Debian series, not by the word version", () => {
    expect(finalStage).toContain("DISRUPTIVE_EXPECT_GIT_SERIES=2.39");
    expect(code(smoke)).toContain('expect_series git "$DISRUPTIVE_EXPECT_GIT_SERIES" git --version');
    expect(code(smoke)).not.toContain('expect_version git "version"');
  });

  test("the smoke demands the versions pinned in the Dockerfile", () => {
    for (const [env, arg] of [
      ["DISRUPTIVE_EXPECT_CLAUDE_CODE", "CLAUDE_CODE_VERSION"],
      ["DISRUPTIVE_EXPECT_GEMINI_CLI", "GEMINI_CLI_VERSION"],
      ["DISRUPTIVE_EXPECT_AGENT_BROWSER", "AGENT_BROWSER_VERSION"],
    ]) {
      expect(finalStage).toContain(`${env}=\${${arg}}`);
      expect(code(smoke)).toContain(`"$${env}"`);
    }
    expect(finalStage).toContain("DISRUPTIVE_EXPECT_BUN=1.4.5");
  });
});

describe("runner image", () => {
  test("every base image and tool has an exact version", () => {
    const args = Object.fromEntries(
      instructions
        .filter((line) => line.startsWith("ARG ") && line.includes("="))
        .map((line) => line.slice(4).split("=") as [string, string]),
    );
    expect(args.BUN_IMAGE).toBe("oven/bun:1.4.5");
    // bookworm: the git series the smoke expects (2.39) comes from it.
    expect(args.NODE_IMAGE).toMatch(/^node:\d+\.\d+\.\d+-bookworm-slim$/);
    for (const name of [
      "CLAUDE_CODE_VERSION",
      "GEMINI_CLI_VERSION",
      "AGENT_BROWSER_VERSION",
      "PLAYWRIGHT_CORE_VERSION",
    ]) {
      expect(args[name]).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(dockerfile).not.toMatch(/:latest\b|@latest\b/);
    for (const line of instructions.filter((l) => l.startsWith("FROM ")))
      expect(line).toMatch(/^FROM \$\{[A-Z_]+\}( AS \w+)?$/);
    for (const pkg of ["@anthropic-ai/claude-code", "@google/gemini-cli", "agent-browser", "playwright-core"]) {
      expect(dockerfile).toMatch(new RegExp(`"${pkg}@\\$\\{[A-Z_]+\\}"`));
    }
  });

  test("the final stage runs as bot, with /home/bot, never root", () => {
    const users = finalStage.split("\n").filter((line) => line.startsWith("USER "));
    expect(users).toEqual(["USER bot"]);
    expect(finalStage).toContain("--home-dir /home/bot");
    expect(finalStage).toContain("HOME=/home/bot");
    expect(finalStage).toMatch(/WORKDIR \/home\/bot/);
    expect(finalStage.indexOf("USER bot")).toBeGreaterThan(finalStage.lastIndexOf("RUN "));
  });

  test("no desktop, VNC, sudo, ssh or open port", () => {
    expect(code(dockerfile)).not.toMatch(/\b(x11vnc|tigervnc|xvfb|novnc|xfce|openssh|sudo)\b/i);
    expect(instructions.some((line) => line.startsWith("EXPOSE"))).toBe(false);
  });

  test("CLIs ship with telemetry and self-update off", () => {
    for (const env of [
      "DISABLE_AUTOUPDATER=1",
      "DISABLE_TELEMETRY=1",
      "DISABLE_ERROR_REPORTING=1",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
      "GEMINI_TELEMETRY_ENABLED=false",
      "AGENT_BROWSER_NO_VERSION_CHECK=1",
    ]) {
      expect(dockerfile).toContain(env);
    }
    expect(gemini.general.enableAutoUpdate).toBe(false);
    expect(gemini.general.enableAutoUpdateNotification).toBe(false);
    expect(gemini.privacy.usageStatisticsEnabled).toBe(false);
    expect(gemini.telemetry.enabled).toBe(false);
  });

  test("the smoke checks user and binaries and never starts the browser or logs in", () => {
    for (const check of [
      "id -u",
      "id -un",
      "/home/bot",
      "sudo",
      "bun --version",
      "git --version",
      "claude --version",
      "gemini --version",
      "agent-browser --version",
      "ldd",
    ]) {
      expect(smoke).toContain(check);
    }
    // The browser is only inspected; no command of the smoke opens it, logs in or prompts a model.
    expect(code(smoke)).not.toMatch(
      /agent-browser (open|install|connect)|"\$chrome" --|chromium --|\blogin\b|claude -p|gemini -p/,
    );
  });

  test("the image copies only the runner bundle and the smoke into place", () => {
    expect(finalStage).toContain("COPY --from=build /repo/apps/runner/dist/ /opt/disruptive-runner/");
    expect(finalStage).toContain("COPY --chmod=0555 apps/runner/image/smoke.sh /opt/disruptive-runner/smoke.sh");
    expect(finalStage).toContain('CMD ["bun", "/opt/disruptive-runner/main.js"]');
  });
});
