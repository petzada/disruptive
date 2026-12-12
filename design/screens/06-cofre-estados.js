/* Estados da tela 06 · Cofre de chaves, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "06 · Cofre de chaves · " + st;
  const tw = $("#tablewrap");
  const sel = i => $$("#kt tr.row")[i].classList.add("selected");
  const detail = html => { $("#vault").classList.add("with-detail"); $("#vault").insertAdjacentHTML("beforeend", `<aside class="kdetail" aria-label="Detalhes da chave">${html}</aside>`); };
  const head = (name, proj, saved) => `<div style="display:flex;align-items:flex-start;gap:var(--space-2)"><i class="ti ti-lock" style="color:var(--color-accent-text);margin-top:2px"></i><div style="flex:1;min-width:0"><h3>${name}</h3><div class="cap">${proj} · ${saved}</div></div><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div>`;
  const uses = `<div class="sec"><span class="cap">Usada por</span>
      <div class="use"><i class="ti ti-plug-connected muted"></i><span>MCP <span class="mono">stripe</span></span><span style="flex:1"></span><span class="cap">há 2 min</span></div>
      <div class="use"><span class="bot sm c-teal" data-kind="dish" data-state="free" data-name="Tess · QA"></span><span>Rotina "Testes de imposto"</span><span style="flex:1"></span><span class="cap">hoje</span></div>
      <div class="use"><span class="avatar sm agent"><i class="ti ti-sparkles"></i></span><span class="ellipsis">Migrar webhooks do Stripe…</span><span style="flex:1"></span><span class="cap">ontem</span></div></div>`;
  const ref = `<div class="sec"><span class="cap">Referência que o modelo recebe</span><div class="mono" style="font-size:12px;overflow-wrap:anywhere">{{vault:loja-checkout/STRIPE_SECRET_KEY}}</div></div>`;
  const value = `<div class="sec"><span class="cap">Valor</span><span class="secret">sk_test_••••••••••••4f2a</span><div class="cap" style="margin-top:4px">O app nunca mostra a chave inteira. Para conferir, troque por uma nova.</div></div>`;

  if (st === "detalhe") {
    sel(0);
    detail(head("STRIPE_SECRET_KEY", "loja-checkout", "salva em 12/11") + value + uses + ref + `<div class="acts"><button class="btn btn-sec">Trocar valor</button><button class="btn btn-sec">Mudar projeto</button><button class="btn btn-sec danger">Apagar…</button></div>`);
  }
  if (st === "trocar") {
    sel(0);
    detail(head("STRIPE_SECRET_KEY", "loja-checkout", "salva em 12/11") + `<div class="sec"><span class="cap">Novo valor</span><div class="field-row"><div class="text is-focus"><span class="secret">sk_test_••••••••••••9d03</span></div></div><div class="cap" style="margin-top:4px">Testo com a Stripe antes de trocar. Quem usa a chave pega o valor novo na próxima conexão.</div><div class="acts"><button class="btn btn-pri">Testar e trocar</button><button class="btn btn-ghost">Cancelar</button></div></div>` + uses);
  }
  if (st === "falhou") {
    sel(5);
    detail(head("SENDGRID_API_KEY", "todos os projetos", "salva em 02/09") + `<div class="notice danger" style="margin-top:var(--space-4)"><i class="ti ti-alert-circle"></i><span>O SendGrid recusou a chave às 09h12 (401 · revoked). O Inbox parou de enviar e-mails até você trocar.</span></div>` + `<div class="sec"><span class="cap">Usada por</span><div class="use"><span class="bot sm c-amber" data-kind="ears" data-state="err" data-name="Inbox e e-mails"></span><span>Inbox e e-mails</span><span style="flex:1"></span><span class="cap" style="color:var(--color-danger-text)">parado</span></div></div><div class="acts"><button class="btn btn-pri">Trocar valor</button><button class="btn btn-ghost">Ver log</button></div>`);
  }
  if (st === "apagar") {
    sel(0);
    document.body.insertAdjacentHTML("beforeend", `<div class="scrim"><div class="dialog" role="alertdialog" aria-labelledby="d1"><h2 id="d1">Apagar STRIPE_SECRET_KEY?</h2><p>Sai do cofre e do Windows. Quem usa a chave para de funcionar até receber outra:</p><div class="kdetail" style="padding:var(--space-2) var(--space-3);margin-bottom:var(--space-4)"><div class="use"><i class="ti ti-plug-connected muted"></i><span>MCP <span class="mono">stripe</span></span></div><div class="use"><span class="bot sm c-teal" data-kind="dish" data-state="free" data-name="Tess · QA"></span><span>Rotina "Testes de imposto"</span></div><div class="use"><span class="avatar sm agent"><i class="ti ti-sparkles"></i></span><span class="ellipsis">Migrar webhooks do Stripe…</span></div></div><div class="form-foot"><button class="btn btn-sec is-focus">Cancelar</button><button class="btn btn-danger">Apagar chave</button></div></div></div>`);
  }
  if (st === "vazio") {
    tw.innerHTML = `<div class="empty" style="margin-top:10vh"><div class="empty-ico"><i class="ti ti-lock"></i></div><div class="empty-title">Nenhuma chave ainda</div><div class="empty-text">Quando um bot ou uma sessão precisar de uma chave, ela pede num cartão na conversa e a chave vem para cá. Você também pode adicionar antes.</div><div class="actions"><button class="btn btn-sec"><i class="ti ti-plus"></i>Adicionar chave</button></div></div>`;
    $("#bar").remove();
  }
  if (st === "trancado") {
    tw.innerHTML = `<div class="empty warn" style="margin-top:10vh"><div class="empty-ico"><i class="ti ti-lock"></i></div><div class="empty-title">O cofre está trancado</div><div class="empty-text">O Windows trancou o Gerenciador de Credenciais quando a tela bloqueou. Bots e sessões que precisam de chave esperam até você desbloquear.</div><div class="actions"><button class="btn btn-pri">Desbloquear o cofre</button></div></div>`;
    $("#bar").remove();
  }
  if (st === "busca-vazia") {
    $("#bar .search").innerHTML = `<i class="ti ti-search muted"></i><span>twilio</span>`; $("#bar .search").classList.add("is-focus");
    tw.innerHTML = `<div class="empty sm" style="margin:var(--space-8) auto"><div class="empty-ico"><i class="ti ti-search"></i></div><div class="empty-title">Nenhuma chave com "twilio"</div><div class="empty-text">Procurei nos nomes e nos projetos.</div><div class="actions"><button class="btn btn-ghost btn-sm">Limpar busca</button></div></div>`;
  }
})();
