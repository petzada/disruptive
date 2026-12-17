// O proxy de saída nos dois fluxos de deploy da VPS (issue #325), conferido sem Docker: o install.sh (pela etapa
// deploy/bootstrap/bootstrap.sh) e a atualização por tag (deploy/update/update.sh, disparada pelo workflow de deploy).
// Depois da #322, o Firecrawl só sai pela rede crawl-proxy através do egress-proxy: sem ele de pé antes, fica sem internet.
// O comportamento (ordem real das chamadas, falha fechada e repetição) fica em bootstrap.test.ts e update/test.sh.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

type Service = {
  networks?: string[] | Record<string, { aliases?: string[] } | null>;
  labels?: Record<string, string>;
  depends_on?: unknown;
};
type Compose = {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; name?: string } | null>;
};

const DEPLOY = join(import.meta.dir, "..");
const read = (...parts: string[]): Promise<string> => Bun.file(join(DEPLOY, ...parts)).text();
const main = Bun.YAML.parse(await read("compose.yaml")) as Compose;
const egress = Bun.YAML.parse(await read("egress", "compose.egress.yaml")) as Compose;
const install = await Bun.file(join(DEPLOY, "..", "install.sh")).text();
const bootstrap = await read("bootstrap", "bootstrap.sh");
const update = await read("update", "update.sh");

/** Corpo de uma função de shell `nome() {` até a primeira `}` sozinha na linha. */
function body(script: string, name: string): string {
  const start = script.indexOf(`\n${name}() {\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = script.indexOf("\n}\n", start + 1);
  return script.slice(start, end);
}

/** Posição de um trecho, que precisa existir. */
function at(text: string, needle: string | RegExp): number {
  const index = typeof needle === "string" ? text.indexOf(needle) : text.search(needle);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

const networksOf = (service: Service | undefined): string[] =>
  Array.isArray(service?.networks) ? service.networks : Object.keys(service?.networks ?? {});

describe("rede crawl-proxy entre os dois projetos", () => {
  test("Firecrawl e Playwright só saem pela crawl-proxy; o proxy entra nela com o alias egress", () => {
    for (const name of ["firecrawl-api", "firecrawl-playwright"]) {
      expect(networksOf(main.services[name])).toContain("crawl-proxy");
    }
    const proxy = egress.services["egress-proxy"];
    expect(proxy?.networks).toMatchObject({ "crawl-proxy": { aliases: ["egress"] } });
    expect(main.services["egress-proxy"]).toBeUndefined();
  });

  test("mesma rede interna, com o mesmo nome fixo, nos dois arquivos", () => {
    expect(main.networks["crawl-proxy"]).toEqual({
      name: "${DISRUPTIVE_SCOPE:-disruptive}-crawl-proxy",
      internal: true,
    });
    expect(egress.networks["crawl-proxy"]).toEqual(main.networks["crawl-proxy"]);
  });

  test("o proxy leva os rótulos que o launcher procura, sem depender do compose.launcher.yaml", () => {
    expect(egress.services["egress-proxy"]?.labels).toEqual({
      "disruptive.role": "egress-proxy",
      "disruptive.scope": "${DISRUPTIVE_SCOPE:-disruptive}",
    });
  });
});

describe("install.sh (etapa de bootstrap)", () => {
  test("o install.sh roda o bootstrap, que leva o compose do proxy para /opt/disruptive", () => {
    expect(install).toContain("deploy/bootstrap/bootstrap.sh");
    expect(install).toContain('bootstrap_main apply "$here"');
    expect(bootstrap).toContain('local EGRESS_FILE="$DEPLOY_DIR/egress/compose.egress.yaml"');
    expect(body(bootstrap, "bs_prereqs")).toContain('"$BS_DIST/deploy/egress/compose.egress.yaml"');
    const deployFiles = body(bootstrap, "bs_deploy_files");
    expect(deployFiles).toMatch(/for dir in [^;]*\begress\b/);
    expect(deployFiles).toMatch(/for src in [^;]*\begress\/compose\.egress\.yaml\b/);
    expect(body(bootstrap, "bs_state_dirs")).toContain('"$DEPLOY_DIR/egress"');
    expect(body(bootstrap, "bs_state_files")).toContain('"$EGRESS_FILE"');
  });

  test("projeto próprio, só com o compose.env (sem segredos)", () => {
    const run = body(bootstrap, "bs_egress");
    expect(bootstrap).toContain('local EGRESS_PROJECT="$PROJECT-egress"');
    expect(run).toContain('-p "$EGRESS_PROJECT"');
    expect(run).toContain('--env-file "$ENV_FILE"');
    expect(run).toContain('-f "$EGRESS_FILE"');
    expect(run).not.toContain("FIRECRAWL_ENV");
    expect(run).not.toContain("SECRETS_DIR");
    expect(run).not.toContain('compose.yaml"');
  });

  test("imagem do proxy construída e fixada no compose.env", () => {
    const images = body(bootstrap, "bs_images");
    expect(images).toContain("BS_EGRESS_IMAGE=${EGRESS_PROXY_IMAGE:-disruptive-egress-proxy:$BS_VERSION}");
    expect(images).toContain('bs_build_image egress-proxy "$BS_EGRESS_IMAGE"');
    expect(body(bootstrap, "bs_write_env")).toContain("printf 'EGRESS_PROXY_IMAGE=%s\\n' \"$BS_EGRESS_IMAGE\"");
  });

  test("o proxy sobe saudável antes do compose principal (e do Firecrawl)", () => {
    const up = body(bootstrap, "bs_compose_up");
    expect(at(up, "bs_egress config --quiet")).toBeLessThan(at(up, "bs_egress_up"));
    expect(at(up, "bs_egress_up")).toBeLessThan(at(up, "bs_compose up -d --wait"));
    const egressUp = body(bootstrap, "bs_egress_up");
    expect(egressUp).toContain("bs_egress up -d --wait --wait-timeout 300 egress-proxy");
    expect(at(egressUp, "bs_egress_foreign")).toBeLessThan(at(egressUp, "bs_egress up -d"));
    expect(egressUp).toContain("return 1");
    // O --check também olha o proxy.
    const check = body(bootstrap, "bs_check_runtime");
    expect(check).toContain('[ ! -f "$EGRESS_FILE" ]');
    expect(check).toContain("bs_egress ps");
    expect(check).toContain("EGRESS_PROXY_IMAGE");
  });
});

describe("atualização por tag (update.sh)", () => {
  test("usa a cópia em /opt e o mesmo projeto do install.sh, sem segredos", () => {
    expect(update).toContain('egress_file="$deploy/egress/compose.egress.yaml"');
    const line = update.split("\n").find((l) => l.startsWith("egress=(")) ?? "";
    expect(line).toContain("-p disruptive-egress");
    expect(line).toContain('--env-file "$envfile"');
    expect(line).toContain('-f "$egress_file"');
    expect(line).not.toContain("secrets");
  });

  test("o proxy fica de pé e saudável antes da pausa, do backup e da troca do bots-server", () => {
    const egressUp = at(update, '"${egress[@]}" up -d --pull never --wait --wait-timeout 120 egress-proxy');
    expect(at(update, "EGRESS_PROXY_IMAGE")).toBeLessThan(egressUp);
    expect(egressUp).toBeLessThan(at(update, "[[ $(control pause) == paused ]]"));
    expect(egressUp).toBeLessThan(at(update, 'bash "$deploy/backup/backup.sh"'));
    expect(egressUp).toBeLessThan(at(update, /^activate "\$new_id"/m));
    expect(update).toContain('fail "Proxy de saída sem saúde. Nada trocado."');
  });

  test("o workflow de deploy por tag dispara o update.sh na VPS", async () => {
    const workflow = await Bun.file(join(DEPLOY, "..", ".github", "workflows", "deploy.yml")).text();
    expect(workflow).toContain("deploy/update/request.py");
    expect(await read("update", "disruptive-update@.service")).toContain("/opt/disruptive/update/update.sh");
    expect(body(bootstrap, "bs_deploy_files")).toMatch(/for src in [^;]*\bupdate\/update\.sh\b/);
  });
});
