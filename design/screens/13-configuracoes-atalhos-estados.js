/* Estados da tela 13 · Configurações › Atalhos, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "13 · Atalhos · " + st;
  const row = name => [...$$("#kt tr.row")].find(r => r.cells[0].textContent === name);
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);

  if (st === "gravando") {
    const r = row("Trocar modelo"); r.classList.add("recording");
    r.cells[1].innerHTML = '<span style="display:inline-flex;align-items:center;gap:8px"><span class="cap" style="color:inherit">Aperte a nova combinação</span><kbd>Ctrl</kbd> <kbd>Alt</kbd> <span class="caret" style="display:inline-block;width:1.5px;height:14px;background:var(--color-primary)"></span></span>';
    r.insertAdjacentHTML("afterend", '<tr class="hint"><td colspan="2" style="height:auto;padding:6px var(--space-3) 10px;border-bottom:1px solid var(--color-divider)"><span class="cap">Esc cancela · Backspace tira o atalho</span></td></tr>');
  }
  if (st === "conflito") {
    const r = row("Trocar modelo"); r.classList.add("recording");
    r.cells[1].innerHTML = '<kbd>Ctrl</kbd> <kbd>K</kbd>';
    r.insertAdjacentHTML("afterend", '<tr class="hint"><td colspan="2" style="height:auto;padding:6px var(--space-3) 10px;border-bottom:1px solid var(--color-divider)"><div class="notice warn"><i class="ti ti-alert-triangle"></i><span><kbd>Ctrl</kbd> <kbd>K</kbd> já abre "Buscar e ações". Usar aqui deixa a busca sem atalho.</span><button class="btn btn-sec btn-sm">Usar mesmo assim</button><button class="btn btn-ghost btn-sm">Escolher outro</button></div></td></tr>');
  }
  if (st === "reservado") {
    const r = row("Trocar modelo"); r.classList.add("recording");
    r.cells[1].innerHTML = '<kbd>Ctrl</kbd> <kbd>W</kbd>';
    r.insertAdjacentHTML("afterend", '<tr class="hint"><td colspan="2" style="height:auto;padding:6px var(--space-3) 10px;border-bottom:1px solid var(--color-divider)"><span class="cap" style="color:var(--color-danger-text)">No cliente web, o navegador não deixa usar Ctrl W (fecha a aba dele). Escolha outra combinação.</span></td></tr>');
  }
  if (st === "mudados") {
    row("Trocar modelo").classList.add("changed"); row("Trocar modelo").cells[1].innerHTML = '<kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>M</kbd>';
    row("Abrir PR").classList.add("changed"); row("Abrir PR").cells[1].innerHTML = '<kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>R</kbd>';
    $("#reset").textContent = "Voltar aos padrões (2 mudados)";
    toast('<i class="ti ti-check"></i><span>Trocar modelo agora é Ctrl Alt M</span><button class="btn btn-ghost btn-sm">Desfazer</button>');
  }
  if (["gravando", "conflito", "reservado", "mudados"].includes(st)) row("Trocar modelo").scrollIntoView({ block: "center" });
  if (st === "busca") {
    $("#bar .search").innerHTML = '<i class="ti ti-search muted"></i><span>aprovar</span>'; $("#bar .search").classList.add("is-focus");
    $$("#kt tr").forEach(r => { if (!(r.classList.contains("row") && /Aprovar|Abrir Aprovações/.test(r.cells[0].textContent)) && !(r.classList.contains("grp") && /Geral|Aprovações/.test(r.textContent))) r.style.display = "none"; });
  }
})();
