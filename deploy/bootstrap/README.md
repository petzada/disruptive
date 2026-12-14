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
5. **Deploy em `/opt/disruptive`.** O `compose.yaml`, o `compose/gate.yaml` e o `ingress/gate.ts` são copiados da distribuição. Apagar ou mover o clone não derruba nada.
6. **Imagens.** Sem imagens publicadas, `disruptive-bots-server:<versão>` e `disruptive-runner:<versão>` são construídas desta distribuição, uma vez por versão. A versão vem de `git describe --always --dirty` (ou de `DISRUPTIVE_VERSION`). Rode de um commit limpo: com mudanças locais, a versão termina em `-dirty` e não muda com novas edições. `BOTS_SERVER_IMAGE` e `RUNNER_IMAGE` trocam por imagens publicadas.
7. **Compose** (`docker compose up -d --wait`): bots-server, Postgres, Firecrawl e o gate. O runner fica só como imagem. As variáveis sem segredo ficam em `/etc/disruptive/compose.env` (0600).
8. **Conta do dono** pelo `bun bootstrap-owner.js` da imagem do bots-server (M2-02):
   - primeiro, uma sonda sem entrada. Com dono, o comando sai com 3 antes de ler qualquer coisa, e isso é sucesso;
   - sem dono, o comando roda ligado ao terminal, que pede e-mail e senha sem eco. O instalador nunca vê esses valores;
   - sem terminal, ou com entrada cancelada, fica pendente (código 3).
9. **Ingresso** (`deploy/ingress/ingress.sh`, #155): Serve privado na 443 e Funnel de webhooks na 8443. Tailnet sem autorização (3) ou Funnel pendente (4) viram pendência; outro código é erro.
10. **`BOTS_WEB_ORIGIN`**: `https://` mais o nome MagicDNS do nó (`tailscale status --json`, `Self.DNSName`), em minúsculas e sem o ponto final. Fora do formato, não é usado. Quando muda, o bots-server é recriado. Sem tailnet ativa, fica vazio e o login web responde 403 até a próxima execução. O valor não é impresso.

## Pastas e arquivos de estado

Antes de ler, gravar ou mudar permissões, o bootstrap confere `/etc/disruptive`, `secrets/`, `/opt/disruptive` e as subpastas `compose` e `ingress`, além da chave, do marcador, dos segredos, do `compose.env` e dos arquivos do deploy:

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

Variáveis só para testes: `DISRUPTIVE_HOST_ROOT`, `DISRUPTIVE_COMPOSE_PROJECT`, `DISRUPTIVE_HTTP_PORT`, `DISRUPTIVE_GATE_PORT`, `DISRUPTIVE_COMPOSE_OVERRIDE`, `DISRUPTIVE_TTY_IN`, `DISRUPTIVE_TTY_OUT`, `DISRUPTIVE_OWNER_INPUT_FILE`, `DISRUPTIVE_INGRESS_SCRIPT`, `DISRUPTIVE_SKIP_INGRESS` e `DISRUPTIVE_TEST_WEB_ORIGIN`.

## Restaurar a chave mestra

Use quando o instalador disser que a chave sumiu mas há sinais de uma instalação anterior. Num terminal privado, rode o comando abaixo e digite a cópia offline (os 64 caracteres; espaços são ignorados) seguida de Enter. Ela é lida com `read -s`: não aparece na tela nem vai para argumento ou histórico. O arquivo novo sai 0600 e nunca sobrescreve uma chave existente:

```sh
sudo bash -c 'umask 077; set -C; f=/etc/disruptive/master.key; IFS= read -rs h </dev/tty; printf "%s" "$h" | python3 -I -c "import binascii,sys; d=binascii.unhexlify(\"\".join(sys.stdin.read().split())); assert len(d)==32; sys.stdout.buffer.write(d)" >"$f.new" && mv -n "$f.new" "$f"; h=""; rm -f "$f.new"'
sudo bash install.sh --check
```

Se a cópia estiver certa, o marcador antigo volta a valer, porque o resumo bate, e o `--check` mostra "cópia offline confirmada para esta chave". Se não bater, confira a cópia. Só apague o marcador se tiver certeza de que esta é a chave em uso.

## Validação na VPS

Validação parcial já feita pelo dono na Contabo, com o commit `89f2cb0`: o `--check` e o teste de integração descartável passaram (imagens reais do servidor e do runner, Firecrawl simulado, login 201/401/403 e repetição). As correções posteriores (indícios de instalação anterior, marcador ligado à chave, volumes com falha fechada e validação de caminhos) precisam ser revalidadas.

A validação final fica com o dono, depois da revisão, na Contabo reinstalada. Registre evidências sanitizadas, sem IPs, nome do nó, e-mail, chave ou senhas:

1. `sudo bash install.sh --check` e depois `sudo bash install.sh`, num terminal interativo (`ssh -t`). Copie a chave offline e confirme.
2. Confira que nem a chave nem a senha aparecem em `history` ou em `journalctl`.
3. Abra uma segunda sessão SSH antes de fechar a primeira.
4. `sudo docker compose -p disruptive ps` mostra tudo saudável. `ss -ltn` mostra as portas do compose só em `127.0.0.1`.
5. Faça login pela URL do Serve (`tailscale serve status`), de um aparelho da tailnet.
6. Repita a validação de Serve e Funnel do [README do ingresso](../ingress/README.md#validação-na-vps).
7. Rode `sudo bash install.sh` de novo: sai com 0, sem pedir chave nem conta.
