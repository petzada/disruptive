# Ingresso da VPS: Serve e Funnel

Etapa da [spec M2-01](../../docs/specs/m2/01-instalador.md#separar-serve-e-funnel), issue #155. ADRs 0002, 0005 e 0008.

| Peça | O que faz |
|---|---|
| `ingress.sh` | Vincula o nó à tailnet quando preciso, configura o Serve privado e o Funnel de webhooks. Invocável pelo `install.sh` (#156) |
| `gate.ts` | Destino local do Funnel. Só conhece receptores de `/webhooks/*` e, sem receptor, responde 404 a tudo |
| `*.test.ts` | Testes isolados, com `tailscale`, `curl` e `id` simulados. Nada fala com a rede ou com a tailnet |

## Desenho

```
tailnet ──HTTPS :443  (Serve, privado)──▶ http://127.0.0.1:3000  bots-server (UI, API, WS, /healthz)
internet ─HTTPS :8443 (Funnel, público)─▶ http://127.0.0.1:3100  gate.ts (só /webhooks/<provedor>)
```

- **Portas distintas.** A Tailscale decide público ou privado por porta, e a última configuração vale para a porta inteira. Por isso a aplicação fica sozinha na 443, só com `serve`, e o Funnel fica na 8443, uma das portas que ele aceita (443, 8443 e 10000).
- **O destino público não tem caminho até a aplicação.** O `gate.ts` não tem upstream, proxy nem `fetch`. Nenhuma rota de UI, API, WS ou saúde existe nele, então nenhuma forma de caminho alcança o bots-server.
- **Até haver receptor, tudo é 404.** Com receptores, o gate lê o alvo bruto, sem normalizar, e recusa:
  - caminho ambíguo (codificação `%`, `\`, `.` ou `..`, `//`, `;`, consulta, maiúsculas no provedor, caracteres fora de `A-Za-z0-9._~-`): 400;
  - rota fora de `/webhooks/<provedor>` ou provedor sem receptor: 404;
  - método diferente de POST: 405. Troca de protocolo (`Upgrade`): 400. Corpo acima do limite (1 MiB): 413;
  - requisição que não passa no `verify` do provedor (assinatura HMAC ou token no caminho): 401, sem chamar `handle`.
- **Identidade do destino.** Toda recusa do gate traz o cabeçalho `x-disruptive-ingress: gate`. Antes de publicar, a etapa sonda `GET /`, `GET /healthz`, `GET /api/v1/bots`, `POST /`, `POST /healthz` e `POST /webhooks/probe` e exige 404 **com** esse cabeçalho em todas. A aplicação responde a `GET /healthz` com 200 ou 503, e um serviço qualquer que responda 404 não traz o cabeçalho. Nos dois casos, nada é publicado.
- As sondas usam `curl -q --noproxy '*' --proto '=http'`: sem `~/.curlrc`, sem proxy do ambiente e só HTTP. Erro do curl conta como falha.
- **Publicação insegura é retirada.** Se o Funnel da 8443 já aponta para o gate e o destino deixa de passar nas sondas, a etapa roda só `tailscale funnel --https=8443 off`, confere no status que a porta deixou de ser pública e sai com 4. Outras portas e configurações não são tocadas.
- O gate só escuta no loopback (`127.0.0.1` ou `::1`). Outro endereço faz o `startGate` falhar, e o ponto de entrada não aceita variável de host.

## Como usar

```sh
sudo bash deploy/ingress/ingress.sh           # aplica
sudo bash deploy/ingress/ingress.sh --check   # só verifica, sem escrever
```

Saídas, para o `install.sh` decidir o próximo passo:

| Código | Situação |
|---|---|
| 0 | Serve privado e Funnel de webhooks prontos |
| 1 | Erro ou configuração incompatível. Nada foi sobrescrito |
| 2 | Uso incorreto |
| 3 | Tailnet sem autorização (sem terminal, chave vazia, recusada ou nó aguardando aprovação). A etapa diz como retomar |
| 4 | Serve privado pronto e Funnel pendente: política da tailnet sem `funnel`, ou destino local ausente ou sem a identidade do gate. A publicação insegura, se existia, foi retirada |

### Auth key

- O nó já vinculado (`Running`) é reaproveitado sem pedir chave. Um nó `Stopped` volta com `tailscale up`, também sem chave.
- Sem vínculo, a chave é lida do terminal (`/dev/tty`) com `read -s`, sem eco. Ela nunca entra por argumento, variável de ambiente ou histórico.
- A chave vai para um arquivo `0600` num diretório temporário em `/run` (tmpfs) e é passada como `tailscale up --auth-key=file:<arquivo>`. O arquivo é apagado logo depois, e também na saída ou interrupção.
- Sem terminal, com chave vazia, fora do formato `tskey-...` ou recusada, a etapa sai com 3 e explica como retomar. SSH, firewall e interface pública não são tocados, e a aplicação segue só em `127.0.0.1`.

### Reexecução

- Rodar de novo não reescreve nada que já esteja certo.
- Se a 443 estiver pública com o nosso destino, a etapa reaplica `serve` e a porta volta a ser privada.
- Se a 443 ou a 8443 tiverem outro destino, se outra porta estiver pública no Funnel ou se o Serve tiver configuração desconhecida, a etapa para com diagnóstico, sem sobrescrever. Ela nunca usa `tailscale serve reset` nem `tailscale funnel reset`.
- O diagnóstico só cita portas e nomes de chaves. Destinos e caminhos configurados, que podem conter tokens, nunca saem do leitor de JSON.
- Status do Serve ilegível ou com estrutura desconhecida para a etapa antes de qualquer escrita, também no `--check`.
- A etapa só diz que a aplicação está privada depois de conferir o status.
- `--check` não escreve nada. Com o Funnel publicado e o destino inseguro, sai com 1; com o destino ausente e nada publicado, sai com 4. Nunca sai com 0 se o destino falhar.

### Pré-requisitos no host

Ficam com a etapa de host (#153) e a integração (#156):

- `tailscaled` instalado de fonte assinada e ativo;
- `python3` (lê o `--json` do tailscale), `curl` e `coreutils` (`timeout`);
- o `gate.ts` de pé no loopback do host, em `127.0.0.1:3100` (`INGRESS_GATE_PORT` muda só a porta). Num container, ele precisa da rede do host para escutar nesse loopback;
- HTTPS ligado na tailnet, para o Serve. O atributo `funnel` na política da tailnet, para o Funnel.

`INGRESS_TTY`, `INGRESS_RUNTIME_DIR` e `INGRESS_CMD_TIMEOUT` existem para os testes. Na VPS, ficam nos padrões.

## Sintaxe usada e fontes

Conferida na documentação oficial da Tailscale em 2026-12-14:

- [`tailscale serve`](https://tailscale.com/kb/1242/tailscale-serve): `tailscale serve --bg --https=443 http://127.0.0.1:3000`. `--bg` mantém a configuração. Para proxy, só `http://127.0.0.1` é aceito.
- [`tailscale funnel`](https://tailscale.com/kb/1311/tailscale-funnel) e [Funnel](https://tailscale.com/kb/1223/funnel): `tailscale funnel --bg --https=8443 http://127.0.0.1:3100`. Funnel só nas portas 443, 8443 e 10000. Serve e Funnel não dividem a mesma porta. Exige o atributo `funnel` em `nodeAttrs`.
- [`tailscale up`](https://tailscale.com/kb/1080/cli): `--auth-key` aceita o prefixo `file:`. `--timeout` evita espera sem fim.
- `serve status --json` e `status --json` existem, mas a documentação avisa que o formato pode mudar e não descreve os campos. A etapa lê `BackendState`, `TCP`, `Web`, `Handlers`, `Proxy` e `AllowFunnel`. Qualquer leitura inesperada para com diagnóstico, sem escrever.
- Para desligar só a porta do Funnel, a documentação manda repetir os flags com `off` no fim: `tailscale funnel --https=8443 off`.
- `serve` e `funnel` podem abrir uma aprovação no navegador e esperar. Cada chamada tem limite de 90 s.

## Validação na VPS

Fica com o dono, depois da revisão. Registrar evidências sanitizadas, sem nome do nó, IPs ou chave:

1. `sudo bash deploy/ingress/ingress.sh` num terminal interativo. Confirmar que a chave não aparece na tela nem em `history`.
2. `tailscale serve status` mostra a 443 só na tailnet e a 8443 com Funnel.
3. De fora da tailnet: a 443 não responde. Na 8443, `/`, `/healthz`, `/api/v1/bots` e `/webhooks/x` dão 404.
4. Rodar de novo: sai com 0 sem pedir chave. Uma segunda sessão SSH continua abrindo.
