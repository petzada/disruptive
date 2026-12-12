# 03 · Bot: lista de estados (aprovada em 2026-12-03)

Marcas: ✅ aplica · ➖ não aplica · ❓ questão em aberto.

Base: docs/02-decisoes.md §5 (identidade, fila, equipe, memória) e §9 (MVP: bot persistente, ADE básica, aprovações; rotinas e browser por bot ficam para a v1). O robozinho e os estados de presença vêm do guia de personagem.

Decidido sem perguntar (não decisivo):
- Rotinas entram já no desenho (antes eram da v1), porque o bot cria rotinas a partir da sessão.
- Criar e editar abrem na área principal, numa aba "Novo bot", com a moldura do app (sidebar e abas). Não é um diálogo: o formulário é longo e você quer ver o robô enquanto monta.
- O mesmo formulário serve para criar e editar.
- Templates prontos aparecem antes do formulário em branco.
- Na edição, o bot ganha a seção Rotinas. Browser por bot e conectores aparecem como "em breve".

---

## A · Criar bot (aba "Novo bot")

**Tarefa:** dar nome, rosto e trabalho a um bot. **Próxima ação:** Criar bot.

Campos, nesta ordem:
- **Rosto:** cor (8) e acessório (8), com o robô grande ao vivo ao lado, que pisca enquanto você escolhe.
- **Nome:** até 40 caracteres.
- **O que ele faz:** uma linha. É a que aparece na lista e no vazio da conversa.
- **Instruções:** texto longo, a persona e as regras.
- **Agente e modelo:** abre o seletor de modelo agrupado. Tem também a reserva.
- **Pasta de trabalho:** padrão `~/Disruptive/bots/<nome>`, que pode ser trocada.
- **Permissões:** vêm do padrão das Configurações ("Perguntar antes"). Inclui o limite de gasto por mês, opcional.

### Dados
- ✅ **Padrão.** Criando "Tess · QA", verde-água, prato. Faz "Revisa testes e caça bugs no carrinho". Usa Claude Sonnet 5.5, com Codex de reserva.
- ✅ **Começo (templates).** Seis cartões antes do formulário: Revisor de PR, QA, Pesquisa, Inbox e e-mails, Deploy, Docs. Mais "Começar do zero". Escolher um template preenche tudo, e você ajusta.
- ✅ **Texto longo.** Nome com 40 caracteres e instruções com 6 mil caracteres. O campo cresce até 16 linhas e depois rola.
- ✅ **Campos opcionais faltando.** Sem reserva, sem limite de gasto e sem instruções: tudo ainda é válido. Só nome, rosto e modelo são obrigatórios.
- ➖ **Vazio filtrado.** Sem busca nos templates: são poucos.

### Sistema
- ✅ **Validação.**
  - **Nome vazio:** o erro aparece só ao tentar criar.
  - **Nome repetido:** "Já existe um bot chamado Tess · QA".
  - **Mesma cor e acessório de outro bot:** só aviso, não bloqueia. "Igual à Tess; dá para confundir na sidebar".
- ✅ **Criando.** O botão Criar bot fica carregando, com a mesma largura. Ao terminar, a aba vira a conversa com o bot e mostra o vazio do bot.
- ✅ **Falhou ao criar.** A pasta de trabalho não pode ser criada (sem permissão). O erro fica inline no campo Pasta, com o motivo e com "Escolher outra pasta".
- ✅ **Modelo indisponível.** O agente não está conectado. O campo fica âmbar com Entrar, igual ao editor de perfil. Dá para criar mesmo assim: o bot nasce desligado até conectar.
- ✅ **Sair sem salvar.** Fechar a aba com alterações pede confirmação: "Descartar o bot?".
- ➖ **Lento / expirou / offline.** Criar é local. Offline só afeta o cliente web, que já tem o banner da tela 01.

### Pessoas
- ➖ **Papel / permissão.** No MVP só existe você.
- ✅ **Primeira vez × retorno.** Primeiro bot: os templates vêm com uma frase explicando o que é um bot. Depois: os templates ficam numa faixa compacta no topo.

### Interação
- Teclado: Tab segue a ordem dos campos. Cor e acessório são grupos de rádio (setas). Ctrl+Enter cria.
- Hover, foco e desabilitado vêm do guia de botões e do seletor.

---

## B · Conversa com o bot

**Tarefa:** pedir coisas ao bot e acompanhar o que ele faz. **Próxima ação:** enviar uma mensagem ou responder ao que ele pediu.

Reusa a tela 01: abas, composer, mensagens, cartões e painel. O que muda:
- **Cabeçalho:** robô de 32px com o estado, nome, "o que ele faz" e o modelo. O menu "…" tem Editar bot, Pausar, Desligar e Apagar.
- **As mensagens do bot** levam o robô de 32px. As tarefas que ele está fazendo aparecem como passos e cartões, como na tela 01.
- **Painel direito:**
  - fila do bot (pausar, cancelar, reordenar);
  - memória do bot (resumo e "ver tudo");
  - pasta de trabalho;
  - uso do modelo;
  - threads de código que ele abriu.

### Dados
- ✅ **Padrão.** Conversa com a Tess, trabalhando:
  - Você pediu "Roda os testes do carrinho e me diz o que quebrou". Ela respondeu com um passo de terminal e um card ao vivo do terminal dela.
  - Na fila: mais 2 tarefas.
  - No painel: memória com 14 notas.
- ✅ **Vazio (bot novo).** O robô de 64px com "Converse com a Tess" e três sugestões tiradas do "o que ele faz". É a variante bot do estado vazio, já aprovada.
- ✅ **Muitos.** Conversa de meses: carrega por páginas ao rolar para cima, com o marcador de dia. A fila com 12 tarefas recolhe depois de 5.
- ✅ **Texto longo.** O nome "Maria Fernanda Revisora de Pull Requests" corta no cabeçalho e na aba.

### Sistema (os estados do bot)
- ✅ **Livre.** O robô pisca e o composer está normal.
- ✅ **Trabalhando.** Robô trabalhando, Parar no composer e a mensagem nova entra na fila (comportamento da tela 01).
- ✅ **Aguardando você.** Cartão de aprovação na conversa, mão âmbar no robô, na aba e na sidebar.
- ✅ **Desligado.** Pelo menu ou porque o modelo caiu sem reserva:
  - faixa acima do composer: "A Tess está desligada · Ligar";
  - você ainda pode escrever, e a mensagem espera ele ligar.
- ✅ **Erro.**
  - O bot falhou numa tarefa: passo vermelho com Ver log e Tentar de novo. O robô fica em erro até você ver.
  - O processo do bot caiu: banner só nesta conversa, "A Tess parou de responder · Reiniciar".
- ✅ **Reserva entrou.** Aviso inline com Desfazer, igual à orquestração.
- ✅ **Limite de gasto.** Chegou a 100% do limite do mês: o bot pausa e a faixa diz "Limite de US$ 20 atingido · Aumentar limite".
- ✅ **Card ao vivo.**
  - O terminal ou o browser do bot aparece dentro da conversa com "ao vivo" e Assumir.
  - Ao assumir, o bot pausa e o card diz "Você está no controle · Devolver".
  - O browser por bot é da v1: nesse caso o card só mostra o terminal.
- ✅ **Mudou em outro cliente.** Igual à tela 01.

### Pessoas
- ✅ **Outro bot falou com este.** Mensagem de outro bot na conversa, com o robô dele e a marca "do Deploy". Você vê, mas a conversa é sua com a Tess.
- ✅ **Primeira vez × retorno.** O vazio só na primeira vez. Depois abre no fim da conversa, com o marcador "novas mensagens" se o bot falou enquanto você estava fora.

### Interação
- Clicar no robô ou no nome do cabeçalho abre a edição.
- Apagar bot: confirmação com o nome digitado, porque apaga a memória. A pasta de trabalho fica no disco, e a confirmação diz isso.

---

## Decidido na aprovação da lista (2026-12-03)
- Cada bot tem **uma conversa contínua**, como um colega no chat. As tarefas viram passos e cartões dentro dela, e o código pesado vai para threads de código na ADE, que o bot abre.

---

## C · Bot dentro da sessão (e a sessão dentro do bot)

Pedido seu em 2026-12-03: bots e sessões conversam fácil nos dois sentidos. Exemplo: você está codando e diz a um bot para guardar aquilo como rotina dele. O bot entende o contexto, responde ali mesmo e cria os cartões de rotina e de permissão.

**Tarefa:** pedir algo a um bot sem sair da sessão. **Próxima ação:** aprovar o cartão que o bot propôs.

- ✅ **Chamar com @.**
  - No composer da sessão, "@" abre a lista de bots com o robô e o estado de cada um. Escolher um bot vira um chip "@Tess" na mensagem.
  - A mensagem vai para o agente da sessão e para a Tess, junto com o contexto da sessão: projeto, branch, arquivos alterados e as últimas mensagens.
- ✅ **O bot responde na sessão.**
  - A resposta da Tess aparece na própria sessão, com o robô de 32px e "pela conversa da Tess".
  - A mesma troca entra na conversa da Tess com o marcador "Da sessão 'Corrigir cálculo…' · Abrir sessão". A conversa contínua dela continua sendo o lugar onde ela lembra de tudo.
- ✅ **Cartão "Rotina proposta"** (padrão). Dentro da sessão, o bot mostra:
  - o nome da rotina;
  - **Quando**: o gatilho, como "sempre que `src/cart` mudar no loja-checkout" ou "todo dia às 9h";
  - **O que faz**: dois ou três passos;
  - **Pode fazer sem perguntar**: as pré-aprovações, como rodar `bun test src/cart` e ler o repositório. Fora disso, ela pergunta;
  - **Avisa em**: esta sessão, a conversa da Tess, ou só quando falhar;
  - as ações Criar rotina, Editar e Agora não.
- ✅ **Rotina criada.** O cartão vira "Rotina criada · Ver nas rotinas da Tess". No painel da conversa da Tess aparece a seção Rotinas, com a rotina nova e o seu interruptor.
- ✅ **Cartão "Permissão para o bot".** A Tess não tem acesso ao loja-checkout (o projeto fica fora da pasta dela). Na sessão: "Tess quer ler e rodar testes em loja-checkout", com Permitir só nesta rotina, Permitir sempre e Negar.
- ✅ **A rotina rodou.** O resultado chega onde você escolheu. Na sessão, aparece como mensagem da Tess com a marca "rotina Testes do carrinho". Quando a rotina avisa só em falha, nada aparece se passar.
- ✅ **Bot ocupado.** A mensagem entra na fila da Tess. O chip na mensagem diz "na fila da Tess (2ª)", e a resposta chega depois, na sessão.
- ✅ **Bot desligado ou no limite.** O chip fica âmbar: "Tess desligada". Ao enviar, aparece a ação "Ligar e enviar".
- ✅ **Rotina parecida já existe.** O cartão avisa: "A Tess já tem 'Testes do carrinho' com o mesmo gatilho". As ações são Atualizar a existente e Criar outra.
- ✅ **Falhou ao criar.** Quando o gatilho é inválido (pasta que não existe), o erro aparece inline no campo Quando do cartão, com Editar.
- ✅ **No sentido contrário.** Na conversa do bot, você pode dizer "manda isso pra sessão do imposto". O bot propõe o cartão "Escrever na sessão 'Corrigir cálculo…'", com Enviar e Escolher outra sessão. Bots não escrevem numa sessão sem você aprovar, a menos que uma rotina já tenha essa permissão.
- ✅ **Bot falando com bot.** Já coberto na B (mensagem do Deploy na conversa da Tess).
- ➖ **Vários bots na mesma mensagem.** "@Tess @Deploy" funciona, e cada um responde no seu bloco. Fica para o canal; na sessão, um por vez no MVP.

### Interação
- "@" abre a lista. Setas, Enter e Esc funcionam como no seletor de modelo. Digitar filtra a lista.
- O cartão de rotina abre em modo leitura; Editar transforma os campos no próprio cartão em campos editáveis, sem abrir outra tela.

---

## D · Cartão de chave (qualquer sessão ou bot)

Pedido seu em 2026-12-03. Sempre que uma implementação ou uma conexão (MCP, API, deploy) precisa de uma chave, quem está trabalhando abre o cartão sozinho. Pode ser o agente da sessão ou um bot. A chave vai para o cofre do app, separada por projeto, e é oferecida de novo nas próximas conexões.

**Tarefa:** entregar a chave uma vez só. **Próxima ação:** salvar a chave (ou usar a que já está salva).

- ✅ **Pedido novo (padrão).**
  - O cartão diz quem pede e para quê: "Tess precisa de STRIPE_SECRET_KEY para rodar os testes de webhook".
  - Tem o campo mascarado com Colar e o escopo: "só loja-checkout" (padrão) ou "todos os projetos".
  - Para conexão MCP, mostra o servidor ("Servidor MCP: stripe").
  - Ações: Salvar no cofre e usar, e Agora não.
- ✅ **Já existe no cofre.**
  - O cartão abre com a chave salva já escolhida: "STRIPE_SECRET_KEY · loja-checkout · ••••4f2a · salva em 12/11".
  - Ações: Usar esta e "Usar outra chave".
  - Numa conexão MCP nova, a chave salva aparece sugerida sem precisar pedir.
- ✅ **Salva em outro projeto.** "Existe em disruptive-app. Usar aqui também?", com Usar aqui e Colar outra.
- ✅ **Salvando / salva.** O botão carrega. Depois o cartão vira "STRIPE_SECRET_KEY salva no cofre · loja-checkout", com Ver no cofre.
- ✅ **Chave recusada.** O serviço respondeu 401: "A Stripe recusou a chave (401)". As ações são Colar outra e Ver log. A chave ruim não fica salva.
- ✅ **Formato estranho.** A chave não bate com o prefixo esperado (`sk_live_` em vez de `sk_test_`). Aparece só um aviso, que não bloqueia: "Isso parece uma chave de produção".
- ✅ **O valor nunca vai para o chat.** O modelo recebe a referência `{{vault:loja-checkout/STRIPE_SECRET_KEY}}`. O valor entra como variável de ambiente ou na configuração do MCP. A conversa só mostra "••••4f2a".
- ✅ **Agora não.** O cartão vira "Chave não fornecida", e o agente segue sem ela ou para e diz o que ficou faltando.
- ✅ **Cofre trancado.** O app acabou de abrir e o cofre do sistema operacional pede desbloqueio: "Desbloquear o cofre" chama o prompt do sistema.
- ➖ **Compartilhar chave com outra pessoa.** No MVP só existe você.
