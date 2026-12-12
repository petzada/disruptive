/* Estados da tela 03 · criar bot, por ?state= */
(() => {
  const raw = new URLSearchParams(location.search).get("state") || "";
  const fim = raw.endsWith("-fim"); /* "-fim" mostra o fim do formulário */
  const st = raw.replace(/-fim$/, "") === "padrao" ? null : raw.replace(/-fim$/, "") || null;
  const $ = q => document.querySelector(q);
  const draw = () => { if (window.drawBots) window.drawBots(); else document.addEventListener("DOMContentLoaded", () => window.drawBots()); };
  const face = (c, k, s) => document.querySelectorAll("#pv, #pvsm").forEach(b => { b.className = b.className.replace(/c-\w+/, "c-" + c); b.dataset.kind = k; if (s) b.dataset.state = s; });
  const pick = (c, k) => {
    document.querySelectorAll(".swatch").forEach(x => x.setAttribute("aria-checked", x.classList.contains("c-" + c)));
    document.querySelectorAll(".acc").forEach(x => { x.setAttribute("aria-checked", x.querySelector(".bot").dataset.kind === k); x.querySelector(".bot").className = "bot lg c-" + c; });
    face(c, k);
  };
  const msg = (field, kind, icon, html) => $(field).insertAdjacentHTML("beforeend", `<div class="msg ${kind}"><i class="ti ${icon}"></i><span>${html}</span></div>`);
  if (st) document.title = "03 · Criar bot · " + st;

  if (st === "primeira") {
    document.querySelector(".sb-section:nth-of-type(2) .nav").innerHTML = '<p class="cap" style="padding:4px 8px;margin:0">Nenhum bot ainda.</p>';
    $("#ftitle").textContent = "Seu primeiro bot";
    $("#fsub").innerHTML = "Um bot é um colega com rosto, memória e pasta própria. Ele trabalha sozinho na fila dele, conversa com você e com as suas sessões, e pede permissão antes do que você não liberou.";
    $("#fsub").style.maxWidth = "620px";
    $("#tpls").className = "tpls"; $("#tpls").style.marginTop = "var(--space-6)";
    document.querySelectorAll(".tpl").forEach(t => t.setAttribute("aria-checked", "false"));
    $("#botform").remove();
    $("#fhead").insertAdjacentHTML("beforeend", '<p class="cap" style="margin-top:var(--space-4)">Escolher um modelo preenche o formulário; você ajusta o que quiser antes de criar.</p>');
  }
  if (st === "validacao") {
    pick("coral", "antenna");
    $("#nome").classList.add("err"); $("#nome").innerHTML = 'Maria Fernanda Revisora de Pull Requests<span class="count">40/40</span>';
    msg("#f-nome", "err", "ti-alert-circle", 'Já existe um bot chamado "Maria Fernanda Revisora de Pull Requests". Escolha outro nome.');
    $("#cor-help").remove();
    msg("#sec-rosto .field:last-child", "warn", "ti-alert-triangle", "Mesma cor e acessório da Maria Fernanda: dá para confundir na sidebar. Não impede de criar.");
    ["#pvname", "#pvsmname"].forEach(q => $(q).textContent = "Maria Fernanda Revisora de Pull Requests");
  }
  if (st === "nome-vazio") {
    $("#nome").classList.add("err"); $("#nome").innerHTML = '<span class="ph">Ex.: Tess · QA</span><span class="count">0/40</span>';
    msg("#f-nome", "err", "ti-alert-circle", "Dê um nome ao bot para criar.");
    ["#pvname", "#pvsmname"].forEach(q => $(q).textContent = "Sem nome");
    ["#pvname", "#pvsmname"].forEach(q => $(q).style.color = "var(--color-text-placeholder)");
  }
  if (st === "longo") {
    $("#nome").innerHTML = 'Tess · QA do checkout, carrinho e frete<span class="count">40/40</span>';
    ["#pvname", "#pvsmname"].forEach(q => $(q).textContent = "Tess · QA do checkout, carrinho e frete");
    const extra = ["\n\nCOMO REPORTAR", "- Comece pelo resultado: passou ou falhou, quantos testes.", "- Cole o comando exato para reproduzir, sem abreviar caminhos.", "- Aponte o commit suspeito com autor e mensagem.",
      "\nO QUE NUNCA FAZER", "- Não aprovar nem fazer merge de PR.", "- Não mexer em src/payments sem perguntar.", "- Não apagar snapshots de teste para fazer passar.",
      "\nAMBIENTES", "- Staging: staging.loja.com, usuário de teste do 1Password.", "- Produção: só leitura, e só os logs."].join("\n");
    $("#instr").textContent += extra;
    $("#f-instr .help").textContent = "6.102 caracteres · o campo cresce até 16 linhas e depois rola.";
    setTimeout(() => { $("#instr").scrollTop = 120; }, 50);
  }
  if (st === "criando") {
    $("#criar").classList.add("is-loading"); $("#criar").innerHTML = "<span>Criar bot</span>";
    document.querySelectorAll("#botform .btn:not(#criar), #botform .swatch, #botform .acc, .tpl").forEach(b => b.setAttribute("disabled", ""));
    $("#ffoot .cap").textContent = "Criando a pasta e a conversa da Tess…";
  }
  if (st === "falha-pasta") {
    $("#pasta").classList.add("err"); $("#pasta").textContent = "/opt/bots/tess-qa";
    $("#f-pasta .help").remove();
    msg("#f-pasta", "err", "ti-alert-circle", 'Sem permissão para criar a pasta em <span class="mono">/opt/bots</span>. Nada foi criado.<br><a>Escolher outra pasta</a> · <a>Usar a padrão</a>');
  }
  if (st === "modelo-indisponivel") {
    $("#modelo").classList.add("warn"); $("#modelo").innerHTML = '<i class="ti ti-diamond"></i><span class="ellipsis">Gemini CLI · Gemini 3 Pro</span><i class="ti ti-chevron-down chev"></i>';
    msg("#f-modelo", "warn", "ti-alert-triangle", "O Gemini CLI não está conectado. <a>Entrar</a>");
    $("#ffoot .cap").textContent = "Dá para criar agora: a Tess nasce desligada até o Gemini conectar.";
    face("teal", "dish", "off");
    $("#pvmodel .cap").innerHTML = 'Gemini CLI · Gemini 3 Pro <span style="color:var(--color-warn-text)">· desconectado</span><br>reserva: Codex · GPT-5.5';
  }
  if (st === "sair") {
    document.body.insertAdjacentHTML("beforeend", `<div class="scrim"><div class="dialog" role="alertdialog" aria-labelledby="dt"><h2 id="dt">Descartar a Tess · QA?</h2><p>O bot ainda não foi criado. Rosto, instruções e escolhas que você preencheu se perdem.</p><div class="form-foot"><button class="btn btn-sec">Continuar editando</button><button class="btn btn-danger">Descartar</button></div></div></div>`);
  }
  if (st === "editar") {
    document.querySelector(".sb-section:nth-of-type(2) .nav").insertAdjacentHTML("afterbegin", '<a class="nav-item selected" aria-current="page"><span class="bot c-teal" data-kind="dish" data-state="free" data-name="Tess · QA"></span><span class="ellipsis">Tess · QA</span></a>');
    const tab = $(".stab.active"); tab.title = "Editar Tess · QA"; tab.querySelector(".t").textContent = "Editar Tess · QA";
    tab.querySelector(".st").innerHTML = '<span class="bot sm c-teal" data-kind="dish" data-state="free" data-name="Tess · QA"></span>';
    $("#ftitle").textContent = "Editar Tess · QA";
    $("#fsub").textContent = "Criada em 12/11 · as mudanças valem a partir da próxima tarefa dela.";
    $("#tpls").remove();
    $("#ffoot").insertAdjacentHTML("beforebegin", `<section class="fsec"><h3>Rotinas</h3>
      <div>
        <div class="sub"><i class="ti ti-repeat muted"></i><div class="meta"><span class="ellipsis">Testes de imposto do checkout</span><span class="cap">quando <span class="mono">src/checkout</span> muda · avisa na sessão "Corrigir cálculo…"</span></div><span class="cap" style="white-space:nowrap">ligada</span><button class="btn btn-ghost btn-icon btn-sm" aria-label="Mais ações da rotina"><i class="ti ti-dots"></i></button></div>
        <div class="sub"><i class="ti ti-repeat muted"></i><div class="meta"><span class="ellipsis">Testes do carrinho</span><span class="cap">quando <span class="mono">src/cart</span> muda · avisa na conversa, só em falha</span></div><span class="cap" style="white-space:nowrap">ligada</span><button class="btn btn-ghost btn-icon btn-sm" aria-label="Mais ações da rotina"><i class="ti ti-dots"></i></button></div>
        <div class="sub done"><i class="ti ti-clock muted"></i><div class="meta"><span class="ellipsis">Relatório de testes flaky</span><span class="cap">segundas, 9h · avisa na conversa</span></div><span class="cap" style="white-space:nowrap">pausada</span><button class="btn btn-ghost btn-icon btn-sm" aria-label="Mais ações da rotina"><i class="ti ti-dots"></i></button></div>
      </div>
      <span class="help" style="font-size:var(--text-caption);color:var(--color-text-muted)">Para criar uma rotina, peça à Tess na conversa dela ou chame "@Tess" numa sessão. Ela propõe o cartão e você aprova.</span>
      <div class="field"><span class="label">Em breve</span><span class="cap">Navegador próprio e conectores (Slack, Linear, e-mail) por bot.</span></div>
    </section>
    <section class="fsec"><h3>Apagar</h3><div class="field-row"><span class="cap" style="flex:1">Apaga a conversa, a memória e as rotinas. A pasta de trabalho fica no disco.</span><button class="btn btn-sec danger">Apagar bot…</button></div></section>`);
    $("#ffoot").innerHTML = '<span class="cap" style="margin-right:auto">Ctrl ↵ salva</span><button class="btn btn-ghost">Descartar mudanças</button><button class="btn btn-pri">Salvar</button>';
  }
  draw();
  if (fim) setTimeout(() => { $(".scroll").scrollTop = 1e6; }, 100);
})();
