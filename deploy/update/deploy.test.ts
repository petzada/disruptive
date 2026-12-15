import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const workflow = readFileSync(join(import.meta.dir, "../../.github/workflows/deploy.yml"), "utf8");
type Job = {
  if?: string;
  needs?: string;
  permissions: Record<string, string>;
  steps: { uses?: string; run?: string; with?: Record<string, string> }[];
};

test("só tags do repositório principal chegam à publicação e aos secrets", () => {
  const { on, jobs } = Bun.YAML.parse(workflow) as {
    on: unknown;
    jobs: Record<"validate" | "publish" | "deploy", Job>;
  };
  expect(on).toEqual({ push: { tags: ["v*"] } });
  expect(jobs.validate.if).toContain("github.repository == 'petzada/disruptive'");
  expect(jobs.validate.steps.at(-1)?.run).toContain("git merge-base --is-ancestor HEAD refs/remotes/origin/main");
  expect(jobs.publish.needs).toBe("validate");
  expect(jobs.deploy.needs).toBe("publish");
  expect(jobs.validate.permissions).toEqual({ contents: "read" });
  expect(jobs.publish.permissions).toEqual({ contents: "read", packages: "write" });
  expect(jobs.deploy.permissions).toEqual({ contents: "read" });
  for (const job of Object.values(jobs)) {
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
  }
  const action = jobs.deploy.steps.find((step) => step.with?.repository === "tailscale/github-action");
  expect(action?.with?.ref).toMatch(/^[a-f0-9]{40}$/);
  expect(JSON.stringify(jobs.deploy.steps[0])).toContain(
    "secrets.TS_OAUTH_CLIENT_ID != '' && secrets.TS_OAUTH_SECRET != ''",
  );
  expect(jobs.deploy.steps[0]?.run).toContain("exit 1");
  expect(workflow).toContain("INPUT_TAGS=tag:ci");
});

const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : Bun.which("bash");
const python = Bun.which(process.platform === "win32" ? "python" : "python3");

for (const [name, binary, args] of [
  ["comando restrito e destino isolado", python, ["-B", "test_trigger.py"]],
  ["manifesto com histórico de migrações", bash, ["test-manifest.sh"]],
] as const) {
  test.skipIf(!binary || !existsSync(binary))(
    name,
    () => {
      if (!binary) throw new Error("Executável ausente");
      const result = Bun.spawnSync([binary, ...args], { cwd: import.meta.dir, stderr: "inherit" });
      expect(result.exitCode).toBe(0);
    },
    30_000,
  );
}
