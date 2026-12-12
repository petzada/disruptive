/* Estados da tela 11 · Revisar mudanças e abrir PR, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "11 · Revisar mudanças · " + st;
  const top = $("#top");
  const sheet = (body, foot) => document.body.insertAdjacentHTML("beforeend", `<div class="scrim"></div><aside class="sheet" role="dialog" aria-labelledby="sh1"><div class="sheet-head"><i class="ti ti-git-pull-request muted"></i><h2 id="sh1">Abrir pull request</h2><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div><div class="sheet-body">${body}</div><div class="sheet-foot">${foot}</div></aside>`);
  const prBody = `
    <div class="sec"><span class="cap">Título</span><div class="text">fix(checkout): imposto depois do cupom e sem frete grátis na base</div></div>
    <div class="sec"><span class="cap">Descrição <span style="font-weight:400">· escrita pelo Claude Code, em português, como você pediu</span></span><div class="text area" style="min-height:150px">O imposto era calculado antes do cupom e incluía o frete grátis, então pedidos com cupom de 100% cobravam R$ 3,12 a mais.

- calcula o imposto sobre o subtotal com desconto
- frete grátis fica fora da base
- arredondamento comercial (meio para cima), como na nota fiscal
- 14 casos novos em tax.test.ts

Fecha #391.</div></div>
    <div class="sec" style="display:flex;gap:var(--space-4)"><div style="flex:1"><span class="cap" style="display:block;margin-bottom:6px;font-weight:500">De</span><div class="text mono">fix/checkout-tax</div></div><div style="flex:1"><span class="cap" style="display:block;margin-bottom:6px;font-weight:500">Para</span><div class="text mono" style="display:flex;align-items:center"><span style="flex:1">main</span><i class="ti ti-chevron-down muted"></i></div></div></div>
    <div class="sec"><span class="cap">Antes de abrir</span><div class="checks">
      <div class="ck"><i class="ti ti-circle-check ok"></i><span>Testes passaram</span><span class="cap" style="margin-left:auto">bun test · 312 · 14h18</span></div>
      <div class="ck"><i class="ti ti-circle-check ok"></i><span>Lint e tipos sem erro</span></div>
      <div class="ck"><i class="ti ti-alert-triangle warn"></i><span>4 de 6 arquivos sem "Visto"</span><span class="cap" style="margin-left:auto">não impede</span></div>
      <div class="ck"><i class="ti ti-circle-check ok"></i><span>Comentário respondido: arredondamento</span></div>
    </div></div>
    <div class="sec"><label style="display:flex;align-items:center;gap:var(--space-2)"><i class="ti ti-square" style="font-size:16px"></i>Abrir como rascunho</label></div>`;

  if (st === "pr") sheet(prBody, `<span class="cap" style="flex:1">Faz push de 3 commits e abre no GitHub com a sua conta.</span><button class="btn btn-ghost">Cancelar</button><button class="btn btn-pri">Abrir PR</button>`);
  if (st === "pr-abrindo") sheet(prBody, `<span class="cap" style="flex:1">Fazendo push de 3 commits…</span><button class="btn btn-ghost" disabled>Cancelar</button><button class="btn btn-pri is-loading"><span>Abrir PR</span></button>`);
  if (st === "pr-falhou") sheet(`<div class="notice danger" style="margin-bottom:var(--space-5)"><i class="ti ti-alert-circle"></i><span>O GitHub recusou o push: a branch está protegida contra push direto de quem não tem permissão de escrita. Nada foi aberto; seus commits continuam aqui.</span></div>` + prBody, `<button class="btn btn-ghost" style="margin-right:auto">Ver log</button><button class="btn btn-sec">Abrir num fork</button><button class="btn btn-pri">Tentar de novo</button>`);
  if (st === "pr-aberto") {
    $("#hact").innerHTML = `<span class="chip" style="background:var(--color-success-bg);color:var(--color-success-text)"><i class="ti ti-git-pull-request"></i>PR #418 aberto</span> <span class="cap" style="display:inline-flex;align-items:center;gap:6px"><span class="spin" style="width:11px;height:11px"></span>CI rodando · 2 de 5</span> <button class="btn btn-sec btn-sm">Abrir no GitHub</button>`;
    top.innerHTML = `<div class="notice" style="margin-bottom:var(--space-4)"><i class="ti ti-info-circle"></i><span>Comentários de revisão no PR #418 chegam aqui e na conversa. Se o CI falhar, o Claude Code vê o log e propõe a correção.</span></div>`;
  }
  if (st === "conflito") {
    top.innerHTML = `<div class="notice warn" style="margin-bottom:var(--space-4)"><i class="ti ti-git-merge"></i><span>A main andou 3 commits desde que a sessão começou, e <span class="mono">discount.ts</span> mudou nos dois lados. O PR abriria com conflito.</span><button class="btn btn-sec btn-sm">Pedir ao agente para resolver</button><button class="btn btn-ghost btn-sm">Ver os 3 commits</button></div>`;
    $$("#tree .file")[1].insertAdjacentHTML("afterbegin", "");
    $$("#tree .file")[1].querySelector(".delta").innerHTML = '<span class="badge conflict">conflito</span>';
  }
  if (st === "agente-mexendo") {
    top.innerHTML = `<div class="notice" style="margin-bottom:var(--space-4)"><span class="spin"></span><span>O Claude Code ainda está mexendo. O diff se atualiza sozinho e marca o que mudou desde que você abriu.</span></div>`;
    $$("#tree .file")[2].classList.add("changed");
    $("#prbtn").disabled = true; $("#prbtn").title = "Espere o agente terminar";
  }
  if (st === "sem-github") {
    $("#hact").innerHTML = `<button class="btn btn-sec btn-sm">Pedir mudanças ao agente</button> <button class="btn btn-pri btn-sm"><i class="ti ti-brand-github"></i>Entrar no GitHub</button>`;
    top.innerHTML = `<div class="notice warn" style="margin-bottom:var(--space-4)"><i class="ti ti-brand-github"></i><span>Para abrir PR, o app precisa da sua conta do GitHub. O token vai para o cofre como <span class="mono">GITHUB_TOKEN</span> e o agente só recebe a referência.</span></div>`;
  }
  if (st === "sem-mudancas") {
    $("#hsub").textContent = "Corrigir cálculo de imposto no checkout · nada mudou";
    $(".review").innerHTML = `<div class="empty" style="grid-column:1 / -1;margin-top:16vh"><div class="empty-ico"><i class="ti ti-git-compare"></i></div><div class="empty-title">Nenhuma mudança ainda</div><div class="empty-text">A sessão ainda não mexeu em arquivos de <span class="mono">fix/checkout-tax</span>. Quando mexer, o diff aparece aqui e na aba Diff do painel.</div><div class="actions"><button class="btn btn-sec">Voltar à conversa</button></div></div>`;
    $("#hact").innerHTML = "";
  }
  if (st === "comentando") {
    const c = $("#cm1").nextElementSibling;
    c.insertAdjacentHTML("afterend", `<div class="dcomment" style="border-color:var(--color-primary)"><div class="text area is-focus" style="min-height:56px;border:0;outline:0;padding:0;background:transparent">Aproveita e extrai a regra do frete grátis para uma função, ela aparece em 3 lugares</div><div class="acts"><span class="cap" style="flex:1">Vai para o Claude Code com as linhas 13–17 · <kbd>Ctrl ↵</kbd></span><button class="btn btn-ghost btn-sm">Cancelar</button><button class="btn btn-sec btn-sm">Mandar ao agente</button></div></div>`);
  }
})();
