# ADR 0007: WhatsApp

- **Status:** aceito em 2026-12-11. Entra no M4.
- **Origem:** `docs/07` E8; desenho do doug-0001 a doug-0004.

## Decisão
- **Gateway:** WhatsMiau (SaaS), atrás da interface `WhatsAppGateway`, portada de `D/packages/adapters/src/whatsapp.ts`.
  - Operações: criar instância, conectar (QR ou código), status, desconectar, enviar texto e mídia, marcar como lido.
  - O Evolution Go pode virar uma segunda implementação sem mexer no motor.
  - A chave do WhatsMiau fica no Vault.
- **Número:** o seu número pessoal, pareado por QR. Risco aceito: API não oficial, com risco de ban.
- **Eventos:** webhook do WhatsMiau em `/webhooks/whatsapp/<token-secreto>`, pelo Funnel. O token é rotacionável.
  - O histórico é importado no pareamento.
  - Todas as mensagens ficam no nosso Postgres (`whatsapp_accounts`, `whatsapp_chats`, `whatsapp_messages`).
- **Falar com os bots:** na "conversa comigo mesmo" e em grupos só seus (você é o único membro humano), com o nome do bot. Os avisos e as aprovações também chegam ali, com resposta por texto ("aprovar", "negar").
- **Permissões por bot, por conversa ou grupo**, em 3 níveis:
  - `blocked` (padrão);
  - `draft`: lê e rascunha, e o envio pede aprovação em Decisões;
  - `auto`: responde sozinho.
  - Uma chave "padrão para conversas novas" por bot define o nível das conversas que chegarem depois.
- **Leitura em segundo plano** é permitida para bots com nível `draft` ou `auto` naquela conversa. Ela alimenta a memória do projeto do bot.
- **UI:** um tile "WhatsApp" em Ferramentas, com:
  - a lista de conversas e a conversa aberta;
  - o nível de cada bot por conversa;
  - os rascunhos esperando aprovação.
  - Não é um cliente completo para você conversar.
- **Testes obrigatórios:** a resolução de nível (bot × conversa × padrão) e o bloqueio de envio fora do escopo.
