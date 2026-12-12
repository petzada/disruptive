/* Estados da tela 18 · Configurações › Uso e custo, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "18 · Uso e custo · " + st;

  if (st === "hover") {
    const b = $$("#bars .ub")[24]; b.classList.add("is-hover");
    const c = $("#chart"), r = b.getBoundingClientRect(), cr = c.getBoundingClientRect();
    c.insertAdjacentHTML("beforeend", `<div class="utip" style="left:${r.left - cr.left + r.width / 2 - 84}px;top:${r.top - cr.top + b.firstElementChild.offsetTop - 104}px"><b>28/11 · US$ 8,10</b><div class="r"><span>Maria Fernanda</span><span>US$ 4,60</span></div><div class="r"><span>Tess · QA</span><span>US$ 1,90</span></div><div class="r"><span>Sessões</span><span>US$ 1,10</span></div><div class="r"><span>outros 2</span><span>US$ 0,50</span></div></div>`);
  }
  if (st === "tabela") {
    $("#tablebtn").innerHTML = '<i class="ti ti-chart-bar"></i>Ver como gráfico';
    const v = [...$$("#bars .ub")].map(b => b.getAttribute("aria-label").split(": "));
    $("#chart").outerHTML = `<div class="uchart" style="max-height:260px;overflow:auto;padding-top:var(--space-2)"><table class="ktable"><colgroup><col><col style="width:140px"></colgroup><tr><th>Dia</th><th class="num">Custo</th></tr>${v.reverse().map(([d, c]) => `<tr><td>${d}</td><td class="num">${c}</td></tr>`).join("")}</table></div>`;
  }
  if (st === "limite") {
    $$("#st tr.row")[1].classList.add("is-hover");
    $("#tiles").insertAdjacentHTML("afterend", '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-coin"></i><span>A Maria Fernanda Revisora de Pull Requests gastou US$ 42,10 dos US$ 50 de dezembro (84%). No limite, ela pausa e pede para continuar em Aprovações.</span><button class="btn btn-ghost btn-sm">Mudar o limite</button></div>');
  }
  if (st === "carregando") {
    $$("#tiles .utile b").forEach(b => b.innerHTML = '<span class="skel-box" style="display:block;width:96px;height:28px"></span>');
    $$("#bars .ub i").forEach(i => { i.style.background = "var(--color-fill-2)"; i.style.opacity = "1"; i.style.height = "30%"; });
    $("#chart .uc-head .cap").innerHTML = '<span class="spin" style="vertical-align:-2px"></span> buscando nos provedores';
    $$("#st tr.row").forEach(r => { r.cells[1].innerHTML = '<span class="skel-box" style="display:inline-block;width:64px;height:12px"></span>'; r.cells[2].innerHTML = '<span class="skel-box" style="display:inline-block;width:48px;height:12px"></span>'; r.cells[3].innerHTML = '<span class="skel-box" style="display:inline-block;width:130px;height:12px"></span>'; });
  }
  if (st === "vazio") {
    $("#tiles").children[0].querySelector("b").textContent = "US$ 0,00";
    $("#tiles").children[0].querySelector(".cap").textContent = "sem chave de API";
    $("#chart").outerHTML = '<div class="uchart"><div class="empty sm" style="max-width:420px"><div class="empty-ico"><i class="ti ti-chart-bar"></i></div><div class="empty-title">Sem custo por API</div><div class="empty-text">Você usa só planos por assinatura, que aparecem acima. Quando um bot ou sessão usar uma chave de API, o custo de cada dia aparece aqui.</div></div></div>';
    $("#swrap").innerHTML = '<p class="cap">Nada ainda nos últimos 30 dias.</p>';
  }
  if (st === "provedor-falhou") {
    $("#t-gem").querySelector("b").textContent = "—";
    $$("#tiles .utile")[2].querySelector("b").textContent = "—";
    $$("#tiles .utile")[2].querySelector(".cap").innerHTML = '<span style="color:var(--color-danger-text)">não respondeu · <a class="link">tentar de novo</a></span>';
  }
})();
