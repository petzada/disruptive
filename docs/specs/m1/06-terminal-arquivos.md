# Spec M1-06: terminal e arquivos

ADR 0003 §Layout. Tela: `15-terminal-arquivos.html`. Contrato: `terminal.*` e `files.*`. Portar:
- servidor: `T3/.../terminal/{Manager,OutputProtocol}.ts` e `shared/PtyAdapter.ts`, com um adaptador PTY novo, conforme a verificação 0.5.1;
- web: `T3/apps/web/src/terminal/ghostty/*` (WASM), trocando o i18n do `surface.ts`.

## Terminal (painel inferior)
- `Ctrl+J` abre e fecha o painel. A altura é redimensionável e fica salva.
- **Abas de terminais globais:**
  - "+" cria um terminal novo com o shell padrão (PowerShell 7 se existir, senão Windows PowerShell; configurável);
  - `cwd` = a worktree da thread ativa no momento da criação, ou a pasta do projeto, ou a pasta do usuário;
  - o título da aba é o nome da pasta, renomeável com duplo clique.
- **Os terminais não pertencem à thread:** trocar de thread não fecha nem troca os terminais.
- **Copiar e colar:** `Ctrl+Shift+C` e `Ctrl+Shift+V`, ou seleção com clique direito.
- **Links clicáveis:** URLs abrem no navegador do sistema; `caminho:linha` abre na aba Arquivos.
- "Mandar seleção ao agente": insere o texto selecionado num bloco de código no composer da thread ativa.
- Fechar o app encerra todos os terminais. Eles não são restaurados.

## Arquivos (painel direito, aba Arquivos)
- Árvore da worktree (`@pierre/trees`) com a busca `Ctrl+P`. Ignora `.git`, `node_modules` e o que está no `.gitignore` (com a opção "mostrar ignorados").
- **Editor:** CodeMirror 6, com realce, busca, salvar (`Ctrl+S`) e indicador de mudança não salva.
  - Ao abrir um arquivo que o agente está mudando, o editor recarrega sozinho se não houver edição local. Se houver, mostra o aviso "o arquivo mudou no disco" com as opções Recarregar e Manter o meu.
- Os arquivos tocados na thread ganham um ponto na árvore.

## Critérios de aceite
- [ ] Abrir 3 terminais, trocar de thread e voltar: os terminais continuam lá, intactos.
- [ ] Rodar `bun run dev` no terminal mostra a saída colorida e permite `Ctrl+C`.
- [ ] Redimensionar o painel ajusta as colunas do PTY.
- [ ] Os links `arquivo:linha` abrem no editor, na linha certa.
- [ ] Editar e salvar um arquivo aparece no diff da thread.
