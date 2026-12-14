# Spec M2-09: Deixe tudo pronto

[Épico #67](https://github.com/petzada/disruptive/issues/67). ADRs 0002, 0005, 0009. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): Sem porte de UI. Telas 05-primeira-abertura.html, 08-agentes-contas.html e 16-conectores.html.

## Verificar conexões sem efeitos externos

Consultar estado do pareamento, Claude local e do container, API Anthropic opcional, GitHub e Cloudflare. Usar verificações de leitura, incluindo /user/tokens/verify para o token compatível. Diferenciar ausente, inválido, sem escopo e indisponível. OAuth do CI é confirmado pelo deploy.

## Exibir checklist vivo de conexões

Primeira abertura oferece só VPS e Claude e permite pular. Em Ajustes, explicar ganho e três passos por conexão do ADR 0005, com links de próximos passos. GitHub classic com repo, workflow e read:org, Cloudflare via Vault, Claude por dispositivo e Tailscale com instruções separadas para host e CI.

## Critérios de aceite

- [ ] Testes com provedores simulados não fazem chamadas pagas nem expõem valores.
- [ ] Revalidar após troca e revogação. Nunca solicitar auth key ou segredo de CI na UI.
- [ ] Estados e ações refletem os verificadores. Bot sugere a conexão ausente no cartão correto.
- [ ] Ignorar mantém ADE funcional. Testar retomada, dois idiomas e teclado.
