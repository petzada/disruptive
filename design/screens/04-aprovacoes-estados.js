/* Estados da tela 04 · Aprovações, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "04 · Aprovações · " + st;
  const setCount = (n, sub) => { $("#t1 .n").textContent = n; $("#hsub").textContent = sub; const c = [...$$(".sidebar .nav-item")].find(a => a.textContent.includes("Aprovações")); if (c) { const k = c.querySelector(".count"); if (n === "0") k.remove(); else k.textContent = n; } };
  const c1 = $("#c1");
  const resolved = (icon, txt, end) => `<div class="card resolved"><div class="card-head"><i class="ti ${icon}"></i><span class="ellipsis" style="flex:1;min-width:0">${txt}</span><span class="head-end"><span class="cap">${end}</span></span></div></div>`;

  if (st === "vazia") {
    $("#list").innerHTML = `<div class="empty" style="margin-top:16vh"><div class="empty-ico"><i class="ti ti-hand-stop"></i></div><div class="empty-title">Nada esperando você</div><div class="empty-text">Quando um bot ou uma sessão precisar de você (um comando fora do combinado, uma chave, um e-mail para enviar), o pedido aparece aqui e na conversa de onde veio.</div><div class="actions"><button class="btn btn-sec">Ver as resolvidas hoje</button></div></div>`;
    setCount("0", "nada esperando você"); $("#hint").remove();
    $$(".sidebar .pip.warn").forEach(p => p.remove());
  }
  if (st === "resolvidas") {
    $("#t1").classList.remove("selected"); $("#t1").setAttribute("aria-selected", "false"); $("#t2").classList.add("selected"); $("#t2").setAttribute("aria-selected", "true");
    $("#hint").remove();
    $("#list").innerHTML = `<div class="ap-list"><div class="ap-day">hoje</div>
      ${resolved("ti-shield-check", 'Tess · editar 3 arquivos em <span class="mono">src/cart</span>', "aprovado por você às 14h12")}
      ${resolved("ti-ban", 'Claude Code · <span class="mono">git push --force origin main</span>', "negado por você às 13h50")}
      ${resolved("ti-device-laptop", 'Deploy · promover <span class="mono">v2.13.2</span> para produção', "aprovado no cliente web às 11h04")}
      ${resolved("ti-lock", '<span class="mono">STRIPE_SECRET_KEY</span> salva no cofre · loja-checkout', "às 10h31")}
      ${resolved("ti-clock-x", 'Pesquisa · rodar <span class="mono">scrape-precos.ts</span>', "expirou às 09h40 · ela seguiu sem rodar")}
      <div class="ap-day">ontem</div>
      ${resolved("ti-circle-check", "Rotina criada: Testes de imposto do checkout", "aprovada por você às 14h22")}
      ${resolved("ti-mail-check", "Inbox · e-mail para a contabilidade sobre a nota 3381", "enviado às 18h05")}
      <div class="p-more" style="margin-top:var(--space-3)"><i class="ti ti-chevron-down"></i>Mais 5</div></div>`;
  }
  if (st === "aprovando") {
    c1.querySelector(".card-actions").innerHTML = `<button class="btn btn-pri is-loading"><span>Aprovar</span><kbd>Ctrl ↵</kbd></button><button class="btn btn-sec" disabled>Negar</button><button class="btn btn-ghost btn-sm" disabled>Sempre permitir nesta rotina</button>`;
  }
  if (st === "falhou") {
    c1.querySelector(".notice").outerHTML = `<div class="notice danger" style="margin:0 0 var(--space-3)"><i class="ti ti-alert-triangle"></i><span>Não consegui entregar a aprovação: a Tess não respondeu. O comando não rodou.</span></div>`;
  }
  if (st === "outro-cliente") {
    $("#g1").innerHTML = $("#g1 .ap-head").outerHTML + `<div class="card approval resolved"><div class="card-head"><i class="ti ti-device-laptop"></i><b style="font-weight:500">Tess quer rodar um comando fora da rotina</b><span class="head-end"></span></div><div class="card-body"><div class="cmd">bun run db:seed --env staging --reset</div><div class="card-actions"><span class="cap"><i class="ti ti-check" style="color:var(--color-success-text)"></i> Aprovado no cliente web às 14h32 · sai desta lista em instantes</span></div></div></div>`;
    setCount("4", "4 esperando você · de 3 bots e 1 sessão");
  }
  if (st === "expirou") {
    $("#g1").innerHTML = $("#g1 .ap-head").outerHTML + `<div class="card approval resolved"><div class="card-head"><i class="ti ti-clock-x"></i><b style="font-weight:500">Tess quer rodar um comando fora da rotina</b><span class="head-end"></span></div><div class="card-body"><div class="cmd">bun run db:seed --env staging --reset</div><div class="card-actions"><span class="cap">Expirou às 14h40 · a rotina terminou sem este passo e avisou na conversa</span><span style="flex:1"></span><button class="btn btn-sec btn-sm">Pedir de novo</button></div></div></div>`;
  }
  if (st === "muitas") {
    setCount("23", "23 esperando você · de 5 bots e 3 sessões");
    $("#g1 .ap-head .cap.ellipsis").textContent = 'rotina "Testes do carrinho" · sem você olhando · 6 pedidos';
    $("#g1").insertAdjacentHTML("beforeend", `<div class="card approval"><div class="card-head"><i class="ti ti-hand-stop"></i><b style="font-weight:500">Tess quer rodar um comando fora da rotina</b><span class="head-end"><span class="cap" style="color:inherit">comando · staging</span></span></div><div class="card-body"><div class="cmd">bunx playwright test e2e/carrinho --project=mobile-safari</div><div class="card-actions"><button class="btn btn-sec">Aprovar</button><button class="btn btn-ghost">Negar</button><button class="btn btn-ghost btn-sm">Sempre permitir nesta rotina</button></div></div></div><div class="p-more"><i class="ti ti-chevron-down"></i>Mais 4 da Tess</div>`);
    $("#list").insertAdjacentHTML("beforeend", `<div class="p-more" style="justify-content:center;margin-top:var(--space-2)"><i class="ti ti-chevron-down"></i>Mais 3 grupos · 12 pedidos</div>`);
  }
  if (st === "offline") {
    $("#list").insertAdjacentHTML("afterbegin", `<div class="notice warn" style="margin-bottom:var(--space-6)"><i class="ti ti-wifi-off"></i><span>Sem conexão com o servidor do app. Os pedidos continuam aqui e os botões voltam quando a conexão voltar.</span><button class="btn btn-sec btn-sm">Tentar agora</button></div>`);
    $$("#list .card .card-actions .btn, #list .card .scope button, #list .card .field-row .btn").forEach(b => b.disabled = true);
  }
  if (st === "foco") c1.classList.add("is-focus");
})();
