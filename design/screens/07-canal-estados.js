/* Estados da tela 07 · Canal, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  const sel = $(".sidebar .nav-item.selected .count"); if (sel) sel.remove();
  const fixSb = () => { const s = $(".sidebar .nav-item.selected"); if (s) s.scrollIntoView({ block: "center" }); };
  document.querySelector(".scroll").scrollTop = 1e6;
  if (!st) { fixSb(); return; }
  document.title = "07 · Canal · " + st;
  const col = $("#col"), typing = $("#typing");
  const bot = (c, k, s, n, sz) => `<span class="bot ${sz || "lg"} c-${c}" data-kind="${k}" data-state="${s}" data-name="${n}"></span>`;
  const am = (c, k, s, name, cap, body) => `<div class="msg msg-agent"><div class="who">${bot(c, k, s, name)}<b>${name}</b><span class="cap">${cap}</span></div><div class="body">${body}</div></div>`;
  const men = (c, k, n) => `<span class="mention c-${c}">${bot(c, k, "free", n, "")}${n}</span>`;

  if (st === "vazio") {
    $("#chead .ch-title b").innerHTML = "ideias"; $("#chead .ch-title .cap").textContent = "Só você por enquanto";
    $("#chead .stack-bots").remove();
    col.innerHTML = `<div class="empty lg" style="margin-top:14vh"><div class="empty-title">#ideias está pronto</div><div class="empty-text">Um canal junta você e alguns bots numa conversa só. Eles respondem quando alguém os menciona, e podem chamar uns aos outros.</div><div class="suggest"><button class="btn btn-sec"><i class="ti ti-plus"></i>Adicionar bots</button></div></div>`;
    $(".composer .input").textContent = "Mensagem para #ideias. Use @ para chamar um bot.";
    const ps = $$(".panel .p-section");
    ps[0].innerHTML = `<div class="p-title"><span>Membros</span><span class="act">Adicionar bot</span></div><div class="member"><span class="avatar sm">MP</span><span class="ellipsis">Você</span><span class="rule">dono</span></div><div class="p-empty" style="margin-top:6px">Nenhum bot. Adicione um ou mencione com @ para chamar.</div>`;
    ps[2].innerHTML = `<div class="p-title"><span>Sessões abertas daqui</span><span>0</span></div><div class="p-empty">Quando um bot abrir uma sessão a partir do canal, ela aparece aqui.</div>`;
    ps[3].querySelector(".p-title span:last-child").textContent = "US$ 0";
    $$(".sidebar .nav-item.selected").forEach(a => a.classList.remove("selected"));
    [...$$(".sidebar .nav-item")].find(a => a.textContent.includes("ideias")).classList.add("selected");
    $(".stab.active .t").textContent = "ideias";
  }
  if (st === "loop-pausado") {
    typing.remove();
    col.insertAdjacentHTML("beforeend",
      am("teal", "dish", "free", "Tess", "Sonnet 5.5 · 11h02", `<p>${men("sky", "prop", "Deploy")} o Pix passou. Pode promover.</p>`) +
      am("sky", "prop", "free", "Deploy", "Sonnet 5.5 · 11h02", `<p>${men("teal", "dish", "Tess")} antes de promover, roda de novo o smoke de produção?</p>`) +
      am("teal", "dish", "free", "Tess", "Sonnet 5.5 · 11h04", `<p>${men("sky", "prop", "Deploy")} smoke ok. Mas a promoção depende do seu ok, não do meu.</p>`) +
      `<div class="notice warn" style="margin-bottom:var(--space-6)"><i class="ti ti-player-pause"></i><span>A Tess e o Deploy trocaram 6 mensagens seguidas sem você. Pausei o canal para não gastar à toa.</span><button class="btn btn-sec btn-sm">Deixar continuar</button><button class="btn btn-ghost btn-sm">Ler e decidir</button></div>`);
  }
  if (st === "aprovacao") {
    typing.remove();
    col.insertAdjacentHTML("beforeend", am("sky", "prop", "wait", "Deploy", "Sonnet 5.5 · aguardando você", `<p>Correção do Pix passou na bateria da Tess. Pronto para promover.</p><div class="card approval"><div class="card-head"><i class="ti ti-hand-stop"></i><b style="font-weight:500">Deploy quer promover para produção</b><span class="head-end"><span class="cap" style="color:inherit">deploy · vercel</span></span></div><div class="card-body"><div class="cmd">vercel promote loja-checkout-v2-14-0-rc-4.vercel.app --scope loja</div><div class="card-actions"><button class="btn btn-pri">Aprovar<kbd>Ctrl ↵</kbd></button><button class="btn btn-sec">Negar</button><span class="cap">também está em Aprovações</span></div></div></div>`));
    $('.member .bot.c-sky').dataset.state = "wait";
    $('.stack-bots .bot.c-sky').dataset.state = "wait";
  }
  if (st === "bot-desligado") {
    typing.remove();
    col.insertAdjacentHTML("beforeend", `<div class="msg msg-user"><div class="bubble"><span class="mention warn">${bot("slate", "bulb", "off", "Docs", "")}Docs · desligado</span> escreve as notas da versão a partir do changelog.</div></div><div class="notice" style="margin-bottom:var(--space-6)"><i class="ti ti-power"></i><span>O Docs está desligado e não faz parte do canal. A mensagem fica guardada para ele.</span><button class="btn btn-sec btn-sm">Ligar e adicionar</button></div>`);
  }
  if (st === "varios-escrevendo") {
    typing.innerHTML = `<span class="stack-bots">${bot("teal", "dish", "working", "Tess · QA", "sm")}${bot("sky", "prop", "working", "Deploy", "sm")}${bot("violet", "twin", "working", "Pesquisa", "sm")}</span><span>Tess, Deploy e Pesquisa estão escrevendo</span><span class="dots"><i></i><i></i><i></i></span>`;
    $(".composer .input").innerHTML = `<span class="mention c-violet">${bot("violet", "twin", "free", "Pesquisa", "")}Pesquisa</span> resume em 3 linhas para o post`;
    $(".composer .bar .btn-pri").disabled = false;
  }
  document.querySelector(".scroll").scrollTop = 1e6; fixSb();
})();
