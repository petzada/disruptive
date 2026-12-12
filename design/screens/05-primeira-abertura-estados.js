/* Estados da tela 05 · Primeira abertura, por ?state= */
(() => {
  const st = new URLSearchParams(location.search).get("state");
  const $ = q => document.querySelector(q);
  if (!st) return;
  document.title = "05 · Primeira abertura · " + st;
  const TPLS = "<div class=\"tpls compact\" role=\"radiogroup\" aria-label=\"Começar de um modelo\"><button class=\"tpl\" role=\"radio\" aria-checked=\"true\"><span class=\"bot lg c-teal\" data-kind=\"dish\" data-state=\"free\" data-name=\"QA\"></span><span><b>QA</b><span class=\"cap\">Roda testes e caça bugs</span></span></button><button class=\"tpl\" role=\"radio\" aria-checked=\"false\"><span class=\"bot lg c-coral\" data-kind=\"antenna\" data-state=\"free\" data-name=\"Revisor de PR\"></span><span><b>Revisor de PR</b><span class=\"cap\">Lê PRs e comenta</span></span></button><button class=\"tpl\" role=\"radio\" aria-checked=\"false\"><span class=\"bot lg c-violet\" data-kind=\"twin\" data-state=\"free\" data-name=\"Pesquisa\"></span><span><b>Pesquisa</b><span class=\"cap\">Busca e resume fontes</span></span></button><button class=\"tpl\" role=\"radio\" aria-checked=\"false\"><span class=\"bot lg c-amber\" data-kind=\"ears\" data-state=\"free\" data-name=\"Inbox e e‑mails\"></span><span><b>Inbox e e‑mails</b><span class=\"cap\">Tria e rascunha respostas</span></span></button><button class=\"tpl\" role=\"radio\" aria-checked=\"false\"><span class=\"bot lg c-sky\" data-kind=\"prop\" data-state=\"free\" data-name=\"Deploy\"></span><span><b>Deploy</b><span class=\"cap\">Sobe e acompanha versões</span></span></button><button class=\"tpl\" role=\"radio\" aria-checked=\"false\"><span class=\"bot lg c-slate\" data-kind=\"bulb\" data-state=\"free\" data-name=\"Docs\"></span><span><b>Docs</b><span class=\"cap\">Escreve e revisa textos</span></span></button><button class=\"tpl blank\" role=\"radio\" aria-checked=\"false\"><span class=\"ico\"><i class=\"ti ti-plus\"></i></span><span><b>Do zero</b><span class=\"cap\">Você preenche tudo</span></span></button></div>";
  const done = (id, title, cap) => { $(id).outerHTML = `<div class="check done" id="${id.slice(1)}"><i class="ti ti-circle-check"></i><div><b>${title}</b><div class="cap">${cap}</div></div><button class="btn btn-ghost btn-sm">Mudar</button></div>`; };
  const now = (id, n, title, inner) => { $(id).outerHTML = `<div class="check now" id="${id.slice(1)}"><span class="num">${n}</span><div><b>${title}</b>${inner}</div></div>`; };
  const D1 = () => done("#s1", "Agentes", "Claude Code conectado · Codex e Gemini depois");
  const D2 = () => done("#s2", "Cofre de chaves", "Gerenciador de Credenciais do Windows · Disruptive");
  const D3 = () => done("#s3", "Primeiro projeto", "loja-checkout · C:\\Users\\Marcio\\code\\loja-checkout");
  const folders = (sel) => `<div class="folders nav">${[["loja-checkout","C:\\Users\\Marcio\\code\\loja-checkout · git · main"],["disruptive-app","C:\\Users\\Marcio\\Documents\\Reinvent · git · main"],["documentacao-interna-plataforma-pagamentos-latam","C:\\Users\\Marcio\\code\\docs-latam · git · develop"]].map((f,i)=>`<a class="nav-item${i===sel?" selected":""}" style="height:auto;padding:6px 8px"><i class="ti ti-folder"></i><span style="display:flex;flex-direction:column;min-width:0;flex:1"><span class="ellipsis">${f[0]}</span><span class="cap ellipsis">${f[1]}</span></span></a>`).join("")}</div>`;
  const ag = $("#agents");

  if (st === "nenhum-agente") {
    ag.innerHTML = [["sparkles","Claude Code"],["terminal-2","Codex"],["brand-google","Gemini CLI"]].map(a => `<div class="arow"><span class="logo"><i class="ti ti-${a[0]}"></i></span><div class="meta"><b style="font-weight:500">${a[1]}</b><span class="cap">Não encontrado no PATH</span></div><span class="st">não instalado</span><button class="btn btn-sec btn-sm">Como instalar</button></div>`).join("");
    $("#s1 > div > .cap").textContent = "Não achei nenhum agente no seu computador. O Disruptive conversa com eles; precisa de pelo menos um instalado.";
    $("#s1 .foot").innerHTML = `<button class="btn btn-pri" disabled>Continuar</button><button class="btn btn-ghost">Procurar de novo</button><span class="cap">Depois de instalar, eu procuro sozinho.</span>`;
  }
  if (st === "entrando") {
    ag.children[1].innerHTML = `<span class="logo"><i class="ti ti-terminal-2"></i></span><div class="meta"><b style="font-weight:500">Codex</b><span class="cap">Abri o login no navegador. Volte aqui depois de entrar.</span></div><span class="st"><span class="spin"></span>esperando</span><button class="btn btn-ghost btn-sm">Cancelar</button>`;
  }
  if (st === "falha-login") {
    ag.children[1].innerHTML = `<span class="logo"><i class="ti ti-terminal-2"></i></span><div class="meta"><b style="font-weight:500">Codex</b><span class="cap" style="color:var(--color-danger-text)">O login expirou antes de terminar (10 min).</span></div><span class="st err"><i class="ti ti-alert-circle"></i>falhou</span><button class="btn btn-sec btn-sm">Entrar de novo</button>`;
  }
  if (st === "cofre" || st === "cofre-negado") {
    D1();
    now("#s2", 2, "Cofre de chaves", `<div class="cap">As chaves (API, MCP, deploy) ficam no Gerenciador de Credenciais do Windows, separadas por projeto. O modelo nunca vê o valor, só uma referência.</div>` +
      (st === "cofre" ? `<div class="foot"><button class="btn btn-pri">Criar o cofre</button><span class="cap">O Windows pode pedir sua senha ou o Windows Hello.</span></div>`
      : `<div class="notice danger" style="margin-top:var(--space-3)"><i class="ti ti-alert-circle"></i><span>O Windows recusou o acesso ao Gerenciador de Credenciais. Nada foi criado.</span></div><div class="foot"><button class="btn btn-pri">Tentar de novo</button><button class="btn btn-ghost">Continuar sem cofre</button></div><div class="cap" style="margin-top:var(--space-2)">Sem cofre, nenhuma chave é salva: cada sessão pede de novo.</div>`));
    $("#skip").textContent = "Pular por agora";
  }
  if (st === "projeto" || st === "sem-git") {
    D1(); D2();
    if (st === "projeto") now("#s3", 3, "Primeiro projeto", `<div class="cap">Achei estes repositórios nas suas pastas de código.</div>${folders(0)}<div class="foot"><button class="btn btn-pri">Abrir loja-checkout</button><button class="btn btn-ghost">Escolher outra pasta</button></div>`);
    else now("#s3", 3, "Primeiro projeto", `<div class="field" style="margin-top:var(--space-3)"><div class="field-row"><div class="text warn"><span class="mono">C:\\Users\\Marcio\\Documents\\notas</span></div><button class="btn btn-sec">Trocar</button></div><div class="msg warn" style="margin-top:4px"><i class="ti ti-alert-triangle"></i><span>Essa pasta não é um repositório git. Sem git, as conversas não ganham worktree própria e não dá para desfazer edições do agente.</span></div></div><div class="foot"><button class="btn btn-pri">Iniciar git aqui</button><button class="btn btn-ghost">Abrir assim mesmo</button></div>`);
  }
  if (st === "bot") {
    D1(); D2(); D3();
    now("#s4", 4, "Primeiro bot <span class=\"cap\">opcional</span>", `<div class="cap">Escolha um ponto de partida. Nome, rosto e instruções você ajusta na tela seguinte.</div><div style="margin-top:var(--space-3)">${TPLS}</div><div class="foot"><button class="btn btn-pri">Continuar com QA</button><button class="btn btn-ghost">Pular, crio depois</button></div>`);
  }
  if (st === "pronto") {
    D1(); D2(); D3();
    $("#s4").outerHTML = `<div class="check done" id="s4"><i class="ti ti-circle-check"></i><div><b>Primeiro bot</b><div class="cap">Tess · QA, trabalha em loja-checkout</div></div><button class="btn btn-ghost btn-sm">Mudar</button></div>`;
    $(".onboard .empty-title").textContent = "Tudo pronto";
    $(".onboard .empty-text").textContent = "Você pode conversar com o Claude Code em loja-checkout ou mandar a Tess rodar os testes.";
    $("#ob").insertAdjacentHTML("beforeend", `<div class="foot" style="display:flex;gap:var(--space-2);margin-top:var(--space-6)"><button class="btn btn-pri">Abrir a primeira conversa<kbd>Ctrl ↵</kbd></button><button class="btn btn-sec">Falar com a Tess</button></div>`);
    $("#skip").remove();
  }
})();
