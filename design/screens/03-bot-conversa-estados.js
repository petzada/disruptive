/* Estados da tela 03 · conversa com bot, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  const scrollEnd = () => { const s = $(".scroll"); s.scrollTop = 1e6; };
  if (!st) { scrollEnd(); return; }
  document.title = "03 · Conversa com bot · " + st;
  const lastMsg = () => [...$$(".msg-agent")].pop();
  const setBot = (state, sub, tabSt) => {
    $$('.bot[data-name="Tess · QA"]').forEach(b => { if (!b.closest(".msg-agent") || b.closest(".msg-agent") === lastMsg()) b.dataset.state = state; });
    $("#headsub").textContent = sub;
    const tab = $(".stab.active .st"); tab.className = "st " + (tabSt || ""); tab.innerHTML = tabSt === "wait" ? '<i class="ti ti-hand-stop"></i>' : tabSt === "err" ? '<i class="ti ti-alert-circle"></i>' : tabSt === "idle" ? "" : '<span class="spin"></span>';
  };
  const stopToSend = () => { const b = $(".composer .bar .btn-sec"); b.outerHTML = '<button class="btn btn-pri btn-icon" aria-label="Enviar" disabled><i class="ti ti-arrow-up"></i></button>'; };
  const finishLast = (html) => { lastMsg().querySelector(".who .cap").textContent = "Sonnet 5.5 · 14h31"; lastMsg().querySelector(".body").innerHTML = html; };
  const steps = `<div class="steps"><div class="step done"><i class="ti ti-circle-check"></i>Atualizou <span class="mono">loja-checkout</span> para <span class="mono">main@4f2c1a9</span><span class="right">4s</span></div><div class="step done"><i class="ti ti-circle-check"></i>Rodou <span class="mono">bun test src/cart</span> · 212 passaram, <span style="color:var(--color-danger-text)">3 falharam</span><span class="right">1m 48s</span></div><div class="step done"><i class="ti ti-circle-check"></i>Reproduziu a falha de <span class="mono">cupom acumulado</span><span class="right">1m 20s</span></div></div>`;
  const report = `<p>Quebraram 3 testes, todos pela mesma causa: o commit <span class="mono">9b1e3d2</span> soma os cupons antes de aplicar, então dois cupons de 10% viram 20% em vez de 19%.</p>`;
  const strip = (cls, icon, text, action) => { const d = document.createElement("div"); d.className = "notice " + cls; d.style.margin = "0 var(--space-3) var(--space-2)"; d.innerHTML = `<i class="ti ${icon}"></i><span>${text}</span>${action || ""}`; $(".composer-wrap .inner").prepend(d); };

  if (st === "vazio") {
    $(".col").innerHTML = `<div class="empty lg" style="margin-top:14vh"><span class="bot xl c-teal" data-kind="dish" data-state="free" data-name="Tess · QA"></span><div class="empty-title">Converse com a Tess</div><div class="empty-text">Revisa testes e caça bugs no carrinho. Ela lembra do que vocês combinarem aqui.</div><div class="suggest"><button class="btn btn-sec">Roda os testes do carrinho e me diz o que quebrou</button><button class="btn btn-sec">O que você já sabe sobre o loja-checkout?</button><button class="btn btn-sec">Revisa a cobertura de src/cart/shipping</button></div></div>`;
    setBot("free", "livre · Revisa testes e caça bugs no carrinho", "idle");
    $(".queued").remove(); stopToSend();
    $(".composer .input").textContent = "Mensagem para a Tess";
    $(".composer .ctx").style.setProperty("--p", 0); $(".composer .ctx").lastChild.textContent = "0%";
    $$(".panel .p-section")[0].innerHTML = `<div class="p-title"><span>Fila</span><span>0</span></div><div class="cap">Nada na fila.</div>`;
    $$(".panel .p-section")[1].innerHTML = `<div class="p-title"><span>Memória</span></div><div class="cap">Vazia. O que vocês combinarem fica aqui, e você pode apagar qualquer nota.</div>`;
    $$(".panel .p-section")[2].remove();
    const u = $$(".panel .p-section")[2]; u.querySelector(".p-title span:last-child").textContent = "US$ 0 de 20"; u.querySelector(".meter i").style.width = "0";
  }
  if (st === "livre") {
    finishLast(steps + report + `<p>Abri a thread <a class="link">Corrigir soma de cupons acumulados</a> no loja-checkout; o Claude Code já está nela.</p>`);
    setBot("free", "livre · Revisa testes e caça bugs no carrinho", "idle");
    $(".queued").remove(); stopToSend();
    $(".composer .input").textContent = "Mensagem para a Tess";
  }
  if (st === "aguardando") {
    finishLast(steps + report + `<div class="card approval"><div class="card-head"><i class="ti ti-hand-stop"></i><b style="font-weight:500">Tess quer abrir uma thread de código</b><span style="flex:1"></span><span class="cap" style="color:inherit">loja-checkout</span></div><div class="card-body"><div class="cmd">Nova thread: "Corrigir soma de cupons acumulados" · Claude Code · Opus 5.5 · worktree nova a partir de main</div><div class="card-actions"><button class="btn btn-pri">Aprovar<kbd>Ctrl ↵</kbd></button><button class="btn btn-sec">Negar</button><button class="btn btn-ghost btn-sm">Sempre permitir que a Tess abra threads neste projeto</button></div></div></div>`);
    lastMsg().querySelector(".who .cap").outerHTML = '<span class="cap" style="color:var(--color-warn-text)">aguardando você · 1m 05s</span>';
    setBot("wait", "aguardando você · Revisa testes e caça bugs no carrinho", "wait");
    $('.sidebar .nav-item.selected').insertAdjacentHTML("beforeend", '<span class="pip warn"></span>');
  }
  if (st === "desligado") {
    finishLast(steps + report);
    setBot("off", "desligada · Revisa testes e caça bugs no carrinho", "idle");
    $$('.sidebar .bot[data-name="Tess · QA"]').forEach(b => b.dataset.state = "off");
    $(".queued").remove(); stopToSend();
    $(".composer .input").textContent = "Mensagem para a Tess. Ela lê quando for ligada.";
    strip("", "ti-power", "A Tess está desligada. As mensagens esperam até você ligar.", '<span style="flex:1"></span><button class="btn btn-sec btn-sm">Ligar</button>');
  }
  if (st === "erro") {
    lastMsg().querySelector(".who .cap").outerHTML = '<span class="cap" style="color:var(--color-danger-text)">falhou · 14h29</span>';
    lastMsg().querySelector(".body").innerHTML = `<div class="steps"><div class="step done"><i class="ti ti-circle-check"></i>Atualizou <span class="mono">loja-checkout</span> para <span class="mono">main@4f2c1a9</span><span class="right">4s</span></div><div class="step err"><i class="ti ti-alert-circle"></i>Não consegui rodar <span class="mono">bun test src/cart</span>: <span class="mono">bun</span> não está instalado na pasta da Tess<span class="right">2s</span></div></div><div class="notice danger"><i class="ti ti-alert-triangle"></i><span>A tarefa parou na instalação. Nada foi alterado no projeto.</span><button class="btn btn-ghost btn-sm">Ver log</button><button class="btn btn-sec btn-sm">Tentar de novo</button></div>`;
    setBot("err", "erro na última tarefa · Revisa testes e caça bugs no carrinho", "err");
    $$('.sidebar .bot[data-name="Tess · QA"]').forEach(b => b.dataset.state = "err");
    $(".queued").remove(); stopToSend(); $(".composer .input").textContent = "Mensagem para a Tess";
  }
  if (st === "caiu") {
    setBot("err", "sem resposta · Revisa testes e caça bugs no carrinho", "err");
    lastMsg().querySelector(".who .cap").textContent = "sem resposta há 2m";
    const now = lastMsg().querySelector(".step.now"); now.className = "step skip"; now.innerHTML = '<i class="ti ti-player-pause"></i><span>Parou ao reproduzir a falha de <span class="mono">cupom acumulado</span></span>';
    stopToSend(); $(".composer .input").textContent = "Mensagem para a Tess. Ela lê quando voltar.";
    $(".card.live").classList.add("ended"); $(".card.live .livedot").classList.add("off"); $(".card.live .card-head .cap").textContent = "parou"; $(".card.live .card-head .btn").remove();
    const b = document.createElement("div"); b.className = "banner danger";
    b.innerHTML = '<i class="ti ti-plug-x"></i><span>A Tess parou de responder. O processo dela caiu há 2 minutos; a fila está guardada.</span><span style="flex:1"></span><button class="btn btn-ghost btn-sm">Ver log</button><button class="btn btn-sec btn-sm">Reiniciar a Tess</button>';
    $(".thread-head").after(b);
  }
  if (st === "limite") {
    finishLast(steps + report + `<div class="stopped">Pausada pelo limite de gasto. Abrir a thread de correção ficou na fila.</div>`);
    setBot("off", "pausada pelo limite · Revisa testes e caça bugs no carrinho", "idle");
    stopToSend(); $(".composer .input").textContent = "Mensagem para a Tess. Ela lê quando o limite for liberado.";
    strip("warn", "ti-coin", "Limite de US$ 20 deste mês atingido. A Tess volta no dia 1º, ou agora se você aumentar.", '<span style="flex:1"></span><button class="btn btn-sec btn-sm">Aumentar limite</button>');
    const u = $$(".panel .p-section")[3]; u.querySelector(".p-title span:last-child").textContent = "US$ 20,00 de 20"; u.querySelector(".meter").classList.add("danger"); u.querySelector(".meter i").style.width = "100%"; u.querySelector(".cap").textContent = "Pausada até 1º de janeiro.";
  }
  if (st === "assumido") {
    const c = $(".card.live"); c.classList.add("taken");
    c.querySelector(".card-head").innerHTML = '<i class="ti ti-hand-grab"></i><span class="ellipsis">Você está no controle do terminal da Tess</span><span style="flex:1"></span><button class="btn btn-sec btn-sm">Devolver</button>';
    setBot("wait", "pausada · você está no terminal dela", "wait");
    lastMsg().querySelector(".who .cap").textContent = "pausada enquanto você usa o terminal";
  }
  if (st === "reserva") {
    const n = document.createElement("div"); n.className = "notice"; n.style.marginTop = "var(--space-3)";
    n.innerHTML = '<i class="ti ti-switch-horizontal"></i><span>Claude Sonnet 5.5 no limite até 16h. A Tess passou para o GPT-5.5 Codex (reserva).</span><span style="flex:1"></span><button class="btn btn-ghost btn-sm">Desfazer</button>';
    lastMsg().querySelector(".steps").after(n);
    lastMsg().querySelector(".who .cap").textContent = "GPT-5.5 Codex · trabalhando · 3m 12s";
    $(".composer .picker").innerHTML = '<i class="ti ti-terminal-2"></i><span class="ellipsis">GPT-5.5 Codex</span><i class="ti ti-chevron-down muted" style="font-size:13px"></i>';
  }
  if (window.drawBots) window.drawBots(); else document.addEventListener("DOMContentLoaded", () => window.drawBots());
  scrollEnd();
})();
