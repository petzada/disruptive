# Spec M1-01: projetos e sidebar

ADR 0003 §Projetos. Telas: `design/screens/01-conversa-padrao.html` (sidebar) e `05-primeira-abertura.html`. Contrato: `project.*`, `github.listRepos`, `thread.list`.

## Comportamento
- **Sidebar, de cima para baixo:**
  - "Nova thread" (`Ctrl+N`, no projeto ativo);
  - "Buscar" (`Ctrl+K`, só threads e projetos no M1);
  - as seções de projeto;
  - no rodapé, Ajustes.
- **Seção de projeto:**
  - cabeçalho com o nome, a contagem de threads rodando e um menu (Fixar, Renomear, Recolher, Abrir pasta no Explorer, Padrão de permissão, Remover do disruptive);
  - as threads aparecem por `updatedAt`, 5 visíveis e "ver mais (N)";
  - cada thread mostra o título, um indicador de estado (rodando, esperando você, erro) e o número da PR quando há.
- **Ordem:** fixados primeiro (na ordem em que foram fixados), depois os outros por atividade.
  - Um projeto sem atividade há 7 dias recolhe sozinho, uma vez. Se você expandir de novo, ele não recolhe até a próxima atividade.
- **"+ Projeto"**, ao lado do título "Projetos", abre um menu com:
  - **Abrir pasta:** seletor nativo do Tauri;
  - **Clonar do GitHub:** um diálogo lista os repositórios de `petzada` e `marct-tecnologia` (e de qualquer dono digitado), com busca; o destino padrão é `C:\dev`, configurável no diálogo; mostra o progresso do clone;
  - **Detectar repositórios:**
    - varre Desktop, Documents e `C:\dev` (pastas configuráveis em Ajustes), com profundidade 3, ignorando `node_modules`, `.git` internos e `reference`;
    - mostra a lista com caixas de seleção, e todas vêm marcadas.
- **Fora de um projeto git,** uma faixa discreta explica: "Sem git: as threads rodam direto nesta pasta."
- **Arrastar** uma pasta para a janela também adiciona o projeto.

## Critérios de aceite
- [ ] Abrir pasta, clonar e detectar adicionam projetos que sobrevivem a reiniciar o app.
- [ ] Clonar mostra o progresso e trata a falta de autenticação com uma mensagem e o link para Ajustes › GitHub.
- [ ] Detectar não sugere projetos já adicionados e termina em menos de 5 s em 3 raízes típicas.
- [ ] Fixar, recolher e "ver mais" funcionam e persistem. O recolhimento automático de 7 dias segue a regra acima (teste unitário com relógio falso).
- [ ] Remover o projeto não apaga nada do disco e pede confirmação se há threads rodando.
- [ ] Tudo funciona por teclado (setas na sidebar, Enter abre, F2 renomeia).
- [ ] Os textos estão em pt-BR e en.

## Portar
`T3/apps/server/src/project/{ProjectService,ManagedProjectFolders,RepositoryIdentityResolver}.ts` (lógica). A UI é nova, em Solid.
