# Spec M2-10: PWA e Web Push

[Épico #68](https://github.com/petzada/disruptive/issues/68). ADRs 0002, 0009. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): A/packages/adapters/src/web-push.ts e A/packages/engine/src/web-push.ts. Telas 03-bot-conversa.html e 04-aprovacoes.html.

## Servir PWA privada de bots

Build de apps/web servido pelo Serve, com manifesto, ícones e service worker limitado a arquivos estáticos versionados. Parear dispositivo com QR ou código e guardar token no IndexedDB. Lista, DM e aprovações responsivas. Sem ADE ou conexão localhost.

## Entregar Web Push por dispositivo

Migração 0009. Pedir permissão só após gesto. Vincular assinatura ao dispositivo e validar destino no envio pelo controle de saída. VAPID privado no host. Notificar mensagem e aprovação com texto genérico. Clique abre a conversa após revalidar sessão.

## Critérios de aceite

- [ ] Testar instalação, atualização, revogação e limpeza local. Offline não aceita decisões nem armazena respostas privadas em cache.
- [ ] Navegação direta e recarga abrem a DM certa após autenticação.
- [ ] Testes cobrem recusa, deduplicação, destino privado, 404/410 e revogação.
- [ ] Com PWA fechada, validar recebimento e abertura sem texto da DM, credencial ou botão de aprovação no push.
