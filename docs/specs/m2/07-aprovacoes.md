# Spec M2-07: Gateway e aprovações

[Épico #65](https://github.com/petzada/disruptive/issues/65). ADRs 0002, 0004, 0005. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): A/packages/engine/src/tools/gateway.ts, run-policy.ts, scopes.ts, permission.ts e approval-*.ts. Telas 04-aprovacoes.html e 17-permissoes.html.

## Registrar auditoria encadeada

Base de M2-12 em D/packages/engine/src/audit-chain.ts. Migração 0006 com sequência por workspace, SHA-256 sobre registro canônico e hash anterior. Serializar anexos concorrentes. Papel da aplicação só insere e consulta. Guardar ator, ação, alvo, finalidade, resultado e horário, sem argumentos ou conteúdo.

## Centralizar autorização de ferramentas

Toda ferramenta de CLI, API ou ACP passa pelo gateway. Escopo do bot e projeto conferido no servidor. Negar desconhecidas e ações sem permissão. Gastos, envios fora do escopo permitido e ações sensíveis exigem decisão. Merge e deploy desligados. Internet emprestada só por tarefa no M4.

## Persistir e consumir aprovações

Migração 0007. Vincular pedido a bot, projeto, turno, ferramenta e resumo criptográfico dos parâmetros. Decisão única do dono em transação, validade inicial de 15 min. Revalidar política antes do efeito. Se resultado externo for incerto, exigir reconciliação antes de repetir.

## Mostrar cartões na DM

Exibir ação, destino, risco, custo conhecido, origem e escopo sem valores secretos. Aprovar ou negar com motivo opcional. Desabilitar durante envio e sincronizar desfecho em todos os dispositivos.

## Critérios de aceite

- [ ] Testar concorrência, verificação da cadeia e recusa de UPDATE e DELETE pelo papel da aplicação.
- [ ] Evento com dados sensíveis não persiste conteúdo. Falha de auditoria impede ação sensível.
- [ ] Testes obrigatórios de matriz de permissões cobrem tentativa direta pelo runner, escopo incorreto e entrada externa.
- [ ] Nada executa enquanto faltar decisão e uma negativa explícita prevalece.
- [ ] Testar corrida entre dispositivos, expiração, alteração de argumentos, revogação e reinício.
- [ ] Aprovar retoma uma vez. Negar informa o bot e alimenta feedback. Auditar pedido e desfecho.
- [ ] Teste cobre clique duplo, conflito, offline, expiração e foco por teclado.
- [ ] Cartão resolvido permanece no histórico e não permite execução nova.
