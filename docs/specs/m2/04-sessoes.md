# Spec M2-04: Sessões, juízes e paralelismo

[Épico #62](https://github.com/petzada/disruptive/issues/62). ADRs 0004, 0005. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): D/packages/engine/src/cli-session, conversation-sessions.ts, parallel-work.ts, steering.ts e A/packages/engine/src/judge.ts, continuation.ts, follow-through.ts.

## Manter sessões Claude no runner

Claude Code por assinatura com login por dispositivo dentro do container. CLI conduz o loop. Persistir referência de sessão por bot, projeto e conversa na migração 0002. Prefixo estável de instruções, histórico incremental e retomada. Bloquear ferramentas até a política de M2-07 estar ligada.

## Integrar cérebros por API e ACP

Adaptadores para API configurável e Gemini ou outra CLI via ACP. Mesmas regras de isolamento, autorização, cancelamento e uso. Chave via M2-08. Só usar reserva configurada e autorizada, nunca trocar para API paga implicitamente.

## Ligar os três juízes

Avaliar continuidade, pergunta e redação em cada conclusão. Pergunta aguarda o dono, redação não envia conteúdo e continuidade respeita interrupção. Limitar a duas continuações automáticas por pedido antes de pedir orientação.

## Ordenar fila e trabalho paralelo

Fila persistente FIFO por conversa com deduplicação e migração 0003. Novo pedido independente abre sessão irmã apenas após mais de 60 s de trabalho e uma ferramenta chamada. Correção ou resposta permanece na sessão alvo. Limite inicial de duas sessões por conversa.

## Critérios de aceite

- [ ] Adaptador simulado cobre login ausente, streaming, interrupção, queda e retomada sem duplicar efeito.
- [ ] Trocar projeto nunca reaproveita histórico ou credenciais indevidas.
- [ ] Testes por adaptador cobrem erro, cancelamento, uso e credencial ausente.
- [ ] Modelo indisponível indica ação necessária sem perder conversa ou executar ferramenta.
- [ ] Fixtures exercitam os três juízes, falha e limite sem loop infinito.
- [ ] Nenhum juiz autoriza ferramenta ou contorna aprovação.
- [ ] Relógio simulado cobre 60 s exatos, acima disso, com e sem ferramenta, fila cheia de trabalho e reinício.
- [ ] Eventos, parada e resultados permanecem correlacionados ao pedido certo.
