/* Estados da tela 10 · Busca (Ctrl K), por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  const chips = $$("#filters .chip");
  const pick = i => chips.forEach((c, k) => { c.style.background = k === i ? "var(--color-tint-selected)" : ""; c.style.color = k === i ? "var(--color-accent-text)" : ""; });
  pick(0);
  if (!st) return;
  document.title = "10 · Busca · " + st;
  const it = (icon, title, sub, end, sel) => `<div class="pal-item${sel ? " selected" : ""}" role="option">${icon.startsWith("<") ? icon : `<i class="ti ${icon}"></i>`}<span class="t"><span>${title}</span>${sub ? `<span class="cap">${sub}</span>` : ""}</span><span class="end">${end || ""}</span><kbd class="enter">↵</kbd></div>`;
  const bot = (c, k, s, n) => `<span class="bot c-${c}" data-kind="${k}" data-state="${s}" data-name="${n}"></span>`;
  const grp = t => `<div class="pal-group">${t}</div>`;

  if (st === "sem-busca") {
    $("#q").innerHTML = '<span class="caret"></span><span class="ph">Buscar sessões, bots, canais, mensagens e ações</span>';
    $("#pbody").innerHTML = grp("Recentes") +
      it("ti-message-circle", "Corrigir cálculo de imposto no checkout para pedidos com cupom e frete grátis", "loja-checkout · aguardando você", "há 12 min", 1) +
      it("ti-hash", "#lancamento-v2", "Tess, Deploy e Pesquisa", "há 20 min") +
      it(bot("teal", "dish", "wait", "Tess · QA"), "Tess · QA", "aguardando você", "bot") +
      it("ti-message-circle", "Port do cliente do Codex app-server para Bun", "disruptive-app · trabalhando", "agora") +
      grp("Ações") +
      it("ti-square-rounded-plus", "Nova sessão", "", "<kbd>Ctrl N</kbd>") +
      it("ti-robot", "Criar bot", "", "") +
      it("ti-hand-stop", "Abrir Aprovações", "5 esperando você", "") +
      it("ti-settings", "Configurações", "", "<kbd>Ctrl ,</kbd>");
  }
  if (st === "sem-resultado") {
    $("#q").innerHTML = 'webhook do mercadopago<span class="caret"></span>';
    $("#pbody").innerHTML = `<div class="pal-empty"><b>Nada com "webhook do mercadopago"</b>Procurei em sessões, bots, canais, mensagens e arquivos de todos os projetos.</div>` + grp("Ações") +
      it("ti-square-rounded-plus", 'Nova sessão sobre "webhook do mercadopago"', "em loja-checkout", "", 1) +
      it("ti-file-search", 'Procurar "webhook do mercadopago" nos arquivos de loja-checkout', "busca no código, com o ripgrep", "");
  }
  if (st === "buscando") {
    const g = [...$$("#pbody .pal-group")].find(x => x.textContent === "Mensagens");
    let n = g.nextElementSibling; while (n && !n.classList.contains("pal-group")) { const x = n.nextElementSibling; n.remove(); n = x; }
    g.insertAdjacentHTML("beforeend", '<span class="spin" style="width:11px;height:11px"></span>');
    g.insertAdjacentHTML("afterend", `<div class="pal-item" style="color:var(--color-text-muted)"><i class="ti ti-quote"></i><span class="t"><span>Procurando em 1.284 mensagens…</span></span></div>`);
  }
  if (st === "acoes") {
    $("#q").innerHTML = '&gt; bot<span class="caret"></span>';
    $("#filters").style.display = "none";
    $("#pbody").innerHTML = grp("Ações") +
      it("ti-robot", "Criar <mark>bot</mark>", "", "", 1) +
      it("ti-power", "Ligar <mark>bot</mark>: Docs", "desligado desde ontem", "") +
      it("ti-player-pause", "Pausar todos os <mark>bot</mark>s", "4 trabalhando agora · retomam com um clique", "") +
      it("ti-settings", "Configurações › <mark>Bot</mark>s", "", "");
    $("#pfoot").innerHTML = '<span><kbd>↵</kbd> faz</span><span>só ações, porque a busca começa com <kbd>&gt;</kbd></span>';
  }
  if (st === "filtro") {
    pick(4);
    $("#q").innerHTML = '<span class="chip" style="height:22px;margin-right:6px">em: loja-checkout <i class="ti ti-x"></i></span>cupom<span class="caret"></span>';
    $("#pbody").innerHTML = grp("Mensagens · 4 em loja-checkout") +
      it("ti-quote", "…o imposto estava sendo calculado antes do <mark>cupom</mark>, por isso o total ficava R$ 3,12 maior…", "Claude Code · Corrigir cálculo de imposto · 14h08", "", 1) +
      it("ti-quote", "Adicionei 3 casos: <mark>cupom</mark> de 10%, <mark>cupom</mark> de frete e os dois juntos.", "Tess · QA · Testes do carrinho · ontem", "") +
      it("ti-quote", "O <mark>cupom</mark> BLACK40 expira à meia-noite em UTC, não em Brasília.", "Você · Migrar webhooks do Stripe · 28/11", "") +
      it("ti-quote", "Endpoint de <mark>cupom</mark> responde 409 quando o carrinho já tem um aplicado.", "Pesquisa · #bugs-producao · 26/11", "");
  }
  if (st === "fechada") $("#scrim").remove();
})();
