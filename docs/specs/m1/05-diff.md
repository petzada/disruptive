# Spec M1-05: tela de diff

ADR 0003 §Layout. Tela: `11-revisar-pr.html` (layout base: lista de arquivos à esquerda e diff à direita). Contrato: `diff.get`, `diff.discardFile` e o evento `git.changed`. Portar: `T3/.../checkpointing/` e o núcleo de `@pierre/diffs` (sem `/react`), com o patch de `T3/patches/`.

## Comportamento
- **Para abrir:**
  - o botão "Revisar (N arquivos)" no cabeçalho da thread;
  - `/review`;
  - `Ctrl+Shift+D`.
  - O diff ocupa a área central, com "← Voltar à conversa".
- **Base padrão:** `merge-base` com `origin/<padrão>` (tudo o que a thread mudou, com ou sem commit). Alternativa: "Só mudanças sem commit" (`head`).
- **Lista de arquivos:**
  - status (A, M, D, R), +/− e uma árvore recolhível por pasta;
  - "Marcar como visto" por arquivo, que vale até o arquivo mudar de novo.
- **Diff:**
  - unificado ou lado a lado (a preferência fica salva), com realce de sintaxe;
  - expandir o contexto e quebrar linhas longas.
- **Comentários para o agente:**
  - selecionar linhas e clicar "Comentar" cria um comentário local;
  - "Enviar comentários ao agente" junta todos numa mensagem: arquivo, linhas, trecho e o texto do comentário;
  - a mensagem vai para a fila da thread.
- **Ações por arquivo:** abrir no editor (aba Arquivos), descartar mudanças (com confirmação) e copiar o caminho.
- **Rodapé:** "Commit e PR" (o mesmo fluxo de M1-07).
- Atualiza sozinho com `git.changed`, mantendo a posição da rolagem.

## Critérios de aceite
- [ ] O diff mostra exatamente o que `git diff <merge-base>` mostra, incluindo arquivos novos não rastreados.
- [ ] Unificado e lado a lado funcionam, e 5 mil linhas de diff rolam sem travar.
- [ ] Os comentários viram uma mensagem bem formatada para o agente.
- [ ] Descartar um arquivo pede confirmação e reflete no diff.
