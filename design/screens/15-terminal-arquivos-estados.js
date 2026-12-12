/* Estados da tela 15 · Terminal, arquivos e browser, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "15 · Terminal e arquivos · " + st;
  const P = '<span class="pr">loja-checkout <span class="br">fix/checkout-tax</span> $</span> ';
  const ln = (t, c) => `<div class="tl${c ? " " + c : ""}">${t}</div>`;
  const tabs = () => $$("#ttabs .ttab");
  const pick = i => { tabs().forEach((t, k) => { t.classList.toggle("selected", k === i); t.toggleAttribute("aria-selected", k === i); }); ["#tbody", "#tb-tests", "#tb-shell"].forEach((q, k) => $(q).hidden = k !== i); };
  const foot = html => $("#tfoot").innerHTML = html;
  const ptab = name => $$(".panel .tabs .tab").forEach(t => { const on = t.textContent.trim().startsWith(name); t.classList.toggle("selected", on); t.toggleAttribute("aria-selected", on); });
  const toEditor = () => { document.querySelector(".app").classList.remove("wide-panel"); $(".main .scroll").hidden = true; $(".main .composer-wrap").hidden = true; $("#editor").hidden = false; };

  if (st === "testes") {
    pick(1);
    $("#tinfo").innerHTML = '<i class="ti ti-sparkles"></i><span>Terminal do Claude Code</span><span style="flex:1"></span><span class="cap">terminou · código 0 · 0,3 s</span>';
    foot('<span class="cap" style="flex:1">Só leitura. Para pedir algo ao agente, escreva na conversa.</span><button class="btn btn-ghost btn-sm">Rodar no meu terminal</button>');
  }
  if (st === "erro") {
    tabs()[0].querySelector(".tdot").className = "tdot err";
    $("#tinfo").innerHTML = '<span class="mono ellipsis">~/…/worktrees/loja-checkout/fix-checkout-tax</span><span style="flex:1"></span><span class="cap" style="color:var(--color-danger-text)">saiu com erro · código 1</span>';
    $("#tbody").insertAdjacentHTML("beforeend",
      ln('<span class="mut">14h19:03</span> [vite] <span class="bad">Internal server error:</span> src/checkout/index.ts') +
      ln('<span class="bad">  Failed to resolve import "./shipping" from "src/checkout/index.ts".</span>') +
      ln('<span class="mut">  Does the file exist?</span>') +
      ln('<span class="mut">  at src/checkout/index.ts:4:28</span>') +
      ln('') + ln('<span class="bad">error:</span> script "dev" exited with code 1') + ln(P + '<span class="cur"></span>'));
    $("#tbody").scrollTop = 1e5;
    foot('<div class="notice danger"><i class="ti ti-alert-circle"></i><span>O <b>bun dev</b> parou com erro.</span><button class="btn btn-sec btn-sm">Mandar o erro ao agente</button><button class="btn btn-ghost btn-sm">Rodar de novo</button></div>');
  }
  if (st === "selecao") {
    const ls = $$("#tbody .tl"); [9, 10].forEach(i => ls[i].classList.add("sel"));
    foot('<span class="cap" style="flex:1">2 linhas selecionadas</span><button class="btn btn-ghost btn-sm">Copiar</button><button class="btn btn-sec btn-sm"><i class="ti ti-message-forward"></i>Mandar ao agente <kbd>Ctrl</kbd><kbd>L</kbd></button>');
  }
  if (st === "restaurado") {
    tabs()[0].querySelector(".tdot").className = "tdot";
    $("#tinfo").innerHTML = '<span class="mono ellipsis">~/…/worktrees/loja-checkout/fix-checkout-tax</span><span style="flex:1"></span><span class="cap">parado</span>';
    $("#tbody").insertAdjacentHTML("beforeend", ln('') + ln('<span class="mut">── restaurado · o app fechou ontem às 18h40 ──</span>') + ln(P + '<span class="cur"></span>'));
    foot('<span class="cap" style="flex:1">O histórico voltou; o bun dev não estava rodando.</span><button class="btn btn-sec btn-sm"><i class="ti ti-player-play"></i>Rodar bun dev de novo</button>');
  }
  if (st === "sem-terminal") {
    $("#ttabs").innerHTML = '<span class="cap" style="padding:0 var(--space-2)">Nenhum terminal</span>';
    $("#tinfo").hidden = true; $("#tfoot").hidden = true; ["#tbody", "#tb-tests", "#tb-shell"].forEach(q => $(q).hidden = true);
    $("#term").insertAdjacentHTML("beforeend", '<div class="empty" style="margin:auto;padding:var(--space-6)"><div class="empty-ico"><i class="ti ti-terminal-2"></i></div><div class="empty-title">Nenhum terminal aberto</div><div class="empty-text">O terminal abre na pasta desta thread. Os comandos que o agente roda também aparecem aqui, cada um na sua aba.</div><div class="actions"><button class="btn btn-sec">Abrir terminal <kbd>Ctrl</kbd><kbd>`</kbd></button></div></div>');
    $$(".panel .tabs .tab")[2].innerHTML = "Terminal";
  }
  if (["arquivos", "editando", "conflito", "grande"].includes(st)) { toEditor(); ptab("Terminal"); }
  if (st === "editando" || st === "conflito") {
    const t = $$("#edtabs .etab")[0]; t.classList.add("dirty"); t.querySelector(".x").innerHTML = '<i class="ti ti-point-filled"></i>';
    t.querySelector(".x").setAttribute("aria-label", "Não salvo. Fechar");
    const l = $$("#edbody .el");
    l[14].classList.add("cur", "mine");
    l[14].querySelector(".c").innerHTML = '  <span class="kw">const</span> tax = roundHalfUp(base * rules.rate(order.state, order.city), 2);<span class="caret"></span>';
  }
  if (st === "editando") {
    $("#edstate").textContent = "não salvo · Ctrl S salva";
    $(".ed-path").insertAdjacentHTML("afterend", '<div class="ed-note cap">O Claude Code vê sua edição na próxima mensagem dele, com o trecho que mudou.</div>');
  }
  if (st === "conflito") {
    $("#edstate").textContent = "não salvo";
    const l = $$("#edbody .el");
    l[13].classList.add("theirs"); l[13].querySelector(".c").innerHTML = '  <span class="kw">const</span> base = Math.max(0, discounted + shipping + order.fees);';
    $(".ed-path").insertAdjacentHTML("afterend", '<div class="notice warn ed-note"><i class="ti ti-alert-triangle"></i><span>O Claude Code mudou a linha 14 enquanto você editava a 15. As duas mudanças cabem juntas.</span><button class="btn btn-sec btn-sm">Juntar as duas</button><button class="btn btn-ghost btn-sm">Ver as duas versões</button><button class="btn btn-ghost btn-sm">Ficar só com a minha</button></div>');
  }
  if (st === "grande") {
    $$(".ftree .tnode").forEach(n => n.classList.remove("selected"));
    $$(".ftree .tnode")[6].classList.add("selected");
    $("#edtabs").innerHTML = '<button class="etab selected" role="tab" aria-selected="true"><i class="ti ti-file"></i>pedidos-2026.json<span class="x"><i class="ti ti-x"></i></span></button>';
    $(".ed-path").innerHTML = '<span class="mono">src / checkout / __tests__ / fixtures / <b>pedidos-2026.json</b></span><span style="flex:1"></span><span class="cap">JSON · 48 MB</span>';
    $("#edbody").outerHTML = '<div class="ed-empty"><div class="empty"><div class="empty-ico"><i class="ti ti-file-alert"></i></div><div class="empty-title">Arquivo grande demais para o editor</div><div class="empty-text">pedidos-2026.json tem 48 MB. Abrir aqui deixa o app lento; as primeiras mil linhas já dão para conferir.</div><div class="actions"><button class="btn btn-sec">Ver as primeiras mil linhas</button><button class="btn btn-ghost">Abrir no editor do sistema</button></div></div></div>';
  }
  if (st === "browser" || st === "browser-erro") {
    ptab("Browser");
    const tag = st === "browser"
      ? `<div class="pb-view"><div style="font:600 18px/1.3 var(--font-sans);margin-bottom:12px">Carrinho</div>
         <div style="display:grid;gap:8px;font-size:13px">
           <div style="display:flex;justify-content:space-between"><span>Camiseta básica · 2×</span><span>R$ 119,80</span></div>
           <div style="display:flex;justify-content:space-between"><span>Cupom BEMVINDO10</span><span style="color:var(--color-success-text)">− R$ 11,98</span></div>
           <div style="display:flex;justify-content:space-between"><span>Frete</span><span>grátis</span></div>
           <div style="display:flex;justify-content:space-between"><span>Imposto</span><span>R$ 19,41</span></div>
           <div style="display:flex;justify-content:space-between;border-top:1px solid var(--color-divider);padding-top:8px;font-weight:600"><span>Total</span><span>R$ 127,23</span></div>
         </div></div>
         <div class="pb-dev"><div class="tinfo"><span>Console</span><span class="cap">2</span><span style="flex:1"></span><button class="btn btn-ghost btn-sm">Mandar ao agente</button></div><div class="tbody">${ln('<span class="mut">14h18:02</span> [vite] connected.')}${ln('<span class="warn">⚠ 14h18:03</span> React Router: future flag v7_startTransition')}</div></div>`
      : `<div class="pb-view" style="display:grid;place-items:center"><div class="empty"><div class="empty-ico"><i class="ti ti-plug-connected-x"></i></div><div class="empty-title">Não conectou em localhost:5173</div><div class="empty-text">O servidor dev parou com erro no terminal "dev".</div><div class="actions"><button class="btn btn-sec">Ir para o terminal dev</button><button class="btn btn-ghost">Tentar de novo</button></div></div></div>`;
    $("#term").outerHTML = `<div class="pbrowser"><div class="pb-bar"><button class="btn btn-ghost btn-icon btn-sm" aria-label="Voltar"><i class="ti ti-arrow-left"></i></button><button class="btn btn-ghost btn-icon btn-sm" aria-label="Recarregar"><i class="ti ti-refresh"></i></button><div class="text"><i class="ti ti-world muted"></i><span class="ellipsis">localhost:5173/carrinho</span></div><button class="btn btn-ghost btn-icon btn-sm" aria-label="Escolher um elemento e mandar ao agente"><i class="ti ti-click"></i></button><button class="btn btn-ghost btn-icon btn-sm" aria-label="Abrir no navegador do sistema"><i class="ti ti-external-link"></i></button></div>${tag}</div>`;
  }
})();
