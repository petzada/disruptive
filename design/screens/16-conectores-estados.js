/* Estados da tela 16 · Configurações › Conectores, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q), $$ = q => document.querySelectorAll(q);
  if (!st) return;
  document.title = "16 · Conectores · " + st;
  const rows = () => $$("#mt tr.row");
  const sheet = (title, body, foot) => document.body.insertAdjacentHTML("beforeend", `<div class="scrim"></div><aside class="sheet" role="dialog" aria-labelledby="sh1"><div class="sheet-head"><h2 id="sh1">${title}</h2><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar (Esc)"><i class="ti ti-x"></i></button></div><div class="sheet-body">${body}</div><div class="sheet-foot form-foot" style="padding:var(--space-4) var(--space-5);border-top:1px solid var(--color-divider)">${foot}</div></aside>`);
  const cat = (ic, n, d, b = "") => `<div class="pal-item"><i class="ti ${ic}"></i><span class="t"><span>${n}</span><span class="cap">${d}</span></span>${b}</div>`;
  const toast = html => document.body.insertAdjacentHTML("beforeend", `<div class="toast floating">${html}</div>`);

  if (st === "adicionar" || st === "oauth") {
    const tabs = `<span class="scope" style="margin-bottom:var(--space-4)"><button aria-pressed="true">Catálogo</button><button>URL</button><button>Comando</button></span>`;
    const list = `<div class="text search" style="margin-bottom:var(--space-3)"><i class="ti ti-search muted"></i><span>not</span><span style="display:inline-block;width:1.5px;height:15px;background:var(--color-primary)"></span></div>
      <div class="pal-body" style="padding:0">${cat("ti-notebook", "Notion", "OAuth · páginas e bancos de dados", '<span class="end cap">oficial</span>')}${cat("ti-brand-google-drive", "Google Drive", "OAuth · arquivos e documentos", '<span class="end cap">oficial</span>')}${cat("ti-note", "Obsidian (local)", "comando · lê um cofre do Obsidian")}</div>
      <p class="cap" style="margin-top:var(--space-4)">Se o servidor pedir uma chave, ela vai para o cofre e o agente recebe só <span class="mono">{{vault:loja-checkout/NOME}}</span>.</p>`;
    if (st === "adicionar") {
      sheet("Adicionar servidor MCP", tabs + list.replace('<div class="pal-item">', '<div class="pal-item selected">'), '<span class="cap" style="margin-right:auto">Vale para: <b>loja-checkout</b> <i class="ti ti-chevron-down"></i></span><button class="btn btn-ghost">Cancelar</button><button class="btn btn-pri">Conectar o Notion</button>');
    } else {
      sheet("Adicionar servidor MCP", `<div class="empty" style="padding:var(--space-8) 0"><div class="empty-ico"><span class="spin"></span></div><div class="empty-title">Esperando você entrar no Notion</div><div class="empty-text">Abrimos o Notion no seu navegador. Autorize lá e volte; esta tela continua sozinha.</div><div class="actions"><button class="btn btn-ghost">Abrir de novo</button></div></div>`, '<button class="btn btn-ghost">Cancelar</button>');
    }
  }
  if (st === "expirou") {
    const r = rows()[1];
    r.cells[1].innerHTML = '<span class="bst err"><i class="ti ti-alert-circle"></i>token venceu</span>';
    $("#mwrap").insertAdjacentHTML("beforebegin", '<div class="notice danger" style="margin-bottom:var(--space-3)"><i class="ti ti-alert-circle"></i><span>O token do Sentry venceu. Deploy e Tess · QA perdem as 11 ferramentas dele até você entrar de novo.</span><button class="btn btn-sec btn-sm">Entrar no Sentry</button></div>');
  }
  if (st === "ferramentas") {
    rows()[0].classList.add("selected");
    $("#mwrap").classList.add("with-detail");
    const t = (n, d) => `<div class="use" style="justify-content:space-between"><span class="mono" style="font-size:12px">${n}</span>${d}</div>`;
    const A = '<span class="dec allow"><i class="ti ti-check"></i>Permitir</span>', Q = '<span class="dec ask"><i class="ti ti-hand-stop"></i>Perguntar</span>';
    $("#mwrap").insertAdjacentHTML("beforeend", `<aside class="kdetail"><div style="display:flex;align-items:center;gap:8px"><span class="logo-sm"><i class="ti ti-layout-kanban"></i></span><h3 style="flex:1;font-family:inherit">Linear</h3><button class="btn btn-ghost btn-icon btn-sm" aria-label="Fechar"><i class="ti ti-x"></i></button></div>
      <div class="sec"><span class="cap">Conta</span>marcio@… · time Loja · token no cofre, renova sozinho</div>
      <div class="sec"><span class="cap">Ferramentas (24)</span>${t("list_issues", A)}${t("get_issue", A)}${t("create_issue", A)}${t("update_issue", Q)}${t("delete_issue", Q)}<a class="link cap">ver as 24 · mudar em Permissões</a></div>
      <div class="acts"><button class="btn btn-sec btn-sm">Testar conexão</button><button class="btn btn-ghost btn-sm">Desconectar</button></div></aside>`);
    $$("#mt col")[3].style.width = "0"; $$("#mt col")[4].style.width = "0";
    $$("#mt tr").forEach(r => { r.children[4].style.display = "none"; r.children[3].style.display = "none"; });
  }
  if (st === "email-falhou") {
    const c = $("#c-mail");
    c.querySelector(".st").outerHTML = '<span class="st err"><i class="ti ti-alert-circle"></i>não entrou</span>';
    c.querySelector(".acard-head .btn").outerHTML = '<button class="btn btn-sec btn-sm">Trocar a senha</button>';
    c.querySelector(".acard-head").insertAdjacentHTML("afterend", '<div class="notice danger" style="margin-top:var(--space-3)"><i class="ti ti-alert-circle"></i><span>O servidor IMAP recusou a senha às 09h12. O bot Inbox e e-mails está parado; nenhum e-mail se perdeu, eles esperam na caixa.</span></div>');
  }
  if (st === "sem-github") {
    const c = $("#c-gh");
    c.querySelector(".meta .cap").textContent = "Para abrir PR, comentar e ler o CI";
    c.querySelector(".st").outerHTML = '<span class="st warn">não conectado</span>';
    c.querySelector(".acard-head .btn").outerHTML = '<button class="btn btn-sec btn-sm">Instalar o GitHub App</button>';
    c.querySelector(".acard-grid").outerHTML = '<div class="notice warn" style="margin-top:var(--space-3)"><i class="ti ti-alert-triangle"></i><span>Sem o GitHub, "Abrir PR" fica parado e a Maria Fernanda Revisora de Pull Requests não consegue trabalhar.</span></div>';
  }
  if (st === "vazio") {
    $("#mwrap").innerHTML = '<div class="empty" style="margin-top:var(--space-8)"><div class="empty-ico"><i class="ti ti-puzzle"></i></div><div class="empty-title">Nenhum servidor MCP</div><div class="empty-text">Um servidor MCP dá ferramentas novas aos agentes: Linear, Sentry, um banco de dados. Escolha no catálogo ou cole a URL ou o comando.</div><div class="actions"><button class="btn btn-sec">Adicionar servidor</button></div></div>';
    $(".vault-bar .cap").textContent = "0";
  }
  if (st === "mcp-ligado") {
    $$("#mcpout button").forEach((b, k) => b.setAttribute("aria-pressed", k === 0 ? "true" : "false"));
    $("#mcpcmd").removeAttribute("aria-disabled"); $("#mcpcmd .btn").disabled = false;
    $("#mcpcmd").insertAdjacentHTML("afterend", '<p class="cap" style="margin-top:var(--space-2)">Só aceita conexões deste computador. Chamadas de fora pedem aprovação na primeira vez, como qualquer agente.</p>');
    $("#r-mcpout").scrollIntoView({ block: "center" });
  }
  if (st === "removido") {
    rows()[3].remove();
    toast('<i class="ti ti-check"></i><span>Figma desconectado. O token saiu do cofre.</span><button class="btn btn-ghost btn-sm">Desfazer</button>');
  }
})();
