// Regras do deploy/compose/gate.yaml (destino local do Funnel, issue #156), conferidas sem Docker.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Volume = { type?: string; source?: string; target?: string; read_only?: boolean };
type Service = {
  image?: string;
  command?: string[];
  network_mode?: string;
  networks?: unknown;
  ports?: unknown;
  expose?: unknown;
  volumes?: (string | Volume)[];
  environment?: Record<string, string>;
  secrets?: unknown;
  user?: string;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: unknown;
  security_opt?: string[];
  privileged?: boolean;
  restart?: string;
  healthcheck?: { test?: string[] };
  depends_on?: unknown;
};

// Referência de variável do compose, "${...}", sem placeholder de template no código.
const ref = (body: string): string => `\${${body}}`;

const deployDir = join(import.meta.dir, "..");
const raw = await Bun.file(join(import.meta.dir, "gate.yaml")).text();
const parsed = Bun.YAML.parse(raw) as { services: Record<string, Service> };
const compose = Bun.YAML.parse(await Bun.file(join(deployDir, "compose.yaml")).text()) as {
  services: Record<string, Service>;
};

describe("deploy/compose/gate.yaml", () => {
  const gate = parsed.services["ingress-gate"] as Service;

  test("só o gate, sem nome em comum com o compose principal", () => {
    expect(Object.keys(parsed.services)).toEqual(["ingress-gate"]);
    expect(compose.services["ingress-gate"]).toBeUndefined();
  });

  test("roda o gate.ts com o Bun da imagem do bots-server, na mesma versão", () => {
    expect(gate.image).toBe(compose.services["bots-server"]?.image);
    expect(gate.command).toEqual(["bun", "/opt/disruptive-gate/gate.ts"]);
  });

  test("rede do host sem porta publicada nem rede do compose: só o loopback, que o gate.ts impõe", () => {
    expect(gate.network_mode).toBe("host");
    expect(gate.ports).toBeUndefined();
    expect(gate.expose).toBeUndefined();
    expect(gate.networks).toBeUndefined();
    expect(gate.depends_on).toBeUndefined();
    expect(gate.environment?.INGRESS_GATE_PORT).toBe(ref("DISRUPTIVE_GATE_PORT:-3100"));
    expect(Object.keys(gate.environment ?? {}).some((key) => /HOST/.test(key))).toBe(false);
  });

  test("monta só o gate.ts e o socket de webhooks, somente leitura; sem segredo, socket do Docker ou chave mestra", () => {
    expect(gate.volumes).toEqual([
      "webhooks:/run/webhooks:ro",
      {
        type: "bind",
        source: ref("DISRUPTIVE_GATE_FILE:-/opt/disruptive/ingress/gate.ts"),
        target: "/opt/disruptive-gate/gate.ts",
        read_only: true,
      },
    ]);
    expect(gate.secrets).toBeUndefined();
    expect(raw).not.toContain("docker.sock");
    expect(raw).not.toContain("master.key");
    expect(raw).not.toContain("/etc/disruptive");
  });

  test("sem root, sem capacidades, raiz somente leitura", () => {
    expect(gate.user).toBe("bun");
    expect(gate.read_only).toBe(true);
    expect(gate.cap_drop).toEqual(["ALL"]);
    expect(gate.cap_add).toBeUndefined();
    expect(gate.privileged).toBeUndefined();
    expect(gate.security_opt).toContain("no-new-privileges:true");
    expect(gate.restart).toBe("unless-stopped");
  });

  test("saudável só com 404 e a identidade do gate, como as sondas do ingress.sh", () => {
    const check = (gate.healthcheck?.test ?? []).join(" ");
    expect(check).toContain("r.status===404");
    expect(check).toContain("x-disruptive-ingress");
    expect(check).toContain("'gate'");
    expect(check).toContain("http://127.0.0.1:");
  });

  test("o bots-server recebe BOTS_WEB_ORIGIN do install.sh, vazia por padrão", () => {
    expect(compose.services["bots-server"]?.environment?.BOTS_WEB_ORIGIN).toBe(ref("BOTS_WEB_ORIGIN:-"));
  });

  const docker = process.platform === "linux" && Bun.which("docker");
  test.skipIf(!docker)(
    "docker compose config valida o compose com o gate",
    () => {
      const secretsDir = mkdtempSync(join(tmpdir(), "dsr-gate-"));
      writeFileSync(join(secretsDir, "postgres-password"), "test-only");
      writeFileSync(join(secretsDir, "database-url"), "postgres://disruptive:test-only@postgres:5432/disruptive");
      const result = Bun.spawnSync(
        [
          "docker",
          "compose",
          "--project-directory",
          deployDir,
          "-f",
          join(deployDir, "compose.yaml"),
          "-f",
          join(import.meta.dir, "gate.yaml"),
          "config",
          "--quiet",
          "--no-path-resolution",
        ],
        {
          env: {
            ...process.env,
            DISRUPTIVE_VERSION: "test",
            DISRUPTIVE_SECRETS_DIR: secretsDir,
            FIRECRAWL_INTERNAL_PASSWORD: "test-only",
          },
        },
      );
      rmSync(secretsDir, { recursive: true, force: true });
      if (result.exitCode !== 0) console.error(result.stderr.toString());
      expect(result.exitCode).toBe(0);
    },
    60_000,
  );
});
