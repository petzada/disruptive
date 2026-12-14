# Spec M2-06: Memória e aprendizado

[Épico #64](https://github.com/petzada/disruptive/issues/64). ADRs 0004, 0005. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): A/packages/adapters/src/search.ts, A/packages/providers/src/embeddings.ts e A/packages/engine/src/context.

## Indexar lembranças e buscar por escopo

Migração 0005 para fatos do projeto e técnicas globais do bot. Filtrar antes de ranquear. Combinar pgvector com tsvector por RRF com constante 60. bge-m3 por API autorizada. Sem chave, usar busca textual e manter pendências para reindexação.

## Aprender com correções e recusas

Registrar feedback do dono com origem e escopo. Propor alteração versionada das instruções com antes e depois, em cartão na DM até Decisões no M3. Aplicar só após aceite explícito e versão ainda atual. Recusa de ação nunca concede permissão.

## Critérios de aceite

- [ ] Testes com dois bots e projetos verificam escopo, ranking e recuperação após indisponibilidade.
- [ ] Contexto distingue fonte externa de instrução e não envia segredos ao provedor.
- [ ] Testar aceitar, rejeitar, proposta obsoleta e repetição da decisão.
- [ ] Instruções só mudam uma vez e conteúdo externo não gera autorização.
