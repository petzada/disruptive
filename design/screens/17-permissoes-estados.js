/* Estados da tela 17 · Configurações › Permissões, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "17 · Permissões · " + st;
  const rows = () => $$("#rt tr.row");
  const press = (sel, i) => $$(sel + " button").forEach((b, k) => b.setAttribute("aria-pressed", k === i ? "true" : "false"));
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);

  if (st === "desacompanhado") {
    press("#mode", 2);
    $("#r-mode").insertAdjacentHTML("afterend", '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-alert-triangle"></i><span>Agentes e bots rodam comandos e instalam pacotes sem perguntar. Continuam pedindo: ações que saem do computador, chaves do cofre e o que as regras mandam perguntar. Bom para rotinas da madrugada; ruim com código de terceiros.</span><button class="btn btn-ghost btn-sm">Voltar para "Perguntar antes"</button></div>');
  }
  if (st === "arriscado") {
    press("#mode", 1);
    $("#r-mode").insertAdjacentHTML("afterend", '<div class="notice" style="margin-top:var(--space-3)"><i class="ti ti-info-circle"></i><span>Pergunta só antes de: push, instalar pacote, rede fora dos domínios liberados, apagar fora da thread e ações externas. Testes, build e lint rodam direto.</span></div>');
  }
  if (st === "nova-regra") {
    $("#rt tr").insertAdjacentHTML("afterend", `<tr class="row editing"><td><div class="text is-focus"><span class="mono">pnpm lint</span><span style="display:inline-block;width:1.5px;height:14px;background:var(--color-primary)"></span></div></td><td><div class="text">loja-checkout <i class="ti ti-chevron-down muted" style="margin-left:auto"></i></div></td><td><div class="text">todos <i class="ti ti-chevron-down muted" style="margin-left:auto"></i></div></td><td><span class="scope"><button aria-pressed="true" aria-label="Permitir"><i class="ti ti-check"></i></button><button aria-label="Perguntar"><i class="ti ti-hand-stop"></i></button><button aria-label="Bloquear"><i class="ti ti-ban"></i></button></span></td><td class="acts-cell"><button class="btn btn-ghost btn-icon btn-sm" aria-label="Cancelar (Esc)"><i class="ti ti-x"></i></button></td></tr><tr><td colspan="5" style="height:auto;padding:6px var(--space-3) 10px;white-space:normal"><span class="cap">Enter salva. Um comando, uma ferramenta MCP (<span class="mono">linear.create_issue</span>) ou uma ação ("Mandar e-mail"). Permitir vale a partir de agora.</span></td></tr>`);
  }
  if (st === "conflito") {
    $("#rt tr").insertAdjacentHTML("afterend", `<tr class="row"><td><span class="ellipsis" style="display:block">Mandar e-mail</span><span class="cap">você · agora</span></td><td class="used">todos</td><td class="used">todos</td><td><span class="dec allow"><i class="ti ti-check"></i>Permitir</span></td><td class="acts-cell"></td></tr><tr><td colspan="5" style="height:auto;padding:6px var(--space-3) 10px;white-space:normal"><div class="notice warn"><i class="ti ti-alert-triangle"></i><span>A regra "Mandar e-mail · Inbox e e-mails · Perguntar" é mais específica e continua valendo para esse bot. Para os outros, e-mail sai sem perguntar.</span><button class="btn btn-ghost btn-sm">Ver a regra do bot</button></div></td></tr>`);
  }
  if (st === "removida") {
    rows()[0].remove(); $("#rsum").textContent = "6 · 2 do app";
    toast('<i class="ti ti-check"></i><span>Regra "bun test" removida. Volta a perguntar.</span><button class="btn btn-ghost btn-sm">Desfazer</button>');
  }
  if (st === "hover") rows()[3].classList.add("is-hover");
  if (st === "sem-docker") {
    press("#iso", 1);
    $("#r-iso").insertAdjacentHTML("afterend", '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-alert-triangle"></i><span>O Docker não está instalado. Até instalar, os comandos seguem na sandbox do agente.</span><button class="btn btn-sec btn-sm">Baixar o Docker Desktop</button><button class="btn btn-ghost btn-sm">Procurar de novo</button></div>');
    $("#r-iso").scrollIntoView({ block: "center" });
  }
  if (st === "vazio") {
    [...rows()].forEach(r => { if (!r.classList.contains("fixed")) r.remove(); });
    $("#rsum").textContent = "2 do app";
    $("#rt").insertAdjacentHTML("afterend", '<p class="cap" style="margin-top:var(--space-3)">Suas regras aparecem aqui quando você escolhe "Sempre permitir" numa aprovação, ou em Nova regra.</p>');
  }
})();
