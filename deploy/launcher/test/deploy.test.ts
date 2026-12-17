// Launcher e entrada de máquina nos dois fluxos de deploy da VPS (issue #344), conferidos sem Docker: o install.sh
// (etapa deploy/bootstrap/bootstrap.sh) e a atualização por tag (deploy/update/update.sh). O comportamento (ordem
// real das chamadas, idempotência, falha fechada e reversão) fica em bootstrap.test.ts e update/test.sh.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const DEPLOY = join(import.meta.dir, "../..");
const read = (...parts: string[]): Promise<string> => Bun.file(join(DEPLOY, ...parts)).text();
const bootstrap = await read("bootstrap", "bootstrap.sh");
const update = await read("update", "update.sh");
const updateUnit = await read("update", "disruptive-update@.service");
const dockerfile = await read("launcher", "Dockerfile");
const unit = await read("launcher", "disruptive-launcher.service");

/** Corpo de uma função de shell `nome() {` até a primeira `}` sozinha na linha. */
function body(script: string, name: string): string {
  const start = script.indexOf(`\n${name}() {\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  return script.slice(start, script.indexOf("\n}\n", start + 1));
}

function at(text: string, needle: string | RegExp): number {
  const index = typeof needle === "string" ? text.indexOf(needle) : text.search(needle);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

describe("imagem e unidade", () => {
  test("a imagem da entrada leva o binário do launcher, que o host extrai", () => {
    const machine = dockerfile.slice(at(dockerfile, /FROM \$\{BUN_IMAGE\}-slim AS machine/));
    expect(machine).toContain(
      "COPY --from=build /out/launcher/disruptive-launcher /opt/disruptive-launcher/disruptive-launcher",
    );
    // A cópia entra antes do USER: fica do root, só leitura para o processo da entrada.
    expect(at(machine, "/opt/disruptive-launcher/")).toBeLessThan(at(machine, "USER bun"));
    // O alvo padrão continua sendo a entrada de máquina (o deploy.yml não passa --target).
    expect(
      dockerfile
        .trimEnd()
        .split("\n")
        .filter((line) => line.startsWith("FROM "))
        .at(-1),
    ).toContain("AS machine");
  });

  test("a unidade sobe depois do Docker e do Vault", () => {
    expect(unit).toMatch(/^After=docker\.service disruptive-vault\.socket$/m);
    expect(unit).toContain("ExecStart=/usr/local/lib/disruptive/disruptive-launcher");
  });
});

describe("install.sh (etapa de bootstrap)", () => {
  test("distribuição, cópia para /opt e arquivos de estado conferidos", () => {
    const prereqs = body(bootstrap, "bs_prereqs");
    for (const file of ["compose.launcher.yaml", "Dockerfile", "disruptive-launcher.service"]) {
      expect(prereqs).toContain(`"$BS_DIST/deploy/launcher/${file}"`);
    }
    expect(body(bootstrap, "bs_deploy_files")).toMatch(/for src in [^;]*\blauncher\/compose\.launcher\.yaml\b/);
    expect(body(bootstrap, "bs_state_dirs")).toContain('"$LAUNCHER_DIR"');
    const files = body(bootstrap, "bs_state_files");
    for (const name of ["$LAUNCHER_FILE", "$LAUNCHER_ENV", "$LAUNCHER_BIN", "$LAUNCHER_UNIT"]) {
      expect(files).toContain(`"${name}"`);
    }
  });

  test("imagem da entrada construída do Dockerfile do launcher e fixada no compose.env", () => {
    const images = body(bootstrap, "bs_images");
    expect(images).toContain("BS_MACHINE_IMAGE=${BOTS_MACHINE_IMAGE:-disruptive-bots-machine:$BS_VERSION}");
    expect(images).toContain(
      'bs_build_image bots-machine "$BS_MACHINE_IMAGE" "${BOTS_MACHINE_IMAGE:-}" deploy/launcher/Dockerfile',
    );
    const env = body(bootstrap, "bs_write_env");
    expect(env).toContain("printf 'BOTS_MACHINE_IMAGE=%s\\n' \"$BS_MACHINE_IMAGE\"");
    expect(env).toContain("printf 'LAUNCHER_SOCKET_GID=%s\\n' \"$BS_LAUNCHER_GID\"");
  });

  test("a entrada sobe no projeto do proxy, só com o compose.env", () => {
    const egress = body(bootstrap, "bs_egress");
    expect(egress).toContain('-p "$EGRESS_PROJECT"');
    expect(egress).toContain('-f "$EGRESS_FILE"');
    expect(egress).toContain('-f "$LAUNCHER_FILE"');
    expect(egress).not.toContain("FIRECRAWL_ENV");
    expect(body(bootstrap, "bs_machine_up")).toContain("bs_egress up -d --wait --wait-timeout 300 bots-machine");
  });

  test("ordem: Vault e grupo antes do compose.env; proxy, launcher, compose principal e entrada", () => {
    const apply = body(bootstrap, "bs_apply");
    expect(at(apply, "bs_operation_units")).toBeLessThan(at(apply, "bs_launcher_group"));
    expect(at(apply, "bs_launcher_group")).toBeLessThan(at(apply, "bs_write_env"));
    expect(at(apply, "bs_write_env")).toBeLessThan(at(apply, "bs_compose_up"));
    expect(body(bootstrap, "bs_operation_units")).toContain("systemctl enable --now disruptive-vault.socket");
    const up = body(bootstrap, "bs_compose_up");
    expect(at(up, "bs_egress_up")).toBeLessThan(at(up, "bs_launcher\n"));
    expect(at(up, "bs_launcher\n")).toBeLessThan(at(up, "bs_compose up -d --wait"));
    expect(at(up, "bs_compose up -d --wait")).toBeLessThan(at(up, "bs_machine_up"));
  });

  test("launcher: binário da imagem, launcher.env sem segredos e reinício só quando algo muda", () => {
    const launcher = body(bootstrap, "bs_launcher");
    expect(at(launcher, "bs_launcher_binary")).toBeLessThan(
      at(launcher, "systemctl enable --quiet disruptive-launcher"),
    );
    expect(launcher).toContain('if [ "$BS_LAUNCHER_CHANGED" = 1 ]; then');
    expect(launcher).toContain("systemctl restart disruptive-launcher");
    expect(launcher).toContain("systemctl start disruptive-launcher");
    expect(launcher).toContain("bs_launcher_ready");
    expect(body(bootstrap, "bs_launcher_binary")).toContain(
      '--entrypoint /bin/cat "$BS_MACHINE_IMAGE" /opt/disruptive-launcher/disruptive-launcher',
    );
    const env = body(bootstrap, "bs_launcher_env");
    expect(env).toContain("LAUNCHER_RUNNER_IMAGE=%s");
    expect(env).toContain("LAUNCHER_SOCKET_GID=%s");
    expect(env).not.toMatch(/SECRET|PASSWORD|TOKEN|master\.key/);
    expect(body(bootstrap, "bs_launcher_group")).toContain("groupadd --system disruptive-launcher");
  });
});

describe("atualização por tag (update.sh)", () => {
  test("aprovação v2 com três digests, a terceira linha é a entrada de máquina", () => {
    expect(update).toContain("machine=${release[2]:-}");
    expect(update).toContain("^ghcr\\.io/petzada/disruptive-bots-machine@sha256:[a-f0-9]{64}$");
    expect(update).toContain('for line in "${release[@]:3}"; do');
  });

  test("exige launcher e entrada instalados antes de qualquer efeito", () => {
    const check = at(update, 'fail "Launcher não instalado. Rode o install.sh de novo."');
    expect(check).toBeLessThan(at(update, '"${egress[@]}" up -d --pull never --wait'));
    expect(check).toBeLessThan(at(update, "docker pull"));
  });

  test("troca e reversão cobrem a entrada, o launcher.env e o binário do launcher", () => {
    expect(update).toContain('-e "s|^BOTS_MACHINE_IMAGE=.*|BOTS_MACHINE_IMAGE=$machine|"');
    expect(update).toContain('replace_bin "$state/next-launcher-bin" "$launcher_bin"');
    const rollback = body(update, "rollback");
    expect(rollback).toContain('replace_bin "$state/previous-launcher-bin" "$launcher_bin"');
    expect(rollback).toContain('$(image_id "$old_machine") == "$old_machine_id"');
    expect(rollback).toContain('activate "$old_id" "$old_machine_id"');
    const activate = body(update, "activate");
    expect(at(activate, "systemctl restart disruptive-launcher")).toBeLessThan(
      at(activate, "bots-server ingress-gate"),
    );
    expect(at(activate, "bots-server ingress-gate")).toBeLessThan(at(activate, "bots-machine"));
    expect(body(update, "healthy")).toContain('"${egress[@]}" ps -q bots-machine');
  });

  test("a unidade do atualizador pode trocar o binário do launcher", () => {
    expect(updateUnit).toMatch(/^ReadWritePaths=.*-\/usr\/local\/lib\/disruptive$/m);
    expect(updateUnit).toContain("ProtectSystem=strict");
  });
});
