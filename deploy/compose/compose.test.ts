// Regras do deploy/compose.yaml (spec M2-01, issue #154) conferidas sem Docker, no `bun run check`.
// O teste com containers de verdade fica em test/integration.sh (precisa de Linux com Docker).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Healthcheck = { test?: string[] | string; disable?: boolean };
type DependsOn = Record<string, { condition: string; required?: boolean }>;
type Service = {
  image?: string;
  build?: unknown;
  profiles?: string[];
  ports?: (string | Record<string, unknown>)[];
  expose?: unknown;
  volumes?: (string | { source?: string; target?: string; type?: string })[];
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
  depends_on?: DependsOn;
  healthcheck?: Healthcheck;
  restart?: string;
  privileged?: boolean;
  pid?: string;
  ipc?: string;
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  environment?: Record<string, string>;
  secrets?: string[];
  devices?: unknown;
};
type Compose = {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; name?: string } | null>;
  volumes: Record<string, unknown>;
  secrets: Record<string, { file?: string; environment?: string }>;
  configs?: Record<string, { content?: string; file?: string }>;
};

const composePath = join(import.meta.dir, "..", "compose.yaml");
const raw = await Bun.file(composePath).text();
const compose = Bun.YAML.parse(raw) as Compose;
const services = compose.services;

// Serviços que ficam de pé (o runner só é preparado).
const longRunning = Object.entries(services).filter(([, s]) => !s.profiles?.length);

function networksOf(service: Service): string[] {
  if (!service.networks) return [];
  return Array.isArray(service.networks) ? service.networks : Object.keys(service.networks);
}

function isInternal(network: string): boolean {
  return compose.networks[network]?.internal === true;
}

// "${VAR:-padrão}" → padrão; "${VAR:-${OUTRA:?msg}}" também cai no padrão de fora.
function defaultImage(image: string): string {
  const match = /^\$\{[A-Z_]+:-(.*)\}$/.exec(image);
  return match?.[1] ?? image;
}

describe("deploy/compose.yaml", () => {
  test("tem os serviços da spec", () => {
    for (const name of ["postgres", "bots-server", "runner", "firecrawl-api", "firecrawl-redis"]) {
      expect(services[name]).toBeDefined();
    }
  });

  test("Postgres 17 com pgvector, extensão vector criada no primeiro init", () => {
    expect(defaultImage(services.postgres?.image ?? "")).toMatch(/^pgvector\/pgvector:\d+\.\d+\.\d+-pg17$/);
    expect(compose.configs?.["postgres-vector"]?.content).toContain("CREATE EXTENSION IF NOT EXISTS vector");
  });

  test("toda imagem tem versão e pode ser trocada por variável", () => {
    for (const [name, service] of Object.entries(services)) {
      const image = service.image ?? "";
      expect(image, name).toMatch(/^\$\{[A-Z_]+_IMAGE:-/);
      const fallback = defaultImage(image);
      expect(fallback, name).toMatch(/:[^:/]+$|@sha256:[0-9a-f]{64}$/);
      expect(fallback, name).not.toMatch(/:latest$/);
    }
    // As que o Firecrawl só publica como latest ficam fixadas por digest.
    for (const name of ["firecrawl-playwright", "firecrawl-nuq"]) {
      expect(defaultImage(services[name]?.image ?? ""), name).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
  });

  test("imagens do disruptive seguem DISRUPTIVE_VERSION", () => {
    expect(services["bots-server"]?.image).toContain("disruptive-bots-server:${DISRUPTIVE_VERSION:?");
    expect(services.runner?.image).toContain("disruptive-runner:${DISRUPTIVE_VERSION:?");
  });

  test("só o bots-server publica porta, e só em 127.0.0.1 para a porta interna 3000", () => {
    for (const [name, service] of Object.entries(services)) {
      if (name === "bots-server") continue;
      expect(service.ports, name).toBeUndefined();
    }
    const ports = services["bots-server"]?.ports ?? [];
    expect(ports).toHaveLength(1);
    expect(ports[0]).toMatch(/^127\.0\.0\.1:(\d+|\$\{DISRUPTIVE_HTTP_PORT:-3000\}):3000$/);
    expect(raw).not.toMatch(/0\.0\.0\.0:\d/);
    expect(raw).not.toContain("network_mode: host");
  });

  test("Postgres, Firecrawl e dependências ficam só em redes internas", () => {
    for (const name of ["postgres", "firecrawl-redis", "firecrawl-rabbitmq", "firecrawl-nuq"]) {
      const nets = networksOf(services[name] ?? {});
      expect(nets.length, name).toBeGreaterThan(0);
      for (const net of nets) expect(isInternal(net), `${name} em ${net}`).toBe(true);
    }
    // O Firecrawl e o Playwright leem páginas só pelo proxy de saída; o banco nunca fica nas redes deles.
    const pgNets = new Set(networksOf(services.postgres ?? {}));
    for (const name of ["firecrawl-api", "firecrawl-playwright", "firecrawl-redis", "firecrawl-rabbitmq"]) {
      for (const net of networksOf(services[name] ?? {})) expect(pgNets.has(net), `${name} vê o Postgres`).toBe(false);
    }
  });

  test("Firecrawl e Playwright sem rota direta para fora: só redes internas, saída pelo proxy (spec M4-04)", () => {
    expect(compose.networks["crawl-egress"]).toBeUndefined();
    expect(raw).not.toContain("crawl-egress");
    for (const name of ["firecrawl-api", "firecrawl-playwright"]) {
      const nets = networksOf(services[name] ?? {});
      expect(nets, name).toContain("crawl-proxy");
      for (const net of nets) expect(isInternal(net), `${name} em ${net}`).toBe(true);
      expect(services[name]?.ports, name).toBeUndefined();
      expect(services[name]?.expose, name).toBeUndefined();
      expect(services[name]?.network_mode, name).toBeUndefined();
    }
    // Só o edge (porta em loopback do bots-server) e a saída do egress-server não são internas.
    const external = Object.keys(compose.networks).filter((net) => !isInternal(net));
    expect(external.sort()).toEqual(["edge", "server-egress-out"]);
    // A rede do proxy do Firecrawl tem nome fixo: o mesmo do deploy/egress/compose.egress.yaml (outro projeto).
    expect(compose.networks["crawl-proxy"]?.name).toBe("${DISRUPTIVE_SCOPE:-disruptive}-crawl-proxy");
    // Ninguém além do Firecrawl e do Playwright entra nela (o proxy vem do compose dele).
    for (const [name, service] of Object.entries(services)) {
      if (name === "firecrawl-api" || name === "firecrawl-playwright") continue;
      expect(networksOf(service), name).not.toContain("crawl-proxy");
    }
  });

  test("Firecrawl e Playwright usam o proxy (alias egress) e NO_PROXY só tem serviços do Firecrawl", () => {
    const internal = new Set([
      "firecrawl-api",
      "firecrawl-playwright",
      "firecrawl-redis",
      "firecrawl-rabbitmq",
      "firecrawl-nuq",
      "localhost",
      "127.0.0.1",
    ]);
    for (const name of ["firecrawl-api", "firecrawl-playwright"]) {
      const env = services[name]?.environment ?? {};
      for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "PROXY_SERVER"])
        expect(env[key], `${name} ${key}`).toBe("http://egress:3128");
      expect(env.ALL_PROXY, name).toBeUndefined();
      for (const key of ["NO_PROXY", "no_proxy"]) {
        const entries = (env[key] ?? "").split(",").map((entry) => entry.trim());
        expect(entries.length, `${name} ${key}`).toBeGreaterThan(0);
        for (const entry of entries) expect(internal.has(entry), `${name} ${key}: ${entry}`).toBe(true);
      }
    }
    // O Firecrawl chega ao Playwright pela rede interna, fora do proxy.
    expect(services["firecrawl-api"]?.environment?.PLAYWRIGHT_MICROSERVICE_URL).toMatch(
      /^http:\/\/firecrawl-playwright:/,
    );
    // O bots-server fala com o Firecrawl pela rede crawl, nunca pela saída.
    expect(services["bots-server"]?.environment?.FIRECRAWL_URL).toBe("http://firecrawl-api:3002");
    expect(networksOf(services["bots-server"] ?? {})).toContain("crawl");
  });

  test("a rede de máquina é interna e não tem Postgres nem Firecrawl", () => {
    expect(isInternal("machines")).toBe(true);
    for (const [name, service] of Object.entries(services)) {
      if (name === "bots-server") continue;
      expect(networksOf(service), name).not.toContain("machines");
    }
  });

  test("o bots-server recebe DATABASE_URL por arquivo de segredo, sem senha no compose", () => {
    const server = services["bots-server"];
    expect(server?.environment?.DATABASE_URL).toBeUndefined();
    expect(server?.environment?.DATABASE_URL_FILE).toBe("/run/secrets/database_url");
    expect(server?.secrets).toContain("database_url");
    expect(server?.environment?.VAPID_PRIVATE_KEY).toBeUndefined();
    expect(server?.environment?.VAPID_PRIVATE_KEY_FILE).toBe("/run/secrets/vapid_private_key");
    expect(server?.secrets).toContain("vapid_private_key");
    expect(services.postgres?.environment?.POSTGRES_PASSWORD).toBeUndefined();
    expect(services.postgres?.environment?.POSTGRES_PASSWORD_FILE).toBe("/run/secrets/postgres_password");
    for (const secret of Object.values(compose.secrets)) {
      expect(secret.file).toMatch(/^\$\{DISRUPTIVE_SECRETS_DIR:-\/etc\/disruptive\/secrets\}\//);
      expect(secret.environment).toBeUndefined();
    }
  });

  test("nenhum serviço monta o socket do Docker, a chave mestra ou pastas do host fora do Vault", () => {
    expect(services["bots-server"]?.volumes).toContain("/run/disruptive-vault:/run/disruptive-vault:ro");
    expect(raw).not.toContain("docker.sock");
    expect(raw).not.toContain("master.key");
    for (const [name, service] of Object.entries(services)) {
      for (const volume of service.volumes ?? []) {
        const source = typeof volume === "string" ? volume.split(":")[0] : (volume.source ?? "");
        if (name === "bots-server" && volume === "/run/disruptive-vault:/run/disruptive-vault:ro") continue;
        expect(Object.keys(compose.volumes), `${name}: ${source}`).toContain(source);
      }
      expect(service.privileged, name).toBeUndefined();
      expect(service.pid, name).toBeUndefined();
      expect(service.devices, name).toBeUndefined();
      expect(service.cap_add, name).toBeUndefined();
      expect(service.security_opt, name).toContain("no-new-privileges:true");
    }
  });

  test("banco e logs persistem em volumes nomeados", () => {
    expect(services.postgres?.volumes).toContain("pgdata:/var/lib/postgresql/data");
    expect(services["bots-server"]?.volumes).toContain("logs:/var/log/disruptive");
  });

  test("serviços de pé têm healthcheck e reinício; dependências explícitas", () => {
    for (const [name, service] of longRunning) {
      expect(service.restart, name).toBe("unless-stopped");
      expect(service.healthcheck?.test, name).toBeDefined();
    }
    // O Playwright do Firecrawl é uma imagem Node: checa o próprio GET /health com o node da imagem.
    const playwrightCheck = services["firecrawl-playwright"]?.healthcheck?.test;
    expect(Array.isArray(playwrightCheck) ? playwrightCheck.slice(0, 2) : []).toEqual(["CMD", "node"]);
    expect(Array.isArray(playwrightCheck) ? playwrightCheck.join(" ") : "").toContain("/health");
    expect(services["bots-server"]?.healthcheck?.test?.join(" ")).toContain("http://127.0.0.1:3000/healthz");
    expect(services["bots-server"]?.depends_on?.postgres?.condition).toBe("service_healthy");
    expect(services["bots-server"]?.depends_on?.["firecrawl-api"]).toBeDefined();
    const fc = services["firecrawl-api"]?.depends_on ?? {};
    for (const dep of ["firecrawl-redis", "firecrawl-rabbitmq", "firecrawl-nuq"]) {
      expect(fc[dep]?.condition, dep).toBe("service_healthy");
    }
    expect(fc["firecrawl-playwright"]).toBeDefined();
  });

  test("a fila do Firecrawl usa o banco postgres (pg_cron) e fica separada do banco da aplicação", () => {
    const nuq = services["firecrawl-nuq"];
    expect(nuq?.environment?.POSTGRES_DB).toBe("postgres");
    expect(nuq?.environment?.POSTGRES_USER).toBe("postgres");
    const check = nuq?.healthcheck?.test;
    expect(Array.isArray(check) ? check.join(" ") : "").toContain("-U postgres -d postgres");
    const url = services["firecrawl-api"]?.environment?.NUQ_DATABASE_URL ?? "";
    expect(url).toMatch(
      /^postgres:\/\/postgres:\$\{FIRECRAWL_INTERNAL_PASSWORD:\?[^}]*\}@firecrawl-nuq:5432\/postgres$/,
    );
    // Container, volume e redes próprios: nada em comum com o Postgres do disruptive.
    expect(nuq?.volumes).toEqual(["firecrawl-nuq:/var/lib/postgresql/data"]);
    const appNets = new Set(networksOf(services.postgres ?? {}));
    for (const net of networksOf(nuq ?? {})) expect(appNets.has(net), net).toBe(false);
    expect(url).not.toContain("@postgres:");
  });

  test("o runner só é preparado: perfil próprio, sem rede e sem reinício", () => {
    const runner = services.runner;
    expect(runner?.profiles).toEqual(["runner"]);
    expect(runner?.network_mode).toBe("none");
    expect(runner?.restart).toBe("no");
    for (const [name, service] of longRunning) {
      expect(Object.keys(service.depends_on ?? {}), name).not.toContain("runner");
    }
  });

  test("o bots-server roda com raiz somente leitura e sem capacidades", () => {
    const server = services["bots-server"] as Service & { read_only?: boolean };
    expect(server.read_only).toBe(true);
    expect(server.cap_drop).toEqual(["ALL"]);
  });

  test("egress-server: proxy de saída só do bots-server, sem porta e com as portas da spec M4-01", () => {
    const egress = services["egress-server"] as Service & {
      read_only?: boolean;
      user?: string;
      sysctls?: Record<string, string>;
      labels?: Record<string, string>;
    };
    expect(egress.image).toMatch(/^\$\{EGRESS_PROXY_IMAGE:-.+disruptive-egress-proxy:\$\{DISRUPTIVE_VERSION:\?.+\}\}$/);
    expect(egress.ports).toBeUndefined();
    expect(egress.environment?.EGRESS_ALLOWED_PORTS).toBe("443,993,465,587");
    expect(egress.user).toBe("bun");
    expect(egress.read_only).toBe(true);
    expect(egress.cap_drop).toEqual(["ALL"]);
    expect(egress.sysctls?.["net.ipv4.ip_forward"]).toBe("0");
    expect(egress.labels?.["disruptive.role"]).toBe("egress-server");
    expect(networksOf(egress)).toEqual(["server-egress", "server-egress-out"]);
    expect(isInternal("server-egress")).toBe(true);
    expect(isInternal("server-egress-out")).toBe(false);
    // Só o bots-server alcança o proxy; ninguém mais entra na rede de saída dele.
    for (const [name, service] of Object.entries(services)) {
      if (name !== "bots-server" && name !== "egress-server")
        expect(networksOf(service), name).not.toContain("server-egress");
      if (name !== "egress-server") expect(networksOf(service), name).not.toContain("server-egress-out");
    }
    const server = services["bots-server"];
    expect(networksOf(server ?? {})).toContain("server-egress");
    expect(server?.environment?.EGRESS_SERVER_PROXY).toMatch(/^\$\{EGRESS_SERVER_PROXY-http:\/\/egress-server:3128\}$/);
    expect(server?.depends_on?.["egress-server"]?.condition).toBe("service_healthy");
  });

  test("o teste de integração só mira alvos próprios e não imprime endereços", async () => {
    const script = await Bun.file(join(import.meta.dir, "test", "integration.sh")).text();
    // Nenhum IP literal além do loopback (sem endereços de terceiros).
    const literals = script.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
    expect(literals.filter((ip) => !ip.startsWith("127."))).toEqual([]);
    // Mesmo cliente para controles positivos e negativos; nada de nc de outra imagem.
    expect(script).not.toMatch(/\bnc\b|busybox/);
    // Mensagens não interpolam endereços.
    const messages = [...script.matchAll(/\b(?:fail|ok) "([^"]*)"/g)].map((m) => m[1] ?? "");
    expect(messages.length).toBeGreaterThan(10);
    for (const message of messages) {
      expect(message).not.toMatch(/\$\{?(ip|pg_ip|target_ip|host_ips|bindings|health)\b/);
    }
  });

  // Só em Linux, o alvo do compose (a VPS). No runner Windows do CI o Docker é de containers Windows e lento.
  const docker = process.platform === "linux" && Bun.which("docker");
  test.skipIf(!docker)(
    "docker compose config valida com as imagens de teste",
    () => {
      const deployDir = join(import.meta.dir, "..");
      const secretsDir = mkdtempSync(join(tmpdir(), "dsr-compose-"));
      writeFileSync(join(secretsDir, "postgres-password"), "test-only");
      writeFileSync(join(secretsDir, "database-url"), "postgres://disruptive:test-only@postgres:5432/disruptive");
      writeFileSync(join(secretsDir, "vapid-private-key"), "01".repeat(32));
      const result = Bun.spawnSync(
        [
          "docker",
          "compose",
          "--project-directory",
          deployDir,
          "-f",
          join(deployDir, "compose.yaml"),
          "-f",
          join(import.meta.dir, "test", "compose.test.yaml"),
          "-f",
          join(import.meta.dir, "test", "compose.firecrawl-stub.yaml"),
          "--profile",
          "runner",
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
