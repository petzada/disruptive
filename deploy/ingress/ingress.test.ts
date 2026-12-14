// Testes do ingress.sh com tailscale, curl e id simulados. Nada fala com a tailnet ou com a rede.
// Rodam em Linux e macOS (CI ubuntu). No Windows só rodam se INGRESS_TEST_BASH apontar para um bash.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const SCRIPT = join(import.meta.dir, "ingress.sh");
const BASH = process.env.INGRESS_TEST_BASH ?? "bash";
const RUN = process.platform !== "win32" || process.env.INGRESS_TEST_BASH !== undefined;
const KEY = "tskey-auth-kTEST123CNTRL-abcdefABCDEF0123456789";

const TAILSCALE_STUB = String.raw`
import json, os, sys
d = os.environ["STUB_DIR"]
args = sys.argv[1:]
with open(os.path.join(d, "calls"), "a") as f:
    f.write(json.dumps(args) + "\n")

def rd(name, default=""):
    p = os.path.join(d, name)
    return open(p).read().strip() if os.path.exists(p) else default

def load():
    return json.loads(rd("serve.json", "{}") or "{}")

def save(c):
    open(os.path.join(d, "serve.json"), "w").write(json.dumps(c))

if rd("daemon_down"):
    sys.exit(1)
if args[:2] == ["status", "--json"]:
    print(json.dumps({"BackendState": rd("backend", "NeedsLogin"), "Self": {"DNSName": "vps.example.ts.net."}}))
    sys.exit(0)
if args and args[0] == "up":
    keys = [a for a in args if a.startswith("--auth-key=")]
    if keys:
        value = keys[0].split("=", 1)[1]
        if not value.startswith("file:"):
            sys.exit(9)
        path = value[len("file:"):]
        open(os.path.join(d, "seen_key"), "w").write(open(path).read())
        open(os.path.join(d, "seen_key_mode"), "w").write(oct(os.stat(path).st_mode & 0o777))
        open(os.path.join(d, "seen_key_path"), "w").write(path)
    result = rd("up_result", "ok")
    if result == "fail":
        sys.exit(1)
    open(os.path.join(d, "backend"), "w").write("NeedsMachineAuth" if result == "machineauth" else "Running")
    sys.exit(0)
if args[:3] == ["serve", "status", "--json"]:
    raw = os.path.join(d, "serve_raw")
    print(open(raw).read() if os.path.exists(raw) else json.dumps(load()))
    sys.exit(0)
if args and args[0] == "funnel" and args[-1] == "off":
    if rd("off_fails"):
        sys.exit(1)
    port = [a for a in args if a.startswith("--https=")][0].split("=", 1)[1]
    c = load()
    hp = "vps.example.ts.net:" + port
    for key in ("Web", "AllowFunnel"):
        c.get(key, {}).pop(hp, None)
    c.get("TCP", {}).pop(port, None)
    c = {k: v for k, v in c.items() if v}
    save(c)
    sys.exit(0)
if args and args[0] in ("serve", "funnel") and "--bg" in args:
    if rd(args[0] + "_denied"):
        print("not enabled on your tailnet", file=sys.stderr)
        sys.exit(1)
    port = [a for a in args if a.startswith("--https=")][0].split("=", 1)[1]
    target = args[-1]
    c = load()
    hp = "vps.example.ts.net:" + port
    c.setdefault("TCP", {})[port] = {"HTTPS": True}
    c.setdefault("Web", {})[hp] = {"Handlers": {"/": {"Proxy": target}}}
    allow = c.setdefault("AllowFunnel", {})
    if args[0] == "funnel":
        allow[hp] = True
    else:
        allow.pop(hp, None)
    if not allow:
        c.pop("AllowFunnel")
    save(c)
    sys.exit(0)
print("unexpected", args, file=sys.stderr)
sys.exit(2)
`;

// Modos do destino local: gate (404 com cabeçalho próprio), down, app (GET 200, POST 404),
// app503 (GET /healthz 503), generic404 (404 sem cabeçalho).
const CURL_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$STUB_DIR/curl_calls"
[[ "$1" == "-q" ]] || exit 98
method=GET
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
path="/\${url#http://127.0.0.1:3100/}"
mode="$(cat "$STUB_DIR/gate_mode" 2>/dev/null || echo gate)"
reply() { printf 'HTTP/1.1 %s X\\r\\n%s\\r\\n' "$1" "$2"; }
case "$mode" in
  down) exit 7 ;;
  gate) reply 404 "X-Disruptive-Ingress: gate" ;;
  generic404) reply 404 "server: other" ;;
  app)
    if [[ "$method" == GET && ( "$path" == "/" || "$path" == "/healthz" ) ]]; then reply 200 "server: app"
    else reply 404 "server: app"; fi ;;
  app503)
    if [[ "$method" == GET && "$path" == "/healthz" ]]; then reply 503 "server: app"
    else reply 404 "server: app"; fi ;;
esac
`;

interface Run {
  readonly code: number;
  readonly output: string;
}

let dir = "";
let stubDir = "";
let runtimeDir = "";

function stubPath(name: string): string {
  return join(stubDir, name);
}

function write(name: string, content: string): void {
  writeFileSync(stubPath(name), content);
}

function calls(): string[][] {
  const path = stubPath("calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

function writeCalls(): string[][] {
  return calls().filter((args) => args[0] === "up" || args.includes("--bg") || args.includes("off"));
}

function serveConfig(): Record<string, unknown> {
  const path = stubPath("serve.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
}

const OURS = {
  TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
  Web: {
    "vps.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
    "vps.example.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3100" } } },
  },
  AllowFunnel: { "vps.example.ts.net:8443": true },
};

function run(args: string[] = [], tty: string | null = null, extra: Record<string, string> = {}): Run {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...extra,
    PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    STUB_DIR: stubDir,
    INGRESS_TTY: tty ?? join(dir, "no-tty"),
    INGRESS_RUNTIME_DIR: runtimeDir,
    INGRESS_CMD_TIMEOUT: "10",
  };
  const result = Bun.spawnSync([BASH, SCRIPT, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

function ttyWith(content: string): string {
  const path = join(dir, "tty");
  writeFileSync(path, content);
  return path;
}

describe.skipIf(!RUN)("ingress.sh", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsr-ingress-"));
    stubDir = join(dir, "stub");
    runtimeDir = join(dir, "run");
    const bin = join(dir, "bin");
    for (const sub of [stubDir, runtimeDir, bin]) Bun.spawnSync(["mkdir", "-p", sub]);
    writeFileSync(join(stubDir, "tailscale.py"), TAILSCALE_STUB);
    const python = process.env.INGRESS_TEST_PYTHON ?? "python3";
    const stubs: Record<string, string> = {
      tailscale: `#!/usr/bin/env bash\nexec ${python} "$STUB_DIR/tailscale.py" "$@"\n`,
      curl: CURL_STUB,
      id: `#!/usr/bin/env bash\nif [[ "$1" == "-u" ]]; then echo "\${STUB_UID:-0}"; else echo root; fi\n`,
    };
    if (process.env.INGRESS_TEST_PYTHON !== undefined) {
      stubs.python3 = `#!/usr/bin/env bash\nexec ${python} "$@"\n`;
    }
    for (const [name, content] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), content);
      chmodSync(join(bin, name), 0o755);
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("nó novo: lê a chave sem eco, passa por arquivo 0600 e configura Serve privado e Funnel separado", {
    timeout: 30_000,
  }, () => {
    write("backend", "NeedsLogin");
    const result = run([], ttyWith(`${KEY}\n`));
    expect(result.code).toBe(0);

    expect(readFileSync(stubPath("seen_key"), "utf8")).toBe(KEY);
    if (process.platform !== "win32") expect(readFileSync(stubPath("seen_key_mode"), "utf8")).toBe("0o600");
    expect(existsSync(readFileSync(stubPath("seen_key_path"), "utf8"))).toBe(false);
    expect(readdirSync(runtimeDir)).toEqual([]);

    for (const args of calls()) expect(args.join(" ")).not.toContain("tskey-");
    expect(result.output).not.toContain(KEY);
    expect(result.output).not.toContain("kTEST123");

    expect(serveConfig()).toEqual(OURS);
    const allow = serveConfig().AllowFunnel as Record<string, boolean>;
    expect(Object.keys(allow)).toEqual(["vps.example.ts.net:8443"]);
  });

  test("reexecução com nó vinculado não pede chave nem reescreve nada", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write("serve.json", JSON.stringify(OURS));
    const result = run();
    expect(result.code).toBe(0);
    expect(result.output).toContain("reaproveitando");
    expect(writeCalls()).toEqual([]);
    expect(serveConfig()).toEqual(OURS);
  });

  test("nó vinculado e desligado volta sem nova chave", { timeout: 30_000 }, () => {
    write("backend", "Stopped");
    const result = run();
    expect(result.code).toBe(0);
    const ups = calls().filter((args) => args[0] === "up");
    expect(ups).toHaveLength(1);
    expect(ups[0]?.some((arg) => arg.startsWith("--auth-key"))).toBe(false);
  });

  test("sem terminal: informa como retomar, sai com 3 e não toca no Serve", { timeout: 30_000 }, () => {
    write("backend", "NeedsLogin");
    const result = run();
    expect(result.code).toBe(3);
    expect(result.output).toContain("Para retomar");
    expect(result.output).toContain("não alterou o acesso SSH nem o Serve");
    expect(result.output).toContain("127.0.0.1");
    expect(writeCalls()).toEqual([]);
  });

  test("chave vazia ou fora do formato não é enviada nem ecoada", { timeout: 30_000 }, () => {
    write("backend", "NeedsLogin");
    expect(run([], ttyWith("\n")).code).toBe(3);
    const bad = run([], ttyWith("minha-senha-secreta\n"));
    expect(bad.code).toBe(3);
    expect(bad.output).not.toContain("minha-senha-secreta");
    expect(writeCalls()).toEqual([]);
    expect(readdirSync(runtimeDir)).toEqual([]);
  });

  test("chave recusada pela Tailscale: apaga o arquivo, sai com 3 e mantém a aplicação privada", {
    timeout: 30_000,
  }, () => {
    write("backend", "NeedsLogin");
    write("up_result", "fail");
    const result = run([], ttyWith(`${KEY}\n`));
    expect(result.code).toBe(3);
    expect(result.output).toContain("Para retomar");
    expect(readdirSync(runtimeDir)).toEqual([]);
    expect(calls().filter((args) => args.includes("--bg"))).toEqual([]);
  });

  test("nó aguardando aprovação no painel sai com 3", { timeout: 30_000 }, () => {
    write("backend", "NeedsMachineAuth");
    expect(run().code).toBe(3);
    expect(writeCalls()).toEqual([]);
  });

  test("Funnel negado pela política: Serve fica privado, nada público, sai com 4", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write("funnel_denied", "1");
    const result = run();
    expect(result.code).toBe(4);
    expect(result.output).toContain("funnel");
    const config = serveConfig();
    expect(config.AllowFunnel).toBeUndefined();
    expect(config.Web).toEqual({ "vps.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } });
  });

  test("destino local fora do ar ou respondendo como a aplicação: não publica nada", { timeout: 30_000 }, () => {
    write("backend", "Running");
    for (const mode of ["down", "app", "app503", "generic404"]) {
      write("gate_mode", mode);
      expect(run().code).toBe(4);
      expect(calls().filter((args) => args[0] === "funnel")).toEqual([]);
    }
  });

  test("porta 443 com outra configuração: para com diagnóstico sem escrever", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write(
      "serve.json",
      JSON.stringify({
        TCP: { "443": { HTTPS: true } },
        Web: { "vps.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } },
      }),
    );
    const result = run();
    expect(result.code).toBe(1);
    expect(result.output).toContain("outro destino ou outro tipo de configuração");
    expect(writeCalls()).toEqual([]);
  });

  test("aplicação exposta no Funnel em 443 volta a ser privada", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write(
      "serve.json",
      JSON.stringify({
        TCP: { "443": { HTTPS: true } },
        Web: { "vps.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
        AllowFunnel: { "vps.example.ts.net:443": true },
      }),
    );
    const result = run();
    expect(result.code).toBe(0);
    expect(serveConfig()).toEqual(OURS);
  });

  test("outra porta pública no Funnel: recusa publicar o destino", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write(
      "serve.json",
      JSON.stringify({
        TCP: { "10000": { HTTPS: true } },
        Web: { "vps.example.ts.net:10000": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
        AllowFunnel: { "vps.example.ts.net:10000": true },
      }),
    );
    const result = run();
    expect(result.code).toBe(1);
    expect(calls().filter((args) => args[0] === "funnel")).toEqual([]);
  });

  test("--check não escreve e reporta o estado", { timeout: 30_000 }, () => {
    write("backend", "Running");
    expect(run(["--check"]).code).toBe(1);
    write("serve.json", JSON.stringify(OURS));
    expect(run(["--check"]).code).toBe(0);
    write("backend", "NeedsLogin");
    expect(run(["--check"]).code).toBe(3);
    expect(writeCalls()).toEqual([]);
  });

  test("exige root, daemon ativo e argumentos conhecidos", { timeout: 30_000 }, () => {
    const notRoot = run([], null, { STUB_UID: "1000" });
    expect(notRoot.code).toBe(1);
    expect(notRoot.output).toContain("rode como root");
    expect(run(["--x"]).code).toBe(2);
    write("daemon_down", "1");
    expect(run().code).toBe(1);
  });

  test("arquivo temporário da chave fica no diretório de runtime com permissão restrita", { timeout: 30_000 }, () => {
    write("backend", "NeedsLogin");
    run([], ttyWith(`${KEY}\n`));
    const path = readFileSync(stubPath("seen_key_path"), "utf8");
    expect(path).toContain("/disruptive-ingress.");
    expect(path.endsWith("/authkey")).toBe(true);
    if (process.platform !== "win32") expect(path.startsWith(runtimeDir)).toBe(true);
  });
  test("Funnel publicado e destino inseguro: retira só a porta 8443 e confirma", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write("serve.json", JSON.stringify(OURS));
    write("gate_mode", "app");
    const result = run();
    expect(result.code).toBe(4);
    expect(writeCalls()).toEqual([["funnel", "--https=8443", "off"]]);
    expect(result.output).toContain("retirada e conferida");
    expect(result.output).toContain("confirmado: a porta 443");
    expect(serveConfig()).toEqual({
      TCP: { "443": { HTTPS: true } },
      Web: { "vps.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
    });
  });

  test("falha ao retirar a publicação insegura sai com 1 e pede ação", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write("serve.json", JSON.stringify(OURS));
    write("gate_mode", "generic404");
    write("off_fails", "1");
    const result = run();
    expect(result.code).toBe(1);
    expect(result.output).toContain("--https=8443 off");
  });

  test("--check com destino ausente nunca retorna 0", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write("gate_mode", "down");
    write("serve.json", JSON.stringify(OURS));
    expect(run(["--check"]).code).toBe(1);
    write(
      "serve.json",
      JSON.stringify({
        TCP: { "443": { HTTPS: true } },
        Web: { "vps.example.ts.net:443": OURS.Web["vps.example.ts.net:443"] },
      }),
    );
    expect(run(["--check"]).code).toBe(4);
    expect(writeCalls()).toEqual([]);
  });

  test("status do Serve malformado ou desconhecido para antes de escrever", { timeout: 30_000 }, () => {
    write("backend", "Running");
    for (const raw of [
      "isso não é json",
      "[]",
      '{"TCP": []}',
      '{"Web": {"h:abc": {}}}',
      '{"AllowFunnel": {"h:443": "sim"}}',
    ]) {
      write("serve_raw", raw);
      const result = run();
      expect(result.code).toBe(1);
      expect(result.output).toContain("formato é desconhecido");
      expect(run(["--check"]).code).toBe(1);
    }
    expect(writeCalls()).toEqual([]);
  });

  test("diagnóstico não imprime destinos nem caminhos configurados", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write(
      "serve.json",
      JSON.stringify({
        TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
        Web: {
          "vps.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000/hook/segredo-abc" } } },
          "vps.example.ts.net:8443": { Handlers: { "/tok-xyz": { Proxy: "http://127.0.0.1:3100" } } },
        },
      }),
    );
    for (const args of [[], ["--check"]]) {
      const result = run(args);
      expect(result.code).toBe(1);
      for (const secret of ["segredo-abc", "tok-xyz", "/hook/"]) expect(result.output).not.toContain(secret);
    }
    expect(writeCalls()).toEqual([]);
  });

  test("sondas do destino usam GET e POST, sem proxy nem configuração do usuário", { timeout: 30_000 }, () => {
    write("backend", "Running");
    expect(run([], null, { http_proxy: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" }).code).toBe(0);
    const probes = readFileSync(stubPath("curl_calls"), "utf8").trim().split("\n");
    for (const probe of probes) {
      expect(probe.startsWith("-q --noproxy * --proto =http")).toBe(true);
    }
    expect(probes.some((probe) => probe.includes("-X GET http://127.0.0.1:3100/healthz"))).toBe(true);
    expect(probes.some((probe) => probe.includes("-X GET http://127.0.0.1:3100/ "))).toBe(false);
    expect(probes.some((probe) => probe.endsWith("-X GET http://127.0.0.1:3100/"))).toBe(true);
    expect(probes.some((probe) => probe.includes("-X POST http://127.0.0.1:3100/webhooks/probe"))).toBe(true);
  });

  test("reexecução depois de liberar o Funnel conclui sem repetir o Serve", { timeout: 30_000 }, () => {
    write("backend", "Running");
    write("funnel_denied", "1");
    expect(run().code).toBe(4);
    rmSync(stubPath("funnel_denied"));
    expect(run().code).toBe(0);
    expect(serveConfig()).toEqual(OURS);
    expect(calls().filter((args) => args[0] === "serve" && args.includes("--bg"))).toHaveLength(1);
    expect(run().code).toBe(0);
    expect(writeCalls().filter((args) => args[0] === "funnel")).toHaveLength(2);
  });
});

describe("ingress.sh: texto do script", () => {
  const source = readFileSync(SCRIPT, "utf8");

  test("nunca passa a chave por argumento nem liga rastreamento do shell", () => {
    expect(source).not.toMatch(/set\s+-[a-z]*x/);
    const authArgs = source.match(/--auth-key=\S+/g) ?? [];
    expect(authArgs.length).toBeGreaterThan(0);
    for (const arg of authArgs) expect(arg.startsWith('--auth-key="file:')).toBe(true);
  });

  test("nunca zera a configuração inteira do Serve ou do Funnel", () => {
    expect(source).not.toMatch(/tailscale\s+(serve|funnel)\s+reset/);
  });

  test("Serve aponta para a aplicação e Funnel só para o destino, em portas distintas", () => {
    expect(source).toContain('readonly APP_TARGET="http://127.0.0.1:3000"');
    expect(source).toContain('readonly GATE_TARGET="http://127.0.0.1:3100"');
    expect(source).toContain('readonly SERVE_PORT="443"');
    expect(source).toContain('readonly FUNNEL_PORT="8443"');
    expect(source).toMatch(/tailscale funnel --bg --https="\$FUNNEL_PORT" "\$GATE_TARGET"/);
    expect(source).not.toMatch(/tailscale funnel[^\n]*APP_TARGET/);
  });
});
