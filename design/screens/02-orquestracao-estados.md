# 02 · Orquestração: lista de estados (desenho aprovado em 2026-12-03)

Marcas: ✅ aplica · ➖ não aplica · ❓ questão em aberto.

Decidido antes da lista (2026-12-03):
- Vários perfis; um deles é o padrão.
- Cada perfil tem um orquestrador e papéis de subagente (Código, Pesquisa, Revisão, Testes, Outros), cada papel com modelo e reserva, de qualquer provedor conectado.
- Uma thread pode trocar de modo no meio. A troca compacta o contexto do modelo (a conversa visível fica inteira) e deixa um marcador na thread.
- Quando um modelo bate no limite ou cai, entra o reserva do papel, com aviso inline e Desfazer.

---

## A · Configurações › Orquestração (tela 02)

**Tarefa:** montar os perfis que as threads orquestradas vão usar. **Próxima ação:** criar ou editar um perfil.

Moldura: navegação das Configurações à esquerda (Geral, Agentes e contas, Orquestração, Bots, Atalhos, Aparência). Só Orquestração é desenhada; as outras seções aparecem só como itens.

### Dados
- ✅ **Padrão.** 4 perfis:
  - "Opus orquestra + Codex executa" (padrão);
  - "Tudo barato";
  - "Pesquisa pesada com Gemini";
  - "Revisão dupla antes do PR".

  O editor mostra o primeiro: orquestrador Claude Opus 5.5; Código → Codex (reserva Claude Sonnet 5.5); Pesquisa → Gemini 3 Pro (reserva Sonnet); Revisão → Sonnet 5.5 (sem reserva); Testes → Haiku 5.5 (reserva Codex); Outros → Sonnet 5.5.
- ✅ **Vazio, primeira vez.** Nenhum perfil ainda. Peça padrão de estado vazio: "Crie um perfil para orquestrar threads", com Criar perfil e o atalho "Começar com o sugerido" (preenchido com os agentes que você já conectou).
- ➖ **Vazio filtrado.** Sem busca: serão poucos perfis.
- ✅ **Um perfil.** Ele é o padrão e não pode ser apagado enquanto for o único (Apagar desabilitado, com o motivo).
- ✅ **Muitos (12 perfis).** A lista rola; o padrão fica sempre no topo.
- ✅ **Texto longo.** Nome com 60 caracteres cortado com reticências na lista e inteiro no editor; o nome do modelo com a versão também corta.
- ✅ **Campos opcionais faltando.** Papel sem reserva mostra "Sem reserva: se cair, o orquestrador assume". "Outros" é obrigatório.

### Sistema
- ✅ **Primeira carga.** Esqueleto da lista e do editor.
- ✅ **Salvando.** Salva sozinho ao mudar um campo e mostra "Salvo" discreto no cabeçalho do editor. Falha inline: "Não consegui salvar · Tentar de novo".
- ✅ **Modelo indisponível.** Um papel aponta para um provedor desconectado ou não instalado (Gemini "Não conectado"). O campo fica em âmbar com "Entrar" e, ao lado, o reserva que será usado enquanto isso.
- ✅ **Lista de modelos não carregou** (um provedor não respondeu). O seletor mostra os outros e "Codex: não consegui listar os modelos · Tentar de novo".
- ✅ **Mudou enquanto você via.** Outro cliente editou o perfil: aviso inline "Alterado no cliente web há instantes", com os valores novos.
- ✅ **Perfil em uso.** Editar um perfil com threads orquestradas rodando: aviso "3 threads usam este perfil; a mudança vale da próxima mensagem delas".
- ✅ **Apagar perfil.** Desfazer por 8s. Threads que usavam o perfil passam para o padrão, e o aviso diz quantas.
- ➖ **Expirou / limite.** O limite do plano é tratado na thread (item D), não aqui.

### Pessoas
- ➖ **Papel / permissão.** No MVP só existe você.
- ✅ **Primeira vez × retorno.** Primeira vez: estado vazio com sugestão. Retorno: abre no perfil padrão.

### Interação
- Seletor de modelo: menu agrupado por provedor, com o status de cada um (conectado, não conectado, no limite) e o modelo atual marcado.
- Marcar como padrão: ação no menu "…" do perfil. O padrão tem a marca "padrão" na lista.
- Duplicar perfil.
- Teclado: setas na lista; Enter abre o perfil.

---

## B · Tela 01 · Sessão nova com modo

**Tarefa:** começar uma thread já no modo certo. **Próxima ação:** enviar a primeira mensagem.

- ✅ **Padrão.** (Revisto em 2026-12-03, na revisão do composer.) A orquestração sai da barra e vai para o menu "+" abaixo do composer, à direita, junto com as permissões da thread. "Orquestrar esta thread" liga com o perfil padrão; ligada, o seletor de modelo da barra vira "⑂ Orquestrada", que abre o menu de perfis, Voltar ao normal e Editar perfis. O nome do perfil fica na dica do seletor e no chip "Orquestrada" do cabeçalho.
- ✅ **Lembrar a última escolha.** A sessão nova abre no modo usado por último neste projeto.
- ✅ **Sem perfis.** "Orquestrar esta thread" continua habilitado e abre "Usar o sugerido" ou "Criar perfil".
- ✅ **Perfil com modelo indisponível.** No menu de perfis: "Gemini fora · usa o reserva".
- ✅ **Orquestrador indisponível.** Exemplo: o perfil usa Opus, mas o Claude não está conectado. Enviar fica desabilitado com o motivo e a ação (Entrar, ou trocar de perfil).
- ✅ **Atalho.** Ctrl+Shift+N abre a sessão nova já em Orquestrada com o perfil padrão.
- ✅ **Aba da sessão.** A aba de uma thread orquestrada ganha uma marca de orquestração ao lado do status.

## C · Tela 01 · Trocar o modo no meio

**Tarefa:** passar a thread para orquestrada, ou de volta. **Próxima ação:** confirmar a troca.

- ✅ **Padrão.** Ao trocar pelo menu do + aparece uma faixa acima dele: "A partir da próxima mensagem: orquestrada com 'Opus orquestra + Codex executa'. O contexto será compactado; a conversa continua visível." Tem Ver o que será mantido e Cancelar.
- ✅ **Compactando.** Depois de enviar, um passo "Compactando o contexto…" com o tempo corrido. Depois entra o marcador na thread: "Agora orquestrada · contexto compactado de 41k para 3k tokens · Ver resumo".
- ✅ **Voltar para normal.** Mesma faixa e mesmo marcador, invertidos ("Agora normal com Claude Code").
- ✅ **Trocar com o agente trabalhando.** "Orquestrar esta thread" fica desabilitado no menu do +, com o motivo "Pare ou espere o agente terminar para trocar o modo".
- ✅ **Trocar com subagentes rodando** (voltando para normal). "2 subagentes ainda rodam: esperar terminarem ou parar todos".
- ✅ **A compactação falhou.** Inline: "Não consegui compactar o contexto; a thread segue no modo normal · Tentar de novo". Nada muda.
- ✅ **Contexto pequeno.** Abaixo de 8k tokens não compacta, e o marcador diz "contexto mantido".

## D · Tela 01 · Thread orquestrada em andamento

**Tarefa:** acompanhar o orquestrador e os subagentes. **Próxima ação:** aprovar o que pedirem, ou só acompanhar.

- ✅ **Padrão.** O cabeçalho mostra o chip "Orquestrada · Opus orquestra + Codex executa". As mensagens são do orquestrador (Claude Code com Opus).
  - O painel Contexto lista 5 subagentes, cada um com papel, modelo, status e tempo: Código · Codex rodando; Pesquisa · Gemini terminou; Testes · Haiku aguardando você; Revisão · Sonnet rodando; Código · Codex falhou.
  - Na conversa, um passo resume: "Abri 3 subagentes: Código (Codex), Pesquisa (Gemini), Testes (Haiku)".
- ✅ **Aguardando você (subagente).** O pedido de aprovação do subagente aparece na thread principal, no cartão de aprovação de sempre, com "Testes · Haiku" no cabeçalho. A aba ganha a mão âmbar.
- ➖ **Fila.** Não há limite de subagentes ao mesmo tempo (decidido na aprovação).
- ✅ **Reserva entrou.** Inline na thread: "Codex no limite. O papel Código passou para o Sonnet 5.5 (reserva)" com Desfazer. No painel, o subagente mostra o modelo novo.
- ✅ **Sem reserva e caiu.** "O Gemini caiu e Pesquisa não tem reserva: o orquestrador assumiu" (o perfil já avisa isso).
- ✅ **Subagente falhou.** Vermelho no painel, com Ver log e Tentar de novo; o orquestrador decide se segue e diz isso na thread.
- ✅ **Muitos subagentes (14 no histórico).** O painel mostra os ativos primeiro e "Terminaram (11)" recolhido.
- ✅ **Abrir um subagente.** O clique abre a conversa dele, com o papel e o modelo no cabeçalho (comportamento que já existe).
- ✅ **Perfil mudou durante a thread** (editado em outro lugar). Marcador "Perfil atualizado · vale a partir daqui".
- ✅ **Servidor caiu / offline.** Já coberto na tela 01: banner no topo, e os status congelam em cinza.

---

## Decidido na aprovação da lista (2026-12-03)
- Sem limite de subagentes ao mesmo tempo.
- O orquestrador escolhe o papel de cada subagente; você vê o papel e o modelo no painel, mas não troca no meio.
- Só threads de projeto têm modo; bots seguem como estão.
