/* Estados da tela 12 · Configurações › Geral e Aparência, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q);
  if (!st) return;
  document.title = "12 · Configurações · " + st;
  const toApar = () => { $("#geral").hidden = true; $("#apar").hidden = false; $("#nav-geral").classList.remove("selected"); $("#nav-geral").removeAttribute("aria-current"); $("#nav-apar").classList.add("selected"); $("#nav-apar").setAttribute("aria-current", "page"); };
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);

  if (st === "aparencia") toApar();
  if (st === "aparencia-escuro") { toApar(); document.querySelectorAll(".tp").forEach((b, i) => b.setAttribute("aria-pressed", i === 2 ? "true" : "false")); document.documentElement.dataset.theme = "dark"; }
  if (st === "idioma") {
    $("#r-lang .text span").textContent = "English";
    $("#r-lang").insertAdjacentHTML("afterend", `<div class="notice" style="margin:var(--space-2) 0 var(--space-2)"><i class="ti ti-refresh"></i><span>O idioma muda quando o app reiniciar. As sessões abertas continuam de onde pararam.</span><button class="btn btn-sec btn-sm">Reiniciar agora</button><button class="btn btn-ghost btn-sm">Depois</button></div>`);
  }
  if (st === "sem-bandeja") {
    const r = $("#r-tray"); r.querySelectorAll(".scope button").forEach((b, i) => b.setAttribute("aria-pressed", i === 1 ? "true" : "false"));
    r.insertAdjacentHTML("afterend", `<div class="notice warn" style="margin:var(--space-2) 0"><i class="ti ti-alert-triangle"></i><span>Com a janela fechada, 3 tarefas agendadas e 2 rotinas de bot param até você abrir o app de novo.</span><button class="btn btn-ghost btn-sm">Ver quais</button></div>`);
  }
  if (st === "sem-bandeja" || st === "atualizacao") $("#r-tray").scrollIntoView({ block: "center" });
  if (st === "salvo") toast(`<i class="ti ti-check"></i><span>Avisos de sessão terminada: só fora do app</span><button class="btn btn-ghost btn-sm">Desfazer</button>`);
  if (st === "atualizacao") {
    $("#r-ver .cap").textContent = "Disruptive 0.4.2 · a 0.5.0 está pronta para instalar.";
    $("#r-ver .btn").outerHTML = `<button class="btn btn-sec btn-sm">Reiniciar e atualizar</button>`;
  }
})();
