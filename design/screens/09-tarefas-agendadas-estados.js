/* Estados da tela 09 · Tarefas agendadas, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "09 · Tarefas agendadas · " + st;
  const rows = () => $$("#kt tr.row");
  const sel = i => rows()[i].classList.add("selected");
  const tab = id => { $$(".tabs .tab").forEach(t => { t.classList.remove("selected"); t.setAttribute("aria-selected", "false"); }); $(id).classList.add("selected"); $(id).setAttribute("aria-selected", "true"); };
  const detail = html => { $$("#kt tr").forEach(r => { r.children[4].remove(); r.children[3].remove(); }); $$("#kt col")[4].remove(); $$("#kt col")[3].remove(); $$("#kt col")[2].style.width = "36%"; $("#vault").classList.add("with-detail"); $("#vault").insertAdjacentHTML("beforeend", `<aside class="kdetail" aria-label="Detalhes da tarefa">${html}</aside>`); };
  const bot = (c, k, s, n) => `<span class="bot sm c-${c}" data-kind="${k}" data-state="${s}" data-name="${n}"></span>`;
  const head = (title, whoHtml) => `<div style="display:flex;align-items:flex-start;gap:var(--space-2)"><div style="flex:1;min-width:0"><h3 style="font-family:var(--font-sans);font-size:var(--text-body)">${title}</h3><div class="cap" style="display:flex;align-items:center;gap:6px;margin-top:4px">${whoHtml}</div></div><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div>`;
  const run = (ok, when, dur, extra) => `<div class="run"><i class="ti ${ok ? "ti-circle-check ok" : "ti-alert-circle err"}"></i><span class="when">${when}</span><span class="cap">${dur}</span>${extra || ""}</div>`;

  const resumo = (extraTop, acts) => head("Resumo do dia para o #lancamento-v2", `${bot("violet", "twin", "free", "Pesquisa")}Pesquisa · posta no canal`) + (extraTop || "") +
    `<div class="sec"><span class="cap">Quando</span><div>Todo dia às 16h</div><div class="next-list" style="margin-top:var(--space-2)"><span class="chip">hoje 16h</span><span class="chip">qui 16h</span><span class="chip">sex 16h</span></div></div>` +
    `<div class="sec"><span class="cap">O que ela recebe</span><div class="muted">Resuma o que aconteceu hoje no #lancamento-v2 em 5 linhas: o que fechou, o que travou e quem está esperando quem.</div></div>` +
    `<div class="sec"><span class="cap">Últimas vezes</span><div class="runs">${run(1, "ontem 16h02", "1 min · US$ 0,04")}${run(1, "seg 16h01", "48 s · US$ 0,03")}${run(0, "sex 16h00", "não postou", `<a class="link cap">ver</a>`)}${run(1, "qui 16h03", "2 min · US$ 0,05")}</div></div>` +
    (acts || `<div class="acts"><button class="btn btn-pri">Rodar agora</button><button class="btn btn-sec">Editar</button><button class="btn btn-sec">Pausar</button><button class="btn btn-sec danger">Apagar…</button></div>`);

  if (st === "detalhe") { sel(0); detail(resumo()); }
  if (st === "rodando") {
    rows()[0].children[0].innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px"><span class="spin"></span>agora</span>';
    rows()[0].children[4].innerHTML = '<span class="cap">rodando · 1 min</span>';
    sel(0);
    detail(resumo(`<div class="notice" style="margin-top:var(--space-4)"><span class="spin"></span><span>Rodando desde 16h00. A Pesquisa está lendo 42 mensagens do canal.</span><button class="btn btn-ghost btn-sm">Abrir</button></div>`,
      `<div class="acts"><button class="btn btn-sec">Parar esta vez</button><button class="btn btn-sec">Editar</button></div>`));
  }
  if (st === "falhou") {
    sel(3);
    detail(head("Atualizar dependências e abrir PR", `<span class="avatar sm agent"><i class="ti ti-sparkles"></i></span>Sessão nova · Claude Code · loja-checkout`) +
      `<div class="notice danger" style="margin-top:var(--space-4)"><i class="ti ti-alert-circle"></i><span>Ter 03h12: <span class="mono">bun install</span> falhou (conflito de peer em <span class="mono">react@19</span>). Nenhum PR foi aberto.</span></div>` +
      `<div class="sec"><span class="cap">Quando</span><div>Toda terça às 3h · próxima amanhã</div></div>` +
      `<div class="sec"><span class="cap">Últimas vezes</span><div class="runs">${run(0, "ter 03h12", "6 min · US$ 0,31")}${run(1, "ter 25/11 03h09", "PR #412 · US$ 0,22")}${run(1, "ter 18/11 03h07", "nada a atualizar")}</div></div>` +
      `<div class="acts"><button class="btn btn-pri">Abrir a sessão da falha</button><button class="btn btn-sec">Rodar agora</button><button class="btn btn-sec">Pausar</button></div>`);
  }
  if (st === "falharam") {
    tab("#t2");
    rows().forEach((r, i) => { if (i !== 3) r.remove(); });
    $("#foot").textContent = "Uma falha não para a tarefa: ela tenta de novo no próximo horário. Três falhas seguidas pausam e avisam em Aprovações.";
  }
  if (st === "pausadas") {
    tab("#t3");
    rows().forEach((r, i) => { if (i !== 7) r.remove(); });
    $("#foot").innerHTML = "Pausada porque o Docs está desligado. Ligar o bot volta a tarefa para a agenda.";
  }
  if (st === "nova") {
    $("#newbtn").classList.add("is-pressed");
    detail(`<div style="display:flex;align-items:center;gap:var(--space-2)"><h3 style="flex:1;font-family:var(--font-sans);font-size:var(--text-body)">Nova tarefa</h3><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div>
      <div class="sec"><span class="cap">Quem faz</span><div class="field-row"><div class="text" style="display:flex;align-items:center;gap:6px">${bot("violet", "twin", "free", "Pesquisa")}<span style="flex:1">Pesquisa</span><i class="ti ti-chevron-down muted"></i></div></div><div class="cap" style="margin-top:4px">Ou uma sessão nova de um agente, num projeto.</div></div>
      <div class="sec"><span class="cap">O que fazer</span><div class="text area is-focus" style="min-height:64px">Compare os preços dos 5 concorrentes da planilha e poste no #pesquisa-concorrentes-ade o que mudou</div></div>
      <div class="sec"><span class="cap">Quando</span><span class="scope" style="margin-bottom:var(--space-2)"><button aria-pressed="true">Num horário</button><button>Quando algo acontecer</button></span><div class="text">toda quinta às 8h</div><div class="cap" style="margin-top:6px">Entendi: toda quinta às 08h00. Próximas: 04/12, 11/12, 18/12.</div></div>
      <div class="acts"><button class="btn btn-pri">Agendar</button><button class="btn btn-ghost">Cancelar</button></div>`);
  }
  if (st === "nova-erro") {
    $("#newbtn").classList.add("is-pressed");
    detail(`<div style="display:flex;align-items:center;gap:var(--space-2)"><h3 style="flex:1;font-family:var(--font-sans);font-size:var(--text-body)">Nova tarefa</h3><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div>
      <div class="sec"><span class="cap">Quando</span><span class="scope" style="margin-bottom:var(--space-2)"><button aria-pressed="true">Num horário</button><button>Quando algo acontecer</button></span><div class="text err">de vez em quando de manhã</div><div class="cap" style="margin-top:6px;color:var(--color-danger-text)">Não entendi o horário. Tente "todo dia às 9h", "dias úteis às 8h30" ou "toda segunda às 9h".</div></div>
      <div class="acts"><button class="btn btn-pri" disabled>Agendar</button><button class="btn btn-ghost">Cancelar</button></div>`);
  }
  if (st === "perdida") {
    $("#tablewrap").insertAdjacentHTML("afterbegin", `<div class="notice warn" style="margin-bottom:var(--space-4)"><i class="ti ti-power"></i><span>O computador estava desligado às 03h. "Atualizar dependências e abrir PR" vai rodar uma vez agora que ele ligou.</span><button class="btn btn-sec btn-sm">Rodar agora</button><button class="btn btn-ghost btn-sm">Pular esta</button></div>`);
    rows()[3].children[4].innerHTML = '<span class="st-warn">perdida · ter 03h</span>';
  }
  if (st === "vazio") {
    $("#tablewrap").innerHTML = `<div class="empty" style="margin-top:12vh"><div class="empty-ico"><i class="ti ti-calendar-time"></i></div><div class="empty-title">Nenhuma tarefa agendada</div><div class="empty-text">Peça numa conversa, do seu jeito: "todo dia às 16h, resume o canal". O bot ou a sessão cria a tarefa e ela aparece aqui. Também dá para criar por aqui.</div><div class="actions"><button class="btn btn-sec"><i class="ti ti-plus"></i>Nova tarefa</button></div></div>`;
    $("#hsub").textContent = "nada agendado"; $$(".tabs .tab .n").forEach(n => n.remove());
    $("#newbtn").remove();
    const c = $(".sidebar .nav-item.selected .count"); if (c) c.remove();
  }
})();
