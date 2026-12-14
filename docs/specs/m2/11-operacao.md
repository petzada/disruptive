# Spec M2-11: Deploy, backup e rollback

[Épico #69](https://github.com/petzada/disruptive/issues/69). ADRs 0002, 0008. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): D/deploy/backup/backup.sh, D/deploy/update/doug-update.sh e D/packages/engine/src/server-update.ts.

## Automatizar backup e ensaiar restauração

Agendar pg_dump às 04h em America/Sao_Paulo. Arquivo temporário restrito e publicação atômica. Reter sete cópias locais válidas e enviar cópia cifrada com age ao R2. Só chave pública age na VPS. Excluir master.key, perfis e repositórios. Documentar restauração em banco isolado.

## Atualizar imagens com reversão automática

Atualizador exclusivo no host bloqueia novas tarefas e aguarda ociosidade até 15 min. Se ocupado, aborta sem interromper bot. Fazer dump antes da troca. Aceitar só imagens aprovadas por digest e migrações retrocompatíveis. Após 2 min sem saúde restaurar imagens anteriores sem sobrescrever dados.

## Publicar no GHCR e acionar deploy por tag

Action em tags v* de main com permissões mínimas, imagens do servidor e runner por digest. Entrar na tailnet com TS_OAUTH_CLIENT_ID e TS_OAUTH_SECRET e tag:ci. Chamar só o atualizador autorizado. Manter release Windows e updater. Sem dados da rede nos logs públicos.

## Critérios de aceite

- [ ] Testar falha de upload, rotação e restauração com chaves de teste sem tocar no banco ativo.
- [ ] Verificar integridade e leitura de segredo sintético após restaurar com cópia separada da chave.
- [ ] Testar sucesso, concorrência, timeout, dump falho, saúde ruim e falha do rollback.
- [ ] Reabrir fila só com versão saudável. Registrar versão ativa e instruções de recuperação.
- [ ] Validar workflow e simular deploy com destino isolado. PR de fork não recebe secrets.
- [ ] Na tag do marco conferir imagens, deploy, instalador, assinatura e latest.json.
