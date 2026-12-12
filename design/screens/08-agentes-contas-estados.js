/* Estados da tela 08 · Agentes e contas, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "08 · Agentes e contas · " + st;
  const usage = (lbl, pct, right, cls) => `<div class="usage"><div class="row"><span>${lbl}</span><span class="${cls || "cap"}">${right}</span></div><div class="meter${cls ? " " + cls : ""}"><i style="width:${pct}%"></i></div></div>`;
  const codexOk = () => {
    $("#a-codex .acard-head .cap").textContent = "Conta ChatGPT Plus · v0.48";
    $("#codex-st").className = "st ok"; $("#codex-st").innerHTML = '<i class="ti ti-circle-check"></i>conectado';
    $("#codex-acts").innerHTML = '<button class="btn btn-sec btn-sm">Trocar conta</button>';
    $("#codex-note").remove();
  };

  if (st === "entrando") {
    $("#codex-st").innerHTML = '<span class="spin"></span>entrando'; $("#codex-st").className = "st";
    $("#codex-acts").innerHTML = '<button class="btn btn-ghost btn-sm">Cancelar</button>';
    $("#codex-note").outerHTML = `<div class="login"><span class="code">K7QM-4X2P</span><span style="flex:1" class="muted">Abri o navegador em auth.openai.com. Se ele pedir um código, use este. A janela pode ficar aberta enquanto você entra.</span><button class="btn btn-ghost btn-sm"><i class="ti ti-copy"></i>Copiar</button></div>`;
  }
  if (st === "falha-login") {
    $("#codex-st").className = "st err"; $("#codex-st").innerHTML = '<i class="ti ti-alert-circle"></i>não entrou';
    $("#codex-acts").innerHTML = '<button class="btn btn-ghost btn-sm">Usar chave de API</button> <button class="btn btn-pri btn-sm">Tentar de novo</button>';
    $("#codex-note").outerHTML = `<div class="notice danger"><i class="ti ti-alert-circle"></i><span>O login não terminou: o navegador fechou antes de autorizar. Nada mudou na sua conta.</span><button class="btn btn-ghost btn-sm">Ver log</button></div>`;
  }
  if (st === "limite") {
    codexOk();
    $("#claude-usage").innerHTML = `<span class="lbl">Uso da conta</span>${usage("Janela de 5 h", 100, "no limite · volta às 16h", "danger")}${usage("Semana", 71, "71% · renova segunda")}`;
    $("#claude-st").className = "st warn"; $("#claude-st").innerHTML = '<i class="ti ti-clock-pause"></i>no limite até 16h';
    $("#a-claude").insertAdjacentHTML("beforeend", `<div class="notice warn"><i class="ti ti-arrows-exchange"></i><span>Às 14h40 a conta bateu o limite da janela. Duas sessões passaram para a reserva (Codex · GPT-5.5) e a Tess espera, porque o papel dela não tem reserva.</span><button class="btn btn-sec btn-sm">Ver quem trocou</button></div>`);
  }
  if (st === "desatualizado") {
    $("#claude-sub").textContent = "Conta Claude Max · v2.4.1 · a v2.5.0 saiu ontem";
    $("#a-claude .acard-head .btn-sec").outerHTML = '<button class="btn btn-sec btn-sm">Atualizar</button>';
    $("#a-claude").insertAdjacentHTML("beforeend", `<div class="notice"><i class="ti ti-info-circle"></i><span>Atualizar fecha o Claude Code por alguns segundos. As 3 sessões abertas esperam e seguem de onde pararam.</span></div>`);
  }
  if (st === "atualizando") {
    $("#claude-sub").textContent = "Conta Claude Max · atualizando de v2.4.1 para v2.5.0";
    $("#claude-st").className = "st"; $("#claude-st").innerHTML = '<span class="spin"></span>atualizando';
    $("#a-claude .acard-head .btn-sec").disabled = true;
  }
  if (st === "uso-indisponivel") {
    $("#claude-usage").innerHTML = `<span class="lbl">Uso da conta</span><div class="usage"><div class="row"><span>Janela de 5 h</span><span class="cap">—</span></div><div class="meter loading"><i></i></div></div><div class="cap" style="margin-top:var(--space-2)">Não consegui ler o uso agora (o Claude Code não respondeu). Tento de novo em 1 min.</div><button class="btn btn-ghost btn-sm" style="margin-top:var(--space-2);margin-left:-8px">Tentar agora</button>`;
  }
  if (st === "sair") {
    document.body.insertAdjacentHTML("beforeend", `<div class="scrim"><div class="dialog" role="alertdialog" aria-labelledby="d1"><h2 id="d1">Sair da conta no Claude Code?</h2><p>Quem usa o Claude Code para até você entrar de novo ou trocar de agente:</p><div class="kdetail" style="padding:var(--space-2) var(--space-3);margin-bottom:var(--space-4)"><div class="use"><span class="stack-bots"><span class="bot sm c-teal" data-kind="dish" data-state="free" data-name="Tess · QA"></span><span class="bot sm c-sky" data-kind="prop" data-state="free" data-name="Deploy"></span><span class="bot sm c-violet" data-kind="twin" data-state="free" data-name="Pesquisa"></span><span class="bot sm c-amber" data-kind="ears" data-state="free" data-name="Inbox"></span></span><span>4 bots</span></div><div class="use"><span class="avatar sm agent"><i class="ti ti-sparkles"></i></span><span>3 sessões abertas, que ficam guardadas</span></div><div class="use"><i class="ti ti-sitemap muted"></i><span>Orquestrador do perfil Padrão</span></div></div><div class="form-foot"><button class="btn btn-sec is-focus">Cancelar</button><button class="btn btn-danger">Sair da conta</button></div></div></div>`);
  }
  if (st === "vazio") {
    $("#cards").innerHTML = `<div class="empty" style="margin-top:8vh"><div class="empty-ico"><i class="ti ti-plug-connected-x"></i></div><div class="empty-title">Nenhum agente encontrado</div><div class="empty-text">Procurei Claude Code, Codex e Gemini CLI no PATH e nas pastas de instalação comuns. Instale um deles e procure de novo; um já basta para começar.</div><div class="actions"><button class="btn btn-pri">Procurar de novo</button><button class="btn btn-ghost">Como instalar</button></div></div>`;
    $("#limit-row").remove();
    $$(".sidebar .count").forEach(c => c.remove());
  }
  if (st === "tudo-ok") {
    codexOk();
    $$(".sidebar .count").forEach(c => c.remove());
  }
})();
