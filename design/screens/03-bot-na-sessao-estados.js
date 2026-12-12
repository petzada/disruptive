/* Estados da tela 03 · bot dentro da sessão e cartão de chave, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q);
  const end = () => { $(".scroll").scrollTop = 1e6; };
  const draw = () => { if (window.drawBots) window.drawBots(); else document.addEventListener("DOMContentLoaded", () => window.drawBots()); };
  if (!st) { draw(); end(); return; }
  document.title = "03 · Bot na sessão · " + st;
  const BOT = (c, k, s, n, cls = "") => `<span class="bot ${cls} c-${c}" data-kind="${k}" data-state="${s}" data-name="${n}"></span>`;
  const card = $("#propcard"), body = $("#tessbody");
  const resolved = (icon, text, right) => `<div class="card resolved done"><div class="card-head"><i class="ti ${icon}"></i><span class="ellipsis">${text}</span><span style="flex:1"></span>${right}</div></div>`;

  if (st === "mencao") {
    $("#tessmsg").remove(); document.querySelectorAll(".msg-user")[1].remove();
    $(".composer .input").classList.add("filled"); $(".composer .input").innerHTML = 'guarda isso como rotina sua: @te<span class="caret"></span>';
    $(".composer-wrap .inner").insertAdjacentHTML("afterbegin", `<div class="menu models mentions" role="listbox" aria-label="Bots">
      <div class="grp">Bots</div>
      <a class="nav-item is-focus">${BOT("teal","dish","free","Tess · QA")}<span class="ellipsis">Tess · QA</span><span class="count">livre</span></a>
      <a class="nav-item">${BOT("violet","twin","free","Pesquisa")}<span class="ellipsis">Pesquisa · testes de carga</span><span class="count">livre</span></a>
      <a class="nav-item">${BOT("slate","bulb","off","Docs")}<span class="ellipsis">Docs · textos de teste</span><span class="count warn">desligado</span></a>
    </div>`);
  }
  if (st === "criada") {
    card.outerHTML = resolved("ti-circle-check", "Rotina criada: Testes de imposto do checkout", '<span class="cap">avisa aqui se falhar · </span><a class="link cap">Ver nas rotinas da Tess</a>');
    body.insertAdjacentHTML("beforeend", "<p>Feito. Rodo a cada mudança em <span class=\"mono\">src/checkout</span> e só apareço aqui se algo quebrar.</p>");
  }
  if (st === "permissao") {
    card.outerHTML = `<div class="card approval proposal"><div class="card-head">${BOT("teal","dish","wait","Tess · QA","sm")}<b>Tess quer acesso ao loja-checkout</b><span style="flex:1"></span><span class="cap" style="color:inherit">permissão</span></div><div class="card-body"><dl class="kv"><dt>Para</dt><dd>A rotina "Testes de imposto do checkout"</dd><dt>Acesso</dt><dd><div class="ok"><i class="ti ti-folder"></i>Ler <span class="mono">~/code/loja-checkout</span> (fora da pasta dela)</div><div class="ok"><i class="ti ti-terminal-2"></i>Rodar <span class="mono">bun test src/checkout</span></div></dd></dl><div class="card-actions"><button class="btn btn-pri">Permitir só nesta rotina</button><button class="btn btn-sec">Permitir sempre</button><button class="btn btn-ghost">Negar</button></div></div></div>`;
    body.querySelector("p").textContent = "Antes de montar a rotina, preciso de acesso ao projeto: ele fica fora da minha pasta de trabalho.";
  }
  if (st === "parecida") {
    card.querySelector(".card-head .cap").textContent = "parecida com uma que existe";
    card.querySelector(".kv").insertAdjacentHTML("beforebegin", '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-copy"></i><span>A Tess já tem "Testes do carrinho" com o mesmo gatilho em <span class="mono">src/checkout</span>.</span></div>');
    card.querySelector(".card-actions").innerHTML = '<button class="btn btn-pri">Atualizar a existente</button><button class="btn btn-sec">Criar outra</button><button class="btn btn-ghost">Agora não</button>';
  }
  if (st === "ocupado" || st === "desligado") {
    $("#tessmsg").remove();
    const m = document.querySelectorAll(".msg-user")[1];
    if (st === "ocupado") {
      m.insertAdjacentHTML("afterend", '<div class="cap" style="text-align:right;margin-top:calc(-1 * var(--space-4))"><i class="ti ti-clock-hour-4"></i> Na fila da Tess (2ª). Ela responde aqui quando chegar a vez.</div>');
    } else {
      m.querySelector(".mention").className = "mention warn"; m.querySelector(".mention").innerHTML = BOT("slate","dish","off","Tess · QA") + "Tess · desligada";
      m.insertAdjacentHTML("afterend", '<div style="display:flex;justify-content:flex-end;gap:var(--space-2);align-items:center;margin-top:calc(-1 * var(--space-4))"><span class="cap">A Tess está desligada; a mensagem espera.</span><button class="btn btn-sec btn-sm">Ligar e enviar</button></div>');
    }
  }
  if (st === "rodou") {
    card.outerHTML = resolved("ti-circle-check", "Rotina criada: Testes de imposto do checkout", '<span class="cap">ontem, 14h22</span>');
    $(".col").insertAdjacentHTML("beforeend", `<div class="marker"><span>hoje</span></div><div class="msg msg-agent"><div class="who">${BOT("teal","dish","free","Tess · QA","lg")}<b>Tess</b><span class="from">rotina Testes de imposto do checkout · 09h14</span></div><div class="body"><div class="steps"><div class="step err"><i class="ti ti-alert-circle"></i><span class="mono">tax.test.ts</span>: 1 de 48 falhou depois de <span class="mono">a71c0e4</span> (Ana, "ajusta arredondamento")<span class="right">31s</span></div></div><p>O arredondamento voltou a ser feito antes do desconto, então o cupom de 100% com frete grátis gera R$ −0,01 de imposto. Quer que eu abra a correção aqui nesta sessão?</p><div class="card-actions"><button class="btn btn-sec btn-sm">Corrigir nesta sessão</button><button class="btn btn-ghost btn-sm">Ver log</button></div></div></div>`);
  }

  /* Cartão de chave */
  const KEYHEAD = (who, what) => `<div class="card-head"><i class="ti ti-key"></i><b>${who}</b><span style="flex:1"></span><span class="cap">${what}</span></div>`;
  if (st && st.startsWith("chave")) {
    $("#tessmsg").remove(); document.querySelectorAll(".msg-user")[1].remove();
    $(".col").insertAdjacentHTML("beforeend", '<div class="msg msg-user"><div class="bubble">Agora conecta o MCP da Stripe e cobre o webhook de reembolso com teste.</div></div>');
    const agent = (inner, cap = "Opus 5.5 · 14h26") => `<div class="msg msg-agent"><div class="who"><span class="avatar lg agent"><i class="ti ti-sparkles"></i></span><b>Claude Code</b><span class="cap">${cap}</span></div><div class="body">${inner}</div></div>`;
    const intro = '<div class="steps"><div class="step done"><i class="ti ti-circle-check"></i>Achou o servidor MCP <span class="mono">stripe</span> no registro<span class="right">2s</span></div></div><p>Para conectar o MCP da Stripe preciso de uma chave de teste.</p>';
    let k = "";
    if (st === "chave") k = `<div class="card keycard">${KEYHEAD("Chave necessária: STRIPE_SECRET_KEY", "servidor MCP stripe")}<div class="card-body"><dl class="kv"><dt>Para</dt><dd>Conectar o MCP <span class="mono">stripe</span> e rodar os testes de webhook</dd><dt>Chave</dt><dd><div class="field-row"><div class="text"><span class="ph">sk_test_…</span></div><button class="btn btn-sec">Colar</button></div><div class="cap" style="margin-top:4px">Vai para o cofre do app. O modelo só recebe a referência, nunca o valor.</div></dd><dt>Guardar para</dt><dd><span class="scope"><button aria-pressed="true">Só loja-checkout</button><button>Todos os projetos</button></span></dd></dl><div class="card-actions"><button class="btn btn-pri" disabled>Salvar no cofre e usar</button><button class="btn btn-ghost">Agora não</button></div></div></div>`;
    if (st === "chave-salva") k = `<div class="card keycard">${KEYHEAD("Chave necessária: STRIPE_SECRET_KEY", "servidor MCP stripe")}<div class="card-body"><dl class="kv"><dt>Para</dt><dd>Conectar o MCP <span class="mono">stripe</span> e rodar os testes de webhook</dd><dt>Já está no cofre</dt><dd><div class="saved-key"><i class="ti ti-lock"></i><span class="mono">STRIPE_SECRET_KEY</span><span class="cap">loja-checkout · <span class="secret">••••4f2a</span> · salva em 12/11</span></div></dd></dl><div class="card-actions"><button class="btn btn-pri">Usar esta<kbd>Ctrl ↵</kbd></button><button class="btn btn-ghost">Usar outra chave</button></div></div></div>`;
    if (st === "chave-outro") k = `<div class="card keycard">${KEYHEAD("Chave necessária: STRIPE_SECRET_KEY", "servidor MCP stripe")}<div class="card-body"><dl class="kv"><dt>Para</dt><dd>Conectar o MCP <span class="mono">stripe</span> e rodar os testes de webhook</dd><dt>Em outro projeto</dt><dd><div class="saved-key other"><i class="ti ti-lock"></i><span class="mono">STRIPE_SECRET_KEY</span><span class="cap">disruptive-app · <span class="secret">••••91bd</span></span></div></dd></dl><div class="card-actions"><button class="btn btn-pri">Usar aqui também</button><button class="btn btn-sec">Colar outra</button></div></div></div>`;
    if (st === "chave-recusada") k = `<div class="card keycard">${KEYHEAD("Chave necessária: STRIPE_SECRET_KEY", "servidor MCP stripe")}<div class="card-body"><dl class="kv"><dt>Chave</dt><dd><div class="field-row"><div class="text err"><span class="secret">sk_test_••••••••••••c0de</span></div><button class="btn btn-sec">Colar outra</button></div><div class="field"><div class="msg err" style="margin-top:4px"><i class="ti ti-alert-circle"></i><span>A Stripe recusou a chave (401 · invalid_api_key). Ela não foi salva. <a>Ver log</a></span></div></div></dd></dl><div class="card-actions"><button class="btn btn-pri" disabled>Salvar no cofre e usar</button><button class="btn btn-ghost">Agora não</button></div></div></div>`;
    if (st === "chave-ok") k = `<div class="card resolved done"><div class="card-head"><i class="ti ti-lock"></i><span class="ellipsis"><span class="mono">STRIPE_SECRET_KEY</span> salva no cofre · loja-checkout · <span class="secret">••••4f2a</span></span><span style="flex:1"></span><a class="link cap">Ver no cofre</a></div></div><div class="steps" style="margin-top:var(--space-3)"><div class="step done"><i class="ti ti-circle-check"></i>Conectou o MCP <span class="mono">stripe</span> com <span class="mono">{{vault:loja-checkout/STRIPE_SECRET_KEY}}</span><span class="right">3s</span></div><div class="step now"><span class="spin"></span>Escrevendo o teste do webhook de reembolso</div></div>`;
    $(".col").insertAdjacentHTML("beforeend", agent(intro + k, st === "chave-ok" ? "Opus 5.5 · trabalhando" : "Opus 5.5 · aguardando você"));
  }
  draw(); end();
})();
