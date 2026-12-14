# Spec M2-12: Uso, custo e auditoria

[Épico #70](https://github.com/petzada/disruptive/issues/70). ADRs 0004, 0008, 0009. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): D/packages/engine/src/audit-chain.ts e A/agent-audit.ts. Telas 18-uso-custo.html e 20-auditoria.html.

## Consolidar uso e consultar auditoria

Migração 0010. Registrar tokens de entrada e saída, modelo, bot, turno, horário e custo com moeda quando conhecido. Deduplicar eventos por execução. Filtrar período e bot. Consultar cadeia de M2-07 por cursor, ator, ação e resultado. Logs JSON em volume com rotação diária e 14 dias.

## Exibir uso e trilha de auditoria

Telas 18 e 20 com filtros, totais por bot e moeda, detalhe de evento e integridade da cadeia. Distinguir custo desconhecido de zero. Formatar por Intl. Manter filtros ao voltar do detalhe.

## Critérios de aceite

- [ ] Testar repetição, virada de período, moedas distintas, preço ausente, paginação e quebra de cadeia.
- [ ] Sem teto de gasto. Logs e auditoria não contêm conversas, caminhos pessoais ou segredos.
- [ ] Galeria cobre vazio, indisponível, carregando e cadeia inválida nos dois temas.
- [ ] Teclado e tradução completos. Nenhum limite de gastos ou comando para alterar histórico.
