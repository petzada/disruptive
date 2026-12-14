# Spec M2-02: Conta e pareamento

[Épico #60](https://github.com/petzada/disruptive/issues/60). ADRs 0001, 0002, 0004. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): A/packages/adapters/src/pubsub.ts e A/apps/server/src/realtime/ws.ts.

## Subir Hono e o schema inicial

Criar apps/bots-server com Bun, Hono, Drizzle, imagem e migração 0001. Workspace único, member dono, project Pessoal, bot, bot_project e device com chaves estrangeiras e unicidade por workspace. Healthcheck verifica conexão e versão do banco sem detalhes públicos.

## Criar o dono e autenticar a sessão web

Comando local de bootstrap recebe e-mail e senha por entrada privada, grava hash Argon2id e cria dono e Pessoal em transação única. Sem cadastro HTTP. Login web com sessão opaca, cookie seguro, proteção de origem e limite de tentativas.

## Parear e revogar dispositivos

Sessão do dono emite QR local ou código de oito dígitos, uso único em até cinco minutos, cinco tentativas. Persistir só resumos dos tokens aleatórios por dispositivo. Implementar autenticação HTTP e eventos WS, reconexão e revogação imediata.

## Conectar o desktop e a página de pareamento

Na web da VPS, oferecer login e emissão de QR e código. Desktop aceita URL HTTPS confirmada e código ou QR. Tauri protege token no cofre do Windows e faz transporte autenticado direto à VPS. Ajustes › Dispositivos permite revogar. Tela 19-acesso-remoto.html.

## Critérios de aceite

- [ ] Banco vazio migra e reinicia sem duplicar registros. Testar isolamento e integridade referencial em Postgres.
- [ ] Imagem inicia no compose e só fica pronta após migrações.
- [ ] Repetir bootstrap não altera credenciais. Login inválido não revela existência da conta.
- [ ] Testes cobrem logout, origem inválida, limitação e impossibilidade de criar segundo dono.
- [ ] Testes de corrida, expiração, repetição e revogação invalidam HTTP e WS inclusive abertos.
- [ ] Dispositivos distintos podem ser listados e revogados isoladamente.
- [ ] Reabrir mantém pareamento sem expor token ao webview. Revogação volta à tela de conexão.
- [ ] Com VPS fora, a ADE permanece utilizável. Testar reconexão e troca de dispositivo.
