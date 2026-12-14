# M2 · VPS e bots

Cada linha aponta para uma spec. As issues de uma linha seguem a ordem das seções de implementação. Cada issue corresponde a uma PR. [Contrato compartilhado](../../contracts/bots-rpc.md).

| Épico | Spec | Issues | Migrações Postgres |
|---|---|---|---|
| #59 | [Instalador e compose](01-instalador.md) | #153, #154, #155, #156 | — |
| #60 | [Conta e pareamento](02-servidor.md) | #157, #158, #159, #160 | 0001 |
| #61 | [Runner e isolamento](03-runner.md) | #161, #162, #163 | — |
| #62 | [Sessões, juízes e paralelismo](04-sessoes.md) | #164, #165, #166, #167 | 0002, 0003 |
| #63 | [Criação de bot e DM](05-dm.md) | #168, #169, #170 | 0004 |
| #64 | [Memória e aprendizado](06-memoria.md) | #171, #172 | 0005 |
| #65 | [Gateway e aprovações](07-aprovacoes.md) | #173, #174, #175, #176 | 0006, 0007 |
| #66 | [Vault e cache da ADE](08-vault.md) | #177, #178, #179, #180 | 0008 |
| #67 | [Deixe tudo pronto](09-onboarding.md) | #181, #182 | — |
| #68 | [PWA e Web Push](10-pwa.md) | #183, #184 | 0009 |
| #69 | [Deploy, backup e rollback](11-operacao.md) | #185, #186, #187 | — |
| #70 | [Uso, custo e auditoria](12-uso.md) | #188, #189 | 0010 |

## Ordem e dependências

- Começar pelo host, compose e ingresso em paralelo com arquivos separados. A integração #156 depende da conta #158 e da imagem #161. Testar o host e o compose isoladamente antes disso. A autenticação da tailnet e a guarda offline das chaves ficam com o dono.
- Seguir a ordem dos épicos para as demais entregas independentes. Antecipar o suporte de que outra entrega depende. A API com chave só se ativa com o Vault. A execução de ferramentas começa bloqueada e só é liberada depois dos testes do gateway. A auditoria nasce antes das aprovações e do Vault.
- Serializar alterações no lockfile, registro de migrações, traduções, roteador e avisos de licença. Reservas acima valem apenas para Postgres. Usar migrações aditivas compatíveis com a imagem anterior.
- Ao portar, registrar origem, versão e caminho em THIRD_PARTY_NOTICES.md. Consultar apenas as referências indicadas no mapa. Testar com credenciais sintéticas e provedores simulados. Não publicar identificadores da instalação.

## Decisões reversíveis

- Separar a porta pública de webhooks do Serve. Até existir um receptor autenticado, o ingresso público recusa todas as rotas. A administração do host e o acesso à chave ficam em serviços restritos fora dos containers.
- Começar com cinco minutos para parear, quinze para aprovar e duas sessões simultâneas por conversa. Manter esses limites configuráveis no servidor. O cartão de proposta fica na DM até a caixa de Decisões do M3.
- As telas 03 são referência visual. Pelo ADR 0004 a pasta pertence ao volume do bot e não há limite financeiro configurável. Toda tela segue ADR 0009, Solid, tokens, teclado, contraste AA, temas claro e escuro e traduções pt-BR e en.
- Só fechar o marco depois do teste integrado de instalação, pareamento, DM real isolada, memória, aprovações, Vault, push e restauração. Na publicação, verificar também o deploy da tag e o updater.
