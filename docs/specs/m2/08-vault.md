# Spec M2-08: Vault e cache da ADE

[Épico #66](https://github.com/petzada/disruptive/issues/66). ADRs 0001, 0003, 0005. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): A/packages/engine/src/crypto.ts, vault/seal.ts, credentials.ts e A/packages/adapters/src/secret-box.ts. Tela 06-cofre.html.

## Cifrar segredos fora dos containers

Serviço mínimo do host com acesso restrito à master.key por arquivo e interface local limitada via socket Unix. Derivar chave por propósito com HKDF-SHA-256. AES-256-GCM com nonce aleatório novo a cada escrita, id como dado associado, formato versionado. Migração 0008 para metadados e conteúdo cifrado.

## Aplicar listas de acesso e auditoria de uso

Tipos github_token, api_key, oauth, env_bundle e custom. Concessões explícitas por bot, projeto, todos os bots ou ADE. Conferir identidade, projeto ativo e finalidade a cada uso. Injetar no processo autorizado ou usar no proxy. Masters de GitHub e Cloudflare ficam fora do runner.

## Implementar cofre e cartão de chave

Tela 06 lista nome, tipo, quem usa e ações de trocar, revogar e remover com confirmação. Cartão permite escolher chave existente ou colar uma nova e definir escopo mínimo. Limpar valor após envio sem persisti-lo no estado compartilhado.

## Integrar cache nativo e GitHub da ADE

Cliente nativo busca somente concessões ADE, mantém segredo em memória e cifra arquivo local com chave no Credential Manager. Offline por até sete dias desde a última renovação online. Limpar ao revogar, desparear ou receber negativa. GitHub prefere Vault, depois GH_TOKEN e gh auth token quando não configurado.

## Critérios de aceite

- [ ] Testes obrigatórios cobrem ida e volta, chave incorreta, troca de id, adulteração e ausência da chave.
- [ ] Sem chave, falhar fechado sem regenerar. Apenas o serviço do host abre o arquivo.
- [ ] Testar matriz de acesso, rotação e revogação. Toda leitura e injeção gera auditoria sem valor.
- [ ] API comum devolve apenas metadados. Erros e logs passam por testes com segredo sentinela.
- [ ] Testar escopo inicial restrito, erro de gravação e confirmação de ampliação.
- [ ] Nenhum valor em histórico, eventos, armazenamento do webview ou retorno de listagem.
- [ ] Testar expiração exata, arquivo adulterado, segredo grande, revogação e precedência.
- [ ] Nenhum valor volta ao webview ou ao agente. Registrar usos offline para sincronização auditável.
