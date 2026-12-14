# Spec M2-03: Runner e isolamento

[Épico #61](https://github.com/petzada/disruptive/issues/61). ADRs 0002, 0004, 0006. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): A/packages/adapters/src/machine-protocol.ts, A/apps/server/runner, D/packages/adapters/src/sandbox-launcher.ts e D/packages/engine/src/net-guard.ts.

## Criar a imagem e o protocolo reduzido

Imagem sem root com Bun, git, Claude Code CLI, Gemini CLI, agent-browser e Chromium. Implementar cliente e schemas do canal interno de máquina. Somente comandos tipados de sessão e ferramentas autorizadas. Descartar VNC, desktop e instalação remota.

## Aplicar o proxy de saída

Portar também D/apps/server/src/server-browser/proxy.ts. Rede interna sem saída direta, inclusive DNS externo e UDP. Proxy valida destino HTTP e CONNECT, resolve todos os endereços e conecta só ao endereço validado. Bloquear loopback, privados, reservados, link-local, metadata e tailnet, inclusive IPv6 e IPv4 mapeado.

## Gerenciar containers e credenciais por bot

Launcher restrito no host aceita só imagem, volume e limites fixados. Um container por bot, 2,5 GB de RAM, 2 vCPU, volume próprio em /home/bot, sem privilégios. Vincular canal interno a credencial efêmera revogável por instância. Só liberar o runner com isolamento ativo.

## Critérios de aceite

- [ ] Testes de contrato e reconexão rejeitam versão, comando e identidade inválidos.
- [ ] Smoke da imagem verifica binários e usuário sem iniciar browser.
- [ ] Testes obrigatórios cobrem DNS misto, troca de endereço, redirecionamento, CONNECT e destino público permitido com fixtures.
- [ ] Integração em container comprova bloqueio direto e entre bots. Falha do proxy fecha a saída.
- [ ] Concorrência não duplica container. Parar e retomar preserva volume. Um bot não lê o outro.
- [ ] Testar revogação, reconciliação após queda, limites reais e falha segura sem proxy. Browser aguarda M4.
