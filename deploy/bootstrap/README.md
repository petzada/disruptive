# Bootstrap da VPS

[Spec M2-01](../../docs/specs/m2/01-instalador.md#concluir-o-bootstrap-e-validar-na-contabo), seção "Concluir o bootstrap e validar na Contabo". Issue #156. ADRs 0002, 0005 e 0008.

`install.sh`, na raiz, junta as etapas. Ele roda a partir de uma cópia do repositório:

```sh
sudo bash install.sh            # tudo: host, chave mestra, compose, conta do dono e ingresso
sudo bash install.sh --check    # só verifica e mostra o plano, sem escrever nada
sudo bash install.sh --host-only
```

Use um terminal interativo (`ssh -t`). A cópia da chave mestra, a conta do dono e a auth key da Tailscale são pedidas no terminal, nunca por argumento.

| Código | Situação |
|---|---|
| 0 | Pronto |
| 1 | Erro. Nada foi sobrescrito |
| 2 | Uso incorreto |
| 3 | Falta ação do dono: cópia offline da chave, conta, autorização da tailnet ou Funnel. O resumo diz o quê. Rode de novo para retomar |

## Ordem

1. **Host** (`deploy/host/host.sh`, #153): firewall com SSH liberado antes de negar a entrada, Docker só em `127.0.0.1`, Tailscale.
2. **Chave mestra.** `/etc/disruptive` (0700, root) e `master.key` com 32 bytes de `/dev/urandom` (0600, root), gerada uma vez. Existente e com 32 bytes, fica como está. Com outro tamanho, a instalação para sem sobrescrever.
   - **Ausente com sinais de uma instalação anterior, não é regerada.** Contam como sinais: o marcador da cópia offline (mesmo vazio), qualquer segredo, o `compose.env` e os volumes de dados (`pgdata` e `firecrawl-nuq`). A instalação para e pede a restauração da cópia offline (veja [Restaurar a chave mestra](#restaurar-a-chave-mestra)).
   - Erro ao listar os volumes do Docker conta como "talvez exista": a instalação para antes de gerar chave ou segredos (falha fechada). Sem o Docker instalado, numa VM limpa, o `--check` segue normalmente.
3. **Cópia offline.** Sem a confirmação, nada mais roda (código 3):
   - o script pede que o terminal seja privado (sem ninguém vendo, sem gravação da sessão, sem compartilhamento de tela) e só continua com `PRIVADO`;
   - a chave aparece só no terminal (`/dev/tty`), em 64 caracteres hexadecimais, em grupos de 4. Nunca vai para o stdout ou o stderr, que podem estar num log;
   - o dono confirma digitando os 8 últimos caracteres, sem eco (`read -s`). São 3 tentativas;
   - a tela e o histórico de rolagem são limpos, também se a execução for interrompida com a chave à vista. A confirmação fica em `master.key.offline-confirmed` (0600): `offline-copy v1 <resumo> <data>`, em que o resumo é o SHA-256 de `disruptive-offline-copy-v1\n` seguido da chave, calculado por pipe e nunca impresso. Ela só vale para essa chave: um marcador vazio, de formato antigo, com outra linha ou de outra chave para a instalação, no `--check` e na aplicação. Existir não basta. O Vault (M2-08) só deve ser ativado com ela.
4. **Segredos do compose**, em `/etc/disruptive/secrets` (0700), gerados uma vez:
   - `postgres-password` e `database-url` (0644, porque o compose monta o arquivo e o usuário do container precisa ler);
   - `firecrawl.env` (0600), com `FIRECRAWL_INTERNAL_PASSWORD`, passado ao compose por `--env-file`.
   - Um volume do banco ou da fila que já existe sem a senha que o criou para tudo. Gerar outra senha trancaria os dados.
   - Segredo existente vazio ou fora do formato, URL do banco que não bate com a senha ou URL sem a senha param tudo, sem regravar nada. Todos são conferidos antes de qualquer geração.
5. **Deploy em `/opt/disruptive`.** O `compose.yaml`, o `compose/gate.yaml`, o `egress/compose.egress.yaml`, o `launcher/compose.launcher.yaml`, o `ingress/gate.ts` e o `backup/backup.sh` são copiados da distribuição. Apagar ou mover o clone não derruba nada.
6. **Imagens.** Sem imagens publicadas, `disruptive-bots-server:<versão>`, `disruptive-runner:<versão>`, `disruptive-egress-proxy:<versão>` e `disruptive-bots-machine:<versão>` (de `deploy/launcher/Dockerfile`) são construídas desta distribuição, uma vez por versão. A do proxy de saída fica fixada em `EGRESS_PROXY_IMAGE` no `compose.env` e serve ao `egress-proxy` e ao `egress-server`; as atualizações por tag não a trocam. A versão vem de `git describe --always --dirty` (ou de `DISRUPTIVE_VERSION`). Rode de um commit limpo: com mudanças locais, a versão termina em `-dirty` e não muda com novas edições. `BOTS_SERVER_IMAGE`, `RUNNER_IMAGE`, `EGRESS_PROXY_IMAGE` e `BOTS_MACHINE_IMAGE` trocam por imagens publicadas. Rodar o instalador regrava o `compose.env` e o `launcher.env` com essas imagens: depois de um deploy por tag, passe as referências ativas (com digest) nessas variáveis, ou o instalador volta às imagens locais.
   - **Vault.** Após a confirmação da cópia offline, o bootstrap extrai o Bun da imagem fixada pelo digest do índice OCI. Antes de reutilizar o binário, confere o SHA-256 e a referência da imagem em `vault/bun.sha256`. Em seguida instala `vault/host.ts` e ativa `disruptive-vault.socket`. Cada conexão inicia um processo no host. Só o bots-server recebe o grupo suplementar `disruptive-vault` e o diretório do socket em modo somente leitura. A chave permanece no host.
   - O socket aceita uma linha JSON de até 1 MiB com `op` (`seal` ou `open`), `id` (UUID), `purpose` (tipo do segredo) e `data` (texto de até 512 KiB para selar ou envelope `v1.nonce.ciphertext.tag` em base64url para abrir). A resposta contém apenas `data` ou um erro genérico. O processo termina após a resposta ou em 10 segundos.
7. **Proxy de saída** (issue #325): o `egress-proxy` de [`deploy/egress`](../egress/README.md) sobe primeiro, no projeto próprio `disruptive-egress` e só com o `compose.env` (sem segredos), e precisa ficar saudável. O Firecrawl e o Playwright só saem para a internet pela rede `crawl-proxy` através dele. Se já houver um `egress-proxy` em outro projeto do Compose (por exemplo, subido à mão pelo passo do [launcher](../launcher/README.md)), a instalação para: dois proxies no mesmo escopo deixam o launcher sem saber qual usar. Repetir só recria o container se a imagem ou o arquivo mudaram.
8. **Launcher** (issue #344, [README](../launcher/README.md#instalação-na-vps)): grupo `disruptive-launcher` (gid em `LAUNCHER_SOCKET_GID`), binário extraído da imagem `bots-machine` para `/usr/local/lib/disruptive/disruptive-launcher`, `/etc/disruptive/launcher.env` (0600, sem segredos) e a unidade `disruptive-launcher.service`. Sobe só depois do Vault e do proxy de saída saudável. É reiniciado só quando algo mudou, e o instalador espera o serviço ativo com o socket criado. Sem isso, para com erro (código 1).
9. **Compose** (`docker compose up -d --wait`): bots-server, Postgres, Firecrawl e o gate. O runner fica só como imagem. As variáveis sem segredo ficam em `/etc/disruptive/compose.env` (0600).
10. **Entrada de máquina** (`bots-machine`), no projeto do proxy (`disruptive-egress`), com o volume `machine-control` compartilhado com o bots-server. Precisa ficar saudável.
11. **[Backup diário](../backup/README.md)** às 04h em America/Sao_Paulo. O bootstrap ativa o timer do systemd. Configure a chave pública age e as credenciais do R2 separadamente para habilitar o envio cifrado.
12. **Conta do dono** pelo `bun bootstrap-owner.js` da imagem do bots-server (M2-02):
   - primeiro, uma sonda sem entrada. Com dono, o comando sai com 3 antes de ler qualquer coisa, e isso é sucesso;
   - sem dono, o comando roda ligado ao terminal, que pede e-mail e senha sem eco. O instalador nunca vê esses valores;
   - sem terminal, ou com entrada cancelada, fica pendente (código 3).
   - esqueceu a senha? Não há recuperação por e-mail. Como root, rode `bun bootstrap-owner.js --reset` no container do bots-server ([comando completo](../../apps/bots-server/README.md#redefinir-a-senha-do-dono)): pede a senha nova sem eco, encerra as sessões web e mantém os aparelhos pareados. O instalador nunca usa `--reset`.
13. **Ingresso** (`deploy/ingress/ingress.sh`, #155): Serve privado na 443 e Funnel de webhooks na 8443. Tailnet sem autorização (3) ou Funnel pendente (4) viram pendência; outro código é erro.
14. **`BOTS_WEB_ORIGIN`**: `https://` mais o nome MagicDNS do nó (`tailscale status --json`, `Self.DNSName`), em minúsculas e sem o ponto final. Fora do formato, não é usado. Quando muda, o bots-server é recriado. Sem tailnet ativa, fica vazio e o login web responde 403 até a próxima execução. O valor não é impresso.

## Pastas e arquivos de estado

Antes de ler, gravar ou mudar permissões, o bootstrap confere `/etc/disruptive`, `secrets/`, `/opt/disruptive` e as subpastas `compose`, `egress`, `launcher`, `backup` e `ingress`, além de `/usr/local/lib/disruptive`, da chave, do marcador, dos segredos, do `compose.env`, do `launcher.env`, do binário e da unidade do launcher e dos arquivos do deploy:

- precisam ser do usuário que roda (root na VPS). Numa árvore de teste (`DISRUPTIVE_HOST_ROOT`), do dono da árvore;
- link simbólico, pasta que não é pasta, arquivo que não é comum e arquivo com hardlink param tudo, sem tocar em nada;
- os temporários são sempre criados com `mktemp` na mesma pasta e renomeados no fim. Nenhum nome fixo (como `compose.env.tmp`) é usado, então um link deixado ali não é seguido.

## Retomada

- Chave, confirmação e segredos são escritos num temporário da mesma pasta e renomeados no fim. Uma interrupção não deixa arquivo pela metade, e o temporário é apagado na saída.
- Nenhum deles é sobrescrito. Repetir não troca senhas, não recria volumes e não reconstrói imagens da mesma versão.
- A conta não duplica: o `bootstrap-owner` é idempotente, e o banco impede um segundo dono.

## Segredos

- Nunca vão por argumento de comando: os valores circulam só por pipe e arquivo, e o compose os lê de arquivos.
- Nunca vão para o stdout, o stderr ou as mensagens de erro. Só a cópia da chave mestra é escrita, e só no terminal.
- O `install.sh` desliga o `xtrace` (`set +x`) antes de qualquer etapa.
- O sudo descarta as variáveis de teste abaixo (`env_reset`).

## Testes

- `bun test deploy/bootstrap` (entra no `bun run check`): roda o `bootstrap.sh` de verdade contra uma árvore descartável, com `docker`, `tailscale` e o ingresso simulados (`test/stubs`). Cobre:
  - chave única e sem exibição fora do terminal;
  - recusa sem `PRIVADO` e confirmação errada;
  - chave inválida e volume sem senha, sem sobrescrever;
  - chave ausente com sinais de instalação anterior (marcador vazio, `compose.env`, segredos e volumes) e falha ao listar volumes: nada é gerado, nem no `--check`;
  - marcador vazio, antigo, duplicado ou de outra chave recusado; o marcador não contém a chave nem o resumo SHA-256 simples dela;
  - segredo vazio, URL divergente e URL sem senha: para sem regravar;
  - links e hardlinks na chave, no marcador, nos segredos, no `compose.env`, nas pastas e no deploy, além de links em `compose.env.tmp` e `compose.yaml.tmp` (só no Linux, que o CI roda);
  - falha do compose e retomada;
  - tailnet e Funnel pendentes, e origem fora do formato;
  - conta pendente e segunda execução sem duplicar;
  - `--check` sem escrita;
  - launcher (#344): ordem Vault, proxy, launcher, compose principal e entrada de máquina; grupo criado uma vez; `launcher.env` sem segredos; repetição sem reinício; nova versão troca binário e runner e reinicia; imagem sem binário, launcher inativo e entrada sem saúde param e retomam;
  - nenhum segredo em argumentos, stdout ou stderr.
- `bash deploy/bootstrap/test/integration.sh` (Linux com Docker, sem root). Constrói as imagens reais do bots-server e do runner e roda o bootstrap numa árvore e num projeto descartáveis, com o Firecrawl trocado pela imagem de teste e o ingresso pulado. Confere:
  - primeira execução sem terminal: chave gerada (32 bytes, 0600, pasta 0700) e compose à espera da cópia offline;
  - confirmação da cópia, terminal limpo e instalação completa;
  - saúde, gate com a própria identidade, portas só em loopback, runner só como imagem e nenhuma montagem do socket do Docker ou da chave;
  - login do dono (201 com cookie), senha errada (401) e outra origem (403);
  - segunda execução: sem rebuild, chave e segredos iguais e um único dono;
  - chave removida com a instalação de pé: para sem gerar outra e retoma depois de restaurar o arquivo.
- O script confere os segredos com `grep -F -f` sobre um arquivo de padrões montado por pipe, nunca com o segredo em argumento. Em falha, mostra só as últimas linhas, filtradas de todo segredo conhecido e de linhas com cara de credencial, nunca o `run.err` bruto.
- `DISRUPTIVE_BOOTSTRAP_IT=1 bun test deploy/bootstrap` roda o mesmo script pelo `bun test`. `KEEP_IMAGES=1` mantém as imagens construídas.

Variáveis só para testes: `DISRUPTIVE_HOST_ROOT`, `DISRUPTIVE_COMPOSE_PROJECT`, `DISRUPTIVE_HTTP_PORT`, `DISRUPTIVE_GATE_PORT`, `DISRUPTIVE_COMPOSE_OVERRIDE`, `DISRUPTIVE_TTY_IN`, `DISRUPTIVE_TTY_OUT`, `DISRUPTIVE_OWNER_INPUT_FILE`, `DISRUPTIVE_INGRESS_SCRIPT`, `DISRUPTIVE_SKIP_INGRESS`, `DISRUPTIVE_TEST_WEB_ORIGIN`, `DISRUPTIVE_TEST_SYSTEMD` (numa árvore de teste, chama `systemctl`, `getent` e `groupadd`, simulados) e `DISRUPTIVE_LAUNCHER_WAIT`. Numa árvore de teste sem `DISRUPTIVE_TEST_SYSTEMD`, como no teste de integração, o launcher e a entrada são instalados como arquivos, mas não iniciados.

## Restaurar a chave mestra

Use quando o instalador disser que a chave sumiu mas há sinais de uma instalação anterior. Num terminal privado, rode o bloco abaixo e digite a cópia offline (os 64 caracteres; espaços são ignorados) seguida de Enter:

- a cópia é lida com `read -s` do terminal: não aparece na tela nem vai para argumento de processo ou histórico. A conversão de hexadecimal para bytes usa só o `printf` interno do Bash;
- o temporário é criado por `mktemp` (nome exclusivo, 0600) em `/etc/disruptive`, e a saída apaga só esse temporário;
- a chave entra no lugar com `ln`, que falha se o destino já existir: uma chave presente nunca é sobrescrita nem apagada;
- entrada que não seja 64 caracteres hexadecimais, pasta ausente ou chave já existente param com uma mensagem, sem alterar nada.

```sh
sudo bash -s <<'EOF'
set -u
umask 077
d=/etc/disruptive
f=$d/master.key
fail() { printf '%s Nada foi alterado.\n' "$1" >&2; exit 1; }
[ -d "$d" ] && [ ! -L "$d" ] || fail "$d não existe ou não é um diretório comum."
if [ -e "$f" ] || [ -L "$f" ]; then fail "$f já existe; não sobrescrevo."; fi
t=$(mktemp "$d/.restore.XXXXXX") || fail "Não consegui criar um temporário em $d."
trap 'rm -f -- "$t"' EXIT
printf 'Cópia offline (64 caracteres; não aparecem): ' >/dev/tty
IFS= read -rs h </dev/tty || h=""
printf '\n' >/dev/tty
h=${h//[[:space:]]/}
case $h in *[!0-9a-fA-F]*) h="" ;; esac
[ "${#h}" = 64 ] || { h=""; fail "Entrada inválida: são 64 caracteres hexadecimais."; }
printf '%b' "$(printf '%s' "$h" | sed 's/../\\x&/g')" >"$t"
h=""
[ "$(wc -c <"$t" | tr -d ' ')" = 32 ] || fail "A conversão não deu 32 bytes."
ln -- "$t" "$f" 2>/dev/null || fail "Não consegui criar $f (apareceu durante a restauração?); não sobrescrevo."
echo "Chave restaurada em $f (0600)."
EOF
sudo bash install.sh --check
```

Se a cópia estiver certa, o marcador antigo volta a valer, porque o resumo bate, e o `--check` mostra "cópia offline confirmada para esta chave". Se não bater, confira a cópia. Só apague o marcador se tiver certeza de que esta é a chave em uso.

## Validação na VPS

Evidências sanitizadas já registradas na Contabo:

- commit `89f2cb0`: `--check` e teste de integração descartável (imagens reais do servidor e do runner, Firecrawl simulado, login 201/401/403 e repetição) passaram;
- commit `2f56abf`: `--check` e teste de integração descartável completo passaram, incluindo remover a chave com a instalação de pé (para sem gerar outra) e restaurá-la (retoma). A recusa de dono divergente passou em 8 de 8 casos, no `--check` e na aplicação.

Falta a validação de Serve e Funnel na Contabo reinstalada. Registre evidências sanitizadas, sem IPs, nome do nó, e-mail, chave ou senhas:

1. `sudo bash install.sh --check` e depois `sudo bash install.sh`, num terminal interativo (`ssh -t`). Copie a chave offline e confirme.
2. Confira que nem a chave nem a senha aparecem em `history` ou em `journalctl`.
3. Abra uma segunda sessão SSH antes de fechar a primeira.
4. `sudo docker compose -p disruptive ps` mostra tudo saudável. `ss -ltn` mostra as portas do compose só em `127.0.0.1`.
5. Faça login pela URL do Serve (`tailscale serve status`), de um aparelho da tailnet.
6. Repita a validação de Serve e Funnel do [README do ingresso](../ingress/README.md#validação-na-vps).
7. Rode `sudo bash install.sh` de novo: sai com 0, sem pedir chave nem conta.
