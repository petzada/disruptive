/* Estados da tela 19 · Configurações › Acesso remoto, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "19 · Acesso remoto · " + st;
  const press = (sel, i) => $$(sel + " button").forEach((b, k) => b.setAttribute("aria-pressed", k === i ? "true" : "false"));
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);
  const dialog = html => document.body.insertAdjacentHTML("beforeend", `<div class="scrim"><div class="dialog" role="dialog" aria-labelledby="d1">${html}</div></div>`);

  if (st === "parear") dialog(`<h2 id="d1">Parear um aparelho</h2><p class="muted" style="margin:0">No outro aparelho, abra o cliente web ou o Disruptive e digite este código.</p>
    <div class="pcode">K7F · 29Q</div><div class="cap" style="text-align:center">vale por 4:52 · serve para um aparelho só</div>
    <ol class="psteps"><li>O aparelho precisa estar na sua rede <b>Tailscale</b>.</li><li>Abra <b class="mono">marcio-desktop.tail4f2a.ts.net:4780</b>.</li><li>Digite o código. Você confirma aqui antes de liberar.</li></ol>
    <div class="form-foot"><span class="cap" style="margin-right:auto"><span class="spin" style="vertical-align:-2px"></span> esperando o aparelho</span><button class="btn btn-sec">Fechar</button></div>`);
  if (st === "confirmar") dialog(`<h2 id="d1">Liberar este aparelho?</h2><p class="muted" style="margin:0 0 var(--space-4)">Um aparelho digitou o código agora.</p>
    <div class="kv"><span class="muted">Aparelho</span><span>Chrome · macOS</span><span class="muted">Endereço</span><span class="mono">100.84.12.52</span><span class="muted">Na Tailscale como</span><span>macbook-ana</span></div>
    <div class="notice warn" style="margin-bottom:var(--space-4)"><i class="ti ti-alert-triangle"></i><span>Ele vai ver suas sessões e bots e poder aprovar pedidos. Se você não reconhece, recuse.</span></div>
    <div class="form-foot"><button class="btn btn-sec">Recusar</button><button class="btn btn-pri">Liberar</button></div>`);
  if (st === "tirar") {
    $$("#dt tr.row")[1].remove(); $(".vault-bar .cap").textContent = "2";
    toast('<i class="ti ti-check"></i><span>O iPad perdeu o acesso e saiu de todas as sessões.</span><button class="btn btn-ghost btn-sm">Desfazer</button>');
  }
  if (st === "sem-tailscale") {
    $("#cards").innerHTML = `<div class="acard"><div class="acard-head"><span class="logo"><i class="ti ti-network"></i></span><div class="meta"><b>Tailscale não encontrado</b><span class="cap">É de graça para uso pessoal e liga seus aparelhos sem abrir porta no roteador.</span></div><button class="btn btn-sec btn-sm">Instalar o Tailscale</button><button class="btn btn-ghost btn-sm">Procurar de novo</button></div></div>`;
    press("#web", 1); $("#addr").setAttribute("aria-disabled", "true"); $("#addr .mono").textContent = "sem endereço até o Tailscale estar ligado";
    $("#addr .btn").remove();
    $("#dwrap").innerHTML = '<p class="cap">Nenhum aparelho pareado.</p>'; $("#pair").disabled = true; $(".vault-bar .cap").textContent = "0";
  }
  if (st === "tailscale-fora") {
    const c = $("#c-ts");
    c.querySelector(".st").outerHTML = '<span class="st warn"><i class="ti ti-alert-triangle"></i>fora da rede Tailscale</span>';
    c.querySelector(".acard-head .btn").outerHTML = '<button class="btn btn-sec btn-sm">Conectar o Tailscale</button>';
    c.insertAdjacentHTML("beforeend", '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-alert-triangle"></i><span>Os aparelhos pareados não alcançam este computador agora. Nada para aqui: bots e tarefas seguem rodando.</span></div>');
  }
  if (st === "web-desligado") {
    press("#web", 1); $("#addr").setAttribute("aria-disabled", "true"); $("#addr .btn").disabled = true;
  }
  if (st === "internet") {
    press("#inet", 1);
    $("#r-inet").insertAdjacentHTML("afterend", '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-lock"></i><span>Para abrir na internet, crie a conta de acesso: e-mail e senha, com HTTPS por um domínio seu. Até lá, continua só na Tailscale.</span><button class="btn btn-sec btn-sm">Criar a conta de acesso</button><button class="btn btn-ghost btn-sm">Cancelar</button></div>');
    $("#r-inet").scrollIntoView({ block: "center" });
  }
})();
