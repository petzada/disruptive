// Regras do deploy/egress/compose.egress.yaml e da imagem do proxy (spec M2-03, issue #162), conferidas sem Docker.
// O teste com containers de verdade fica em test/integration.sh (precisa de Linux com Docker).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Service = {
  image?: string;
  ports?: unknown[];
  expose?: unknown;
  volumes?: unknown[];
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
  privileged?: boolean;
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  read_only?: boolean;
  user?: string;
  sysctls?: Record<string, string>;
  labels?: Record<string, string>;
  environment?: Record<string, string>;
  pid?: string;
  ipc?: string;
};
type Compose = {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; name?: string } | null>;
};

const compose = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "compose.egress.yaml")).text()) as Compose;
const dockerfile = await Bun.file(join(import.meta.dir, "..", "..", "apps", "egress-proxy", "Dockerfile")).text();
const proxy = compose.services["egress-proxy"] as Service;

describe("compose.egress.yaml", () => {
  test("só o proxy, sem porta publicada no host", () => {
    expect(Object.keys(compose.services)).toEqual(["egress-proxy"]);
    expect(proxy.ports ?? []).toEqual([]);
    expect(proxy.network_mode).toBeUndefined();
  });

  test("uma rede própria de saída, que não é interna, e a rede interna do Firecrawl (alias egress)", async () => {
    expect(proxy.networks).toEqual({ "egress-out": {}, "crawl-proxy": { aliases: ["egress"] } });
    expect(Object.keys(compose.networks)).toEqual(["egress-out", "crawl-proxy"]);
    expect(compose.networks["egress-out"]?.internal).not.toBe(true);
    // Spec M4-04: o Firecrawl só sai pelo proxy. A rede é interna e tem o mesmo nome fixo do deploy/compose.yaml.
    expect(compose.networks["crawl-proxy"]?.internal).toBe(true);
    const main = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "..", "compose.yaml")).text()) as Compose;
    expect(compose.networks["crawl-proxy"]?.name).toBe("${DISRUPTIVE_SCOPE:-disruptive}-crawl-proxy");
    expect(main.networks["crawl-proxy"]).toEqual(compose.networks["crawl-proxy"]);
  });

  test("sem root, raiz só leitura, sem capacidades nem privilégios, sem encaminhamento", () => {
    expect(proxy.user).toBe("bun");
    expect(proxy.read_only).toBe(true);
    expect(proxy.cap_drop).toEqual(["ALL"]);
    expect(proxy.cap_add).toBeUndefined();
    expect(proxy.privileged).not.toBe(true);
    expect(proxy.security_opt).toContain("no-new-privileges:true");
    expect(proxy.sysctls?.["net.ipv4.ip_forward"]).toBe("0");
    expect(proxy.pid).toBeUndefined();
    expect(proxy.ipc).toBeUndefined();
  });

  test("sem volumes (nem o socket do Docker) e sem segredos", () => {
    expect(proxy.volumes ?? []).toEqual([]);
    const env = JSON.stringify(proxy.environment ?? {}).toLowerCase();
    for (const word of ["token", "secret", "password", "key"]) expect(env).not.toContain(word);
  });

  test("imagem com versão e trocável por variável; rótulo para o launcher achar o container", () => {
    expect(proxy.image).toMatch(/^\$\{EGRESS_PROXY_IMAGE:-.+:\$\{DISRUPTIVE_VERSION:\?.+\}\}$/);
    expect(proxy.labels?.["disruptive.role"]).toBe("egress-proxy");
    expect(proxy.environment?.EGRESS_ALLOWED_PORTS).toBe("${EGRESS_ALLOWED_PORTS:-80,443}");
  });
});

describe("apps/egress-proxy/Dockerfile", () => {
  test("roda sem root, com healthcheck e sem dependências instaladas", () => {
    expect(dockerfile).toMatch(/^USER bun$/m);
    expect(dockerfile).toMatch(/^HEALTHCHECK /m);
    expect(dockerfile).not.toMatch(/bun install|apk add|apt-get/);
  });
});
