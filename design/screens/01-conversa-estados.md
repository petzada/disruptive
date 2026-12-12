# 01 · Conversa com o agente: lista de estados

**Tarefa da tela:** conversar com o agente e acompanhar o que ele faz sem perder o foco.
**Próxima ação:** enviar uma mensagem (ou aprovar o que o agente pediu).

Marcas: ✅ aplica · ➖ não aplica · ❓ questão em aberto.

## Dados

- ✅ **Padrão.** Projeto "loja-checkout", thread "Corrigir cálculo de imposto no checkout para pedidos com cupom e frete grátis".
  - Mensagens longas: código, diff resumido, chamada de ferramenta recolhida, um card de aprovação já respondido.
  - Painel direito: uso dos planos (Claude Max 62%, Codex 18%), contexto (41k de 200k tokens), ambiente (worktree, 6 arquivos alterados), 2 subagentes.
  - Sidebar: 3 projetos, 6 bots, 4 canais.
- ✅ **Vazio, primeira vez.** Nenhum projeto ainda. A conversa mostra "Abrir uma pasta ou clonar um repositório" e o composer fica desabilitado até existir um projeto. A sidebar mostra só as ações rápidas e "Criar bot".
- ✅ **Vazio, nova sessão.** Já existe projeto. A conversa vazia tem o composer em foco, o seletor de agente e modelo, e 3 sugestões de início. O painel mostra o ambiente sem arquivos da sessão.
- ✅ **Vazio, filtrado a nada.** Busca na sidebar sem resultado: "Nada encontrado para 'pagamento'" e Limpar busca.
- ✅ **Um item / poucos.** Um projeto, um bot, sem canais: a sidebar não deixa buracos e a seção Canais mostra "Criar canal" em vez de lista vazia.
- ✅ **Muitos / estouro.**
  - Sidebar com 12 projetos (cada um mostra só as 3 últimas conversas e "Ver todas (27)"), 20 bots e 15 canais com rolagem.
  - Conversa com 180 mensagens: rolagem com "Ir para o fim" quando você sobe.
  - Painel com 40 arquivos alterados e 8 subagentes.
- ✅ **Texto muito longo.** Título de thread com 140 caracteres, nome de bot "Maria Fernanda Revisora de Pull Requests", caminho de arquivo profundo, saída de terminal de 2.000 linhas recolhida, mensagem colada de 20 mil caracteres.
- ✅ **Campos opcionais faltando.** Thread sem worktree (trabalho direto na branch), plano sem dado de uso (provedor que não informa), bot sem avatar (iniciais na cor dele).

## Sistema

- ✅ **Primeira carga.** Esqueleto no layout final da sidebar, da conversa e do painel.
- ✅ **Atualizando.** Novas mensagens chegam em streaming sem esqueleto. O uso do plano atualiza discretamente.
- ✅ **Não carregou.** "Não consegui carregar esta conversa." com Tentar de novo, mantendo a sidebar.
- ✅ **Servidor local caiu** (o sidecar Bun parou). Banner no topo: "O servidor do app parou. Reiniciando…" e, se falhar, Reiniciar. Composer desabilitado.
- ✅ **Offline / remoto desconectado** (cliente web ou Tailscale). Banner: "Sem conexão com <máquina> desde 14h31". Mantém o que já estava na tela e guarda as mensagens para enviar depois.
- ✅ **Falha parcial.** Painel: o uso do plano Codex não carregou (inline, com Tentar de novo); o resto carrega.
- ✅ **Lento.** O agente não responde há mais de 20s: "Ainda trabalhando: rodando testes (1m 12s)" com Parar.
- ✅ **Mudou enquanto você via.** Outro cliente (web ou celular) enviou uma mensagem nesta thread, ou um bot alterou arquivos da worktree. Aviso inline: "Atualizado pelo cliente web há instantes".
- ✅ **Já feito por outro.** Card de aprovação respondido em outro cliente: "Aprovado no cliente web às 14h32", sem botões.
- ✅ **Expirou.** Pedido de aprovação expirado (o agente seguiu sem ou cancelou): "Este pedido expirou às 14h40. O agente cancelou a ação." O login do provedor também pode expirar: "Sua sessão do Claude expirou. Entrar de novo."
- ✅ **Limite do plano / failover.** "O Codex atingiu o limite. Troquei para o Claude Sonnet." (decisão de failover) e Desfazer troca.

## Atividade

- ✅ **Em andamento.** O agente trabalha:
  - passos visíveis (lendo arquivos ✓, editando 3 arquivos (agora), rodando testes ○);
  - streaming de texto;
  - presença pulsando na cor do agente;
  - botão Parar no lugar de Enviar.
- ✅ **Aguardando você.** Card de aprovação: "Rodar `bun test` no terminal · comando local" com Aprovar e Negar. A presença fica âmbar e a thread na sidebar ganha um ponto âmbar.
- ✅ **Terminou agora.** Resumo final (6 arquivos, +142 −37, testes ok) com Ver diff e Abrir PR.
- ✅ **Janela de desfazer.** Ao descartar alterações da worktree: "Alterações descartadas · Desfazer (8s)".
- ✅ **Pausado × falhou.** Fila pausada por você ("Pausado · Retomar", cinza) versus agente que falhou ("O Claude parou com erro: processo encerrado (código 1)", vermelho, Tentar de novo e Ver log).
- ✅ **Fila.** Você mandou 2 mensagens enquanto o agente trabalhava. Elas aparecem empilhadas acima do composer, com editar, remover e "Mandar agora (redirecionar)".
- ✅ **Subagentes.** O agente abriu 2 subagentes, mostrados no painel com status próprio (rodando ou terminou). Clicar abre a conversa do subagente.
- ✅ **Card ao vivo de browser.** O agente abriu o preview do app, num card que entra com mola. Você pode Assumir o controle.

## Pessoas

- ➖ **Papel / permissão.** No MVP só existe você. Reavaliar quando houver nuvem com várias contas.
- ✅ **Primeira vez × retorno.** A primeira vez (sem projeto, sem agente instalado) mostra uma checklist curta: instalar ou entrar no Claude Code / Codex / Gemini, abrir um projeto. No retorno, abre na última thread.
- ✅ **Aprovação pendente.** Mesmo que "Aguardando você", também visível na sidebar (ponto âmbar) e no título da janela.
- ✅ **Agente não instalado ou desconectado.** O seletor de agente mostra o Gemini como "Não instalado · Instalar" e o Codex como "Não conectado · Entrar".

## Interação

Os estados de interação vêm da matriz de estados dos fundamentos. Só desenho aqui o que muda o layout:

- Sidebar recolhida.
- Painel recolhido.
- Painel com cada aba (contexto, diff, terminal, browser).
- Composer em várias linhas, com anexo.
- Seletor de agente e modelo aberto.

## Decidido na aprovação da lista (2026-12-03)

- O painel direito sempre abre na aba Contexto.
- Na sidebar, as 3 últimas conversas aparecem só para projetos com atividade nos últimos 7 dias. Os outros ficam recolhidos em "Mais projetos".
- O card de aprovação aceita teclado: Ctrl+Enter aprova (assumido).

## Adendo: abas de sessão (aprovado em 2026-12-03)

**Tarefa:** trocar de sessão rápido, sem abrir a sidebar. **Próxima ação:** clicar na aba da sessão que precisa de você.

- ✅ **Padrão.** 4 abas de 3 projetos: a ativa; uma aguardando você (mão âmbar); uma trabalhando (presença pulsando na cor do agente); uma que terminou sem você ver (ponto). Cada aba tem ícone do agente, título cortado e, no hover, o X de fechar.
- ✅ **Só uma sessão aberta.** A barra fica sempre visível, com uma aba e o + para abrir outra. Sem nenhuma sessão (primeira vez) não há barra.
- ✅ **Muitas (12 abas).** As abas encolhem até 120px; depois rolam na horizontal e um botão "+5" lista todas.
- ✅ **Título longo / repetido.** Cortado com reticências; título completo no hover. Mesmo título em projetos diferentes mostra o projeto antes.
- ✅ **Erro.** O agente falhou: ícone vermelho na aba.
- ✅ **Fechada em outro cliente / arquivada.** A aba diz "Arquivada no cliente web" e oferece Reabrir.
- ✅ **Servidor caiu.** As abas ficam; os status congelam em cinza até voltar.
- ✅ **Fechar aba com o agente trabalhando.** Fecha sem confirmar; o agente continua. Toast: "O Claude segue trabalhando em X · Reabrir". Ctrl+Shift+T reabre.
- ✅ **Reabrir o app.** As abas voltam como estavam (por janela).
- ➖ **Sincronizar abas entre clientes.** Cada janela/cliente tem as suas; o que sincroniza é a sessão, não a aba.
- ✅ **Interação.** Ctrl+Tab e Ctrl+1…9 trocam; Ctrl+W fecha; clique do meio fecha; arrastar reordena. Hover só mostra o X; a ativa usa a superfície da conversa.

Decidido na aprovação: faixa de abas acima do título da sessão, só na coluna da conversa; clique na sidebar abre uma aba prévia (título em itálico) que vira fixa quando você envia mensagem ou dá duplo clique; barra sempre visível.
