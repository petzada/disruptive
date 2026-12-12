/* Estados da tela 20 · Configurações › Registro de auditoria, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "20 · Auditoria · " + st;
  const rows = () => $$("#at tr.row");
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);
  /* com o detalhe aberto, Onde e Resultado saem da tabela (o detalhe mostra os dois) */
  const narrow = () => { const c = $$("#at col"); c[1].style.width = "180px"; c[4].remove(); c[3].remove(); $$("#at tr").forEach(r => { [4, 3].forEach(i => { if (r.children[i]) r.children[i].remove(); }); }); $$("#at tr.grp td").forEach(t => t.colSpan = 3); };

  if (st === "detalhe") {
    rows()[3].classList.add("selected");
    $("#awrap").classList.add("with-detail"); narrow();
    $("#awrap").insertAdjacentHTML("beforeend", `<aside class="kdetail"><div style="display:flex;align-items:center;gap:8px"><span class="res err" style="flex:1"><i class="ti ti-ban"></i>bloqueado</span><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div>
      <div class="sec"><span class="cap">O que tentou</span>A Pesquisa tentou abrir uma página fora dos domínios liberados.<pre style="margin-top:8px">GET https://medium.com/@growth/precos-de-checkout-2026</pre></div>
      <div class="sec"><span class="cap">Por quê</span>Domínio fora da lista em Permissões › Web. O bot seguiu sem a página e avisou no canal #lancamento-v2.</div>
      <div class="sec"><span class="cap">Quando e onde</span>Hoje às 13h40 · rotina "Resumo de concorrentes" · Codex · GPT-5.5</div>
      <div class="acts"><button class="btn btn-sec btn-sm">Liberar medium.com</button><button class="btn btn-ghost btn-sm">Abrir a conversa</button></div></aside>`);
  }
  if (st === "filtro" || st === "sem-resultado") {
    const f = $$(".fchip")[1]; f.classList.add("on"); f.innerHTML = 'Resultado: bloqueado<i class="ti ti-x"></i>';
    if (st === "filtro") {
      [...$$("#at tr")].slice(1).forEach(r => { if (r.classList.contains("row") && !r.querySelector(".res.err")) r.style.display = "none"; });
      $("#more").textContent = "2 de 2 nos últimos 7 dias";
    } else {
      $(".text.search").innerHTML = '<i class="ti ti-search muted"></i><span>stripe</span>'; $(".text.search").classList.add("is-focus");
      $("#awrap").innerHTML = '<div class="empty" style="margin-top:var(--space-12)"><div class="empty-ico"><i class="ti ti-list-search"></i></div><div class="empty-title">Nada bloqueado com "stripe" nos últimos 7 dias</div><div class="empty-text">Tente um período maior ou tire o filtro de resultado.</div><div class="actions"><button class="btn btn-sec">Ver 90 dias</button><button class="btn btn-ghost">Tirar os filtros</button></div></div>';
    }
  }
  if (st === "menu-filtro") {
    const f = $$(".fchip")[0]; f.classList.add("is-focus");
    const r = f.getBoundingClientRect();
    document.body.insertAdjacentHTML("beforeend", `<div class="menu" style="position:fixed;left:${r.left}px;top:${r.bottom + 4}px;width:260px"><div class="nav-item"><i class="ti ti-user"></i>Você</div><div class="nav-item selected"><i class="ti ti-robot"></i>Bots<i class="ti ti-check chk"></i></div><div class="nav-item"><i class="ti ti-sparkles"></i>Sessões<span style="margin-left:auto" class="cap">12</span></div><div class="sep"></div><div class="nav-item"><i class="ti ti-search"></i>Escolher um bot ou sessão</div></div>`);
  }
  if (st === "exportar") toast('<i class="ti ti-check"></i><span>1.284 registros salvos em Downloads/disruptive-auditoria-2026-12-03.csv</span><button class="btn btn-ghost btn-sm">Mostrar na pasta</button>');
  if (st === "hover") rows()[4].classList.add("is-hover");
})();
