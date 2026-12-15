# Atualização da VPS

O `install.sh` instala o script e a unidade `disruptive-update@.service` no host.
A primeira versão instalada precisa incluir o controle de manutenção desta PR.
O bootstrap inicial pode usar imagens locais. Conserve essas imagens e suas referências
até a conclusão da troca. Não rode o instalador, faça limpeza de imagens ou altere
a configuração durante uma atualização.

## Aprovar e executar

O administrador cria `/etc/disruptive/approved` como root (0700). Para cada versão,
publique atomicamente ali um arquivo regular com o nome da versão, por exemplo
`v2.0.0`, root 0600, com finais de linha LF. A primeira linha identifica o servidor,
a segunda o runner. Substitua cada marcador por 64 caracteres hexadecimais minúsculos.

```text
ghcr.io/petzada/disruptive-bots-server@sha256:<digest>
ghcr.io/petzada/disruptive-runner@sha256:<digest>
additive <sha256 do SQL>  0012_exemplo.sql
```

Omita a terceira linha se não houver migrações. Para cada arquivo novo, em ordem
lexicográfica, inclua `additive ` seguido da saída de `sha256sum` no diretório
`/app/migrations` da imagem (dois espaços antes do nome). Antes de assinar essa
aprovação local, revise a procedência dos digests e o SQL exato. Só aprove acréscimos
que preservem leituras e escritas da versão anterior, inclusive após reversão.
Em dúvida, recuse. A análise semântica cabe ao revisor. O script confere que a imagem
contém exatamente o histórico anterior mais os arquivos revisados. Remoção, edição,
inserção fora de ordem ou hash desconhecido impedem a troca.

Execute `sudo systemctl start disruptive-update@v2.0.0.service`. O argumento só
seleciona uma aprovação existente. Reserve ao disparador de deploy apenas essa
operação, sem escrita nas aprovações, acesso ao Docker ou shell privilegiado.
A integração por tag é da #187. A unidade usa o Docker local como root, com sistema
de arquivos restrito. O socket do Docker continua equivalendo a acesso privilegiado.

O script obtém a trava, baixa as imagens, verifica o histórico e pausa admissões
pelo socket Unix interno do servidor. O marcador `.paused` no volume de logs
sobrevive à recriação. Turnos aceitos antes da pausa podem terminar. Após 15 minutos
ocupado, mantém os bots e tenta reabrir a fila. Com a fila vazia executa o
[backup](../backup/README.md). Só então troca a configuração do Compose e, quando
instalado, do launcher. Recria apenas servidor e gate, com prazo de 120 segundos.
O runner é uma imagem preparada para o launcher. A reversão reutiliza as imagens
locais e os volumes existentes. Nunca restaura o dump automaticamente.

## Diagnóstico e recuperação

Consulte `systemctl status disruptive-update@v2.0.0`. Em
`/var/lib/disruptive-update`, `active` registra a última versão saudável e os IDs
locais do servidor e runner, um por linha. Se existir `pending`, o estado real pode
divergir. Outra tentativa será recusada até a recuperação.

- Código 1 indica recusa, falha antes da troca ou reversão concluída. Confira o journal.
- Código 2 indica versão inválida. Código 3 indica trava ocupada.
- Código 4 indica reversão incompleta. Código 5 indica que a liberação não foi confirmada.

Para 4, 5 ou interrupção, confirme que nenhuma atualização está rodando. Como root,
confira os IDs locais em `active` e as imagens em `previous`. Se necessário, recupere
as imagens originais de fonte confiável. Não use uma tag que passou a apontar para outro ID.
Para voltar à configuração anterior, execute no host padrão do bootstrap:

```bash
set -e
cd /var/lib/disruptive-update
install -m 600 previous /etc/disruptive/compose.env
if test -f /etc/disruptive/launcher.env; then
  install -m 600 previous-launcher /etc/disruptive/launcher.env
  systemctl restart disruptive-launcher
  systemctl is-active --quiet disruptive-launcher
fi
compose=(docker compose -p disruptive --project-directory /opt/disruptive
  --env-file /etc/disruptive/compose.env --env-file /etc/disruptive/secrets/firecrawl.env
  -f /opt/disruptive/compose.yaml -f /opt/disruptive/compose/gate.yaml)
"${compose[@]}" up -d --no-deps --pull never --wait --wait-timeout 120 bots-server ingress-gate
"${compose[@]}" ps bots-server ingress-gate
```

Só prossiga se ambos estiverem saudáveis e os IDs corresponderem à configuração
restaurada. Na mesma sessão, libere a fila e confirme o retorno `open`:

```bash
"${compose[@]}" exec -T bots-server bun -e '
  const call = async path => (await fetch("http://localhost/"+path,{unix:"/tmp/disruptive-update.sock"})).text()
  if (await call("status") === "paused") await call("resume")
  console.log(await call("status"))'
```

Atualize `active` com a versão de `previous` e os dois IDs conferidos caso estejam
desatualizados. Remova apenas `pending` depois da confirmação. Se houver falha,
preserve os arquivos para diagnóstico. Não use `down -v` nem sobrescreva o banco.
