# ADR 0006: navegadores (extensão, preview, browser do bot, internet emprestada)

- **Status:** aceito em 2026-12-11. A extensão e o preview entram no M5, o browser do bot no M4 e a internet emprestada no M4.
- **Origem:** `docs/07` B1, D11, E5; o Doug em doug-0062, 0073, 0078 e 0079.

## Contexto
O agente precisa operar sites logados (Meta Ads, por exemplo) sem login travando nem captcha. No Windows, nenhum app copia as sessões do Brave ou do Chrome (app-bound encryption), e o CDP não liga no perfil padrão (desde o Chrome 136).

## Decisão

### 1. Extensão disruptive (ADE, M5)
- **Formato:** MV3, para Brave, Chrome e Edge, instalada no **perfil principal** do usuário, com os logins de verdade. Permissões: `debugger`, `tabs`, `tabGroups`, `scripting`, `storage`, `sidePanel` e `activeTab`.
- **Conexão:** fala com o **ade-server local** por WebSocket em `127.0.0.1`, com um token de pareamento mostrado no app.
- **O agente da thread** recebe as ferramentas de browser como um servidor MCP local do ade-server: `browser_open`, `browser_read`, `browser_click`, `browser_type`, `browser_screenshot`, `browser_tabs` e `browser_close`. A extensão executa usando `chrome.debugger`, sempre num grupo de abas "disruptive".
- **Permissões e confirmações:**
  - o primeiro acesso a cada domínio pede permissão uma vez, com opção de lembrar;
  - ações de salvar, publicar, enviar ou pagar pedem confirmação no painel lateral e na thread.
- **Painel lateral:** mostra a thread ativa (a UI web em `?surface=extension`) e os botões "Assumir" e "Devolver".
- **Os bots da VPS não usam a extensão.**
- **Código base:** `D/apps/extension` (sem framework), adaptado para falar com o ade-server.

### 2. Preview embutido (ADE, M5)
- Uma webview do Tauri (WebView2), só para `localhost` e HTML/MCP Apps gerados.
- Inclui:
  - seletor de elemento, que manda o elemento ao composer;
  - gravação de fluxo;
  - leitura da aba atual.
- O seletor é um script injetado, portado do `PickPreload` do T3 sem o IPC do Electron.
- Também há o botão "Abrir no navegador do sistema".

### 3. Browser do bot (VPS, M4)
- `agent-browser` no container do bot, com perfil persistente por bot.
- Card ao vivo na conversa e na página do bot. O dono pode assumir e devolver com nota (`browser/{live,handoff,profiles}` do agentes.chat).
- A saída passa pelo proxy anti rede privada (ADR 0004).

### 4. Internet emprestada (M4)
- O bot pede num cartão: "usar a internet do seu PC para <domínio/tarefa>?".
- Aprovado, o browser daquele bot sai por um túnel até o ade-server, que repassa pela rede do PC. Isso vale até o fim da tarefa ou por no máximo 2 h.
- Com o PC desligado, o cartão diz isso e o pedido não é atendido.
- Base de código: `egress*` do agentes.chat (ADR 0237).

## Consequências
- O agente da ADE consegue operar sites com as suas sessões sem copiar cookies.
- A extensão é carregada em modo desenvolvedor (sem loja) e atualizada pelo app (ADR 0008).
