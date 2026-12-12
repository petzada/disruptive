/* Estados da tela 14 · Configurações › Bots, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "14 · Bots · " + st;
  const rows = () => $$("#bt tr.row");
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);

  if (st === "hover") rows()[2].classList.add("is-hover");
  if (st === "desligado") {
    const r = rows()[3]; r.classList.add("off");
    r.querySelector(".bot").dataset.state = "off";
    r.cells[2].innerHTML = '<span class="bst off">desligado</span>';
    r.querySelector(".racts .btn").textContent = "Ligar";
    toast('<i class="ti ti-power"></i><span>Inbox e e-mails desligado. A rotina dele pausou.</span><button class="btn btn-ghost btn-sm">Desfazer</button>');
  }
  if (st === "limite") {
    const r = rows()[1];
    r.cells[2].innerHTML = '<span class="bst wait"><i class="ti ti-coin"></i>no limite do mês</span>';
    r.cells[4].innerHTML = '<span style="color:var(--color-warn-text)">US$ 50,00</span>';
    $("#tablewrap").insertAdjacentHTML("afterbegin", `<div class="notice warn" style="margin-bottom:var(--space-3)"><i class="ti ti-coin"></i><span>A Maria Fernanda chegou ao limite de US$ 50 de dezembro e pausou. Ela pede para continuar em Aprovações.</span><button class="btn btn-sec btn-sm">Aumentar o limite dela</button><button class="btn btn-ghost btn-sm">Abrir Aprovações</button></div>`);
  }
  if (st === "apagar") {
    rows()[5].classList.add("is-hover");
    document.body.insertAdjacentHTML("beforeend", `<div class="scrim"><div class="dialog" role="alertdialog" aria-labelledby="d1"><h2 id="d1">Apagar o Docs?</h2><p>Some a conversa, a memória e a rotina "Notas da versão". Não dá para desfazer. Se for só parar, desligar basta.</p><div class="field" style="margin-bottom:var(--space-4)"><span class="cap" style="display:block;margin-bottom:6px">Digite <b>Docs</b> para confirmar</span><div class="text is-focus">Doc<span style="display:inline-block;width:1.5px;height:15px;background:var(--color-primary);vertical-align:-2px"></span></div></div><div class="form-foot"><button class="btn btn-sec">Cancelar</button><button class="btn btn-danger" disabled>Apagar o Docs</button></div></div></div>`);
  }
  if (st === "vazio") {
    $("#tablewrap").innerHTML = `<div class="empty" style="margin-top:10vh"><div class="empty-ico"><i class="ti ti-robot"></i></div><div class="empty-title">Nenhum bot ainda</div><div class="empty-text">Um bot é um agente que fica ligado, lembra do que fez e pode ter rotinas: rodar testes quando o código muda, responder e-mails, revisar PRs.</div><div class="actions"><button class="btn btn-pri">Criar o primeiro bot</button></div></div>`;
    $("#sum").textContent = ""; $("#bar").querySelector(".btn-sec").style.display = "none";
  }
})();
