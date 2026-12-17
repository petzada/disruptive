# Atualização da VPS

O `install.sh` instala o script e a unidade `disruptive-update@.service` no host.
A primeira versão instalada precisa incluir o controle de manutenção desta PR.
O bootstrap inicial pode usar imagens locais. Conserve essas imagens e suas referências
até a conclusão da troca. Não rode o instalador, faça limpeza de imagens ou altere
a configuração durante uma atualização.

## Publicação por tag

O [workflow de deploy](../../.github/workflows/deploy.yml) aceita push de `v*` em
`petzada/disruptive` e confere a ancestralidade em `main` antes de publicar. Proteja
a criação, alteração e exclusão dessas tags com um [ruleset](https://github.com/petzada/disruptive/settings/rules).
Use versões inéditas no formato do [release Windows](../../.github/README.md).
O instalador, as assinaturas do updater e o `latest.json` seguem no workflow separado.
As imagens são construídas para Linux x86_64, a arquitetura do runner de publicação.
São três, sempre nesta ordem (issue #344):

| Pacote | Dockerfile | O que é |
|---|---|---|
| `ghcr.io/petzada/disruptive-bots-server` | `apps/bots-server/Dockerfile` | API e gate |
| `ghcr.io/petzada/disruptive-runner` | `apps/runner/Dockerfile` | Imagem dos containers dos bots, usada pelo launcher |
| `ghcr.io/petzada/disruptive-bots-machine` | `deploy/launcher/Dockerfile` | Entrada de máquina. Leva também o binário do launcher do host, em `/opt/disruptive-launcher/disruptive-launcher` |

Os três pacotes são públicos (decisão do dono): a VPS baixa sem login. Um pacote novo
nasce privado no GHCR. Depois da primeira publicação de cada um, abra o pacote em
[Packages](https://github.com/petzada?tab=packages), entre em **Package settings** e
use **Change visibility** › **Public**. Faça isso com o `disruptive-bots-machine` na
primeira tag depois da #344, antes de repetir o job de deploy.

### Configuração do dono

1. Em [Access controls](https://login.tailscale.com/admin/acls/file), reserve
   `tag:ci` e `tag:server` a administradores em `tagOwners`. Só uma VPS visível
   ao CI deve ter `tag:server`. Remova permissões amplas ou sobrepostas, inclusive
   a regra inicial que permite tudo. Acrescente a seguinte entrada a `grants`:

   ```json
   { "src": ["tag:ci"], "dst": ["tag:server"], "ip": ["tcp:9467"] }
   ```

2. Crie um [cliente OAuth](https://login.tailscale.com/admin/settings/oauth) com
   escrita em **Auth Keys** (`auth_keys`) e apenas `tag:ci`. Cadastre
   `TS_OAUTH_CLIENT_ID` e `TS_OAUTH_SECRET` nos [secrets do Actions](https://github.com/petzada/disruptive/settings/secrets/actions).
   Sem ambos, o job de deploy falha antes de conectar. A publicação continua independente.
3. Instale o bootstrap atualizado antes do primeiro deploy. O socket
   `disruptive-trigger.socket` escuta TCP 9467 exclusivamente em `tailscale0`.
   Não abra a porta na interface pública, no Serve ou no Funnel. O cliente descobre
   o único servidor pela tag e usa seu IPv4 da tailnet. O serviço consulta
   `tailscale whois` com a origem real da conexão, exige `tag:ci`, valida a versão
   e executa somente `systemctl start disruptive-update@<versão>.service`.
   Responde apenas `ok` após sucesso. Não aceita shell, arquivos ou digests.
   Para desabilitar o acesso, use `sudo systemctl disable --now disruptive-trigger.socket`
   e remova a permissão na tailnet. O bootstrap reativa o socket na próxima instalação.
4. Só para pacotes privados (o padrão é público), autorize a leitura das três imagens na VPS. Como root,
   crie `/etc/disruptive/registry` com modo 0700 e use
   `docker --config /etc/disruptive/registry login ghcr.io -u USUARIO --password-stdin`
   com um token de leitura de pacotes fornecido pela entrada padrão. Proteja
   `config.json` com modo 0600. A unidade usa esse diretório por causa de `ProtectHome`.

### Da proposta à aprovação

Baixe o artefato `approval-<tag>` da execução correspondente no Actions. O arquivo
interno tem o nome da tag. Confira o commit, os três digests no resumo e o SQL
de cada acréscimo. O gerador compara os arquivos com a tag anterior `v[0-9]*` na
linha principal. Para o primeiro deploy, usa o commit `9158f28` da #186, que contém
o primeiro atualizador. Recusa remoções, edições e inserções fora de ordem.
O prefixo `additive` é uma proposta para revisão humana. Se a versão instalada
não for a base indicada, refaça a comparação no checkout da tag com
`bash deploy/update/manifest.sh COMMIT_INSTALADO sha256:DIGEST_SERVIDOR sha256:DIGEST_RUNNER sha256:DIGEST_ENTRADA`
e revise todo o intervalo. O host sempre compara com as imagens efetivas.

Transfira o arquivo revisado pela sua sessão administrativa segura. Como root,
no diretório que contém o arquivo, publique a aprovação local atomicamente:

```bash
set -eu
version=v2.0.0
dir=/etc/disruptive/approved
install -d -m 0700 "$dir"
tmp=$(mktemp "$dir/.approval.XXXXXXXX")
install -m 0600 "$version" "$tmp"
mv -T "$tmp" "$dir/$version"
```

Sem aprovação a primeira tentativa é recusada. Depois da revisão, repita **só**
o job de deploy na mesma execução. Repetir a publicação pode gerar novos digests.
Confira o estado ativo no host antes de tentar de novo se a conexão cair.
Retire aprovações antigas para impedir que outra chamada selecione uma versão
anterior. Na tag do marco confira também os três pacotes no GHCR, a saúde da
VPS, os instaladores Windows, as assinaturas `.sig` e o `latest.json` do Release.

## Aprovar e executar

O administrador cria `/etc/disruptive/approved` como root (0700). Para cada versão,
publique atomicamente ali um arquivo regular com o nome da versão, por exemplo
`v2.0.0`, root 0600, com finais de linha LF. A primeira linha identifica o servidor,
a segunda o runner e a terceira a entrada de máquina. Substitua cada marcador por
64 caracteres hexadecimais minúsculos.

```text
ghcr.io/petzada/disruptive-bots-server@sha256:<digest>
ghcr.io/petzada/disruptive-runner@sha256:<digest>
ghcr.io/petzada/disruptive-bots-machine@sha256:<digest>
additive <sha256 do SQL>  0012_exemplo.sql
```

Este é o formato 2 (issue #344). O formato 1, só com servidor e runner, nunca chegou
a ser usado na VPS e agora é recusado ("Imagens sem digest aprovado."), sem nenhum
efeito. Se houver um arquivo antigo em `/etc/disruptive/approved`, apague-o e gere a
proposta de novo pelo workflow ou pelo `manifest.sh` com os três digests.

Omita as linhas `additive` se não houver migrações. Para cada arquivo novo, em ordem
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
A unidade usa o Docker local como root, com sistema
de arquivos restrito. O socket do Docker continua equivalendo a acesso privilegiado.

O script obtém a trava e, antes de qualquer troca, confere o proxy de saída (issue #325)
e o launcher (issue #344):

- `/opt/disruptive/egress/compose.egress.yaml` e `EGRESS_PROXY_IMAGE` no `compose.env`;
- `/opt/disruptive/launcher/compose.launcher.yaml`, `BOTS_MACHINE_IMAGE` e
  `LAUNCHER_SOCKET_GID` no `compose.env`, `/etc/disruptive/launcher.env` com uma linha
  `LAUNCHER_RUNNER_IMAGE` e o binário `/usr/local/lib/disruptive/disruptive-launcher`.

Sem algum deles, a atualização para sem trocar nada: rode o `install.sh` de novo.
O `egress-proxy` sobe (ou continua) saudável no projeto `disruptive-egress`, sem baixar
imagem. A saúde inicial exige o launcher ativo e o servidor, o gate e a entrada de
máquina (`bots-machine`, no projeto `disruptive-egress`) saudáveis com as imagens do
`compose.env`.

Depois, baixa as três imagens e extrai o binário do launcher da imagem aprovada da
entrada (`docker run --pull never --network none`, só leitura). Verifica o histórico e
pausa admissões pelo socket Unix interno do servidor. O marcador `.paused` no volume
de logs sobrevive à recriação. Turnos aceitos antes da pausa podem terminar. Após 15
minutos ocupado, mantém os bots e tenta reabrir a fila. Com a fila vazia executa o
[backup](../backup/README.md). Só então troca, guardando as cópias anteriores:

- no `compose.env`, `BOTS_SERVER_IMAGE`, `RUNNER_IMAGE`, `BOTS_MACHINE_IMAGE` e `DISRUPTIVE_VERSION`;
- no `launcher.env`, `LAUNCHER_RUNNER_IMAGE`;
- o binário do launcher.

Reinicia o launcher, recria servidor e gate e por fim a entrada de máquina, cada um
com prazo de 120 segundos. Os containers dos bots não dependem do launcher: a entrada
nova os reconcilia com credenciais novas. O runner é uma imagem preparada para o
launcher. Se algo falhar, a reversão restaura os três arquivos e sobe o launcher, o
servidor, o gate e a entrada anteriores, com as imagens locais e os volumes existentes.
Nunca restaura o dump automaticamente.

## Diagnóstico e recuperação

Consulte `systemctl status disruptive-update@v2.0.0`. Em
`/var/lib/disruptive-update`, `active` registra a última versão saudável e os IDs
locais do servidor, do runner e da entrada de máquina, um por linha. `previous`,
`previous-launcher` e `previous-launcher-bin` guardam o `compose.env`, o `launcher.env`
e o binário do launcher de antes da troca. Se existir `pending`, o estado real pode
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
install -m 600 previous-launcher /etc/disruptive/launcher.env
install -m 755 previous-launcher-bin /usr/local/lib/disruptive/disruptive-launcher
systemctl restart disruptive-launcher
systemctl is-active --quiet disruptive-launcher
compose=(docker compose -p disruptive --project-directory /opt/disruptive
  --env-file /etc/disruptive/compose.env --env-file /etc/disruptive/secrets/firecrawl.env
  -f /opt/disruptive/compose.yaml -f /opt/disruptive/compose/gate.yaml)
machine=(docker compose -p disruptive-egress --project-directory /opt/disruptive
  --env-file /etc/disruptive/compose.env -f /opt/disruptive/egress/compose.egress.yaml
  -f /opt/disruptive/launcher/compose.launcher.yaml)
"${compose[@]}" up -d --no-deps --pull never --wait --wait-timeout 120 bots-server ingress-gate
"${machine[@]}" up -d --no-deps --pull never --wait --wait-timeout 120 bots-machine
"${compose[@]}" ps bots-server ingress-gate
"${machine[@]}" ps bots-machine
```

Só prossiga se os três estiverem saudáveis e os IDs corresponderem à configuração
restaurada. Na mesma sessão, libere a fila e confirme o retorno `open`:

```bash
"${compose[@]}" exec -T bots-server bun -e '
  const call = async path => (await fetch("http://localhost/"+path,{unix:"/tmp/disruptive-update.sock"})).text()
  if (await call("status") === "paused") await call("resume")
  console.log(await call("status"))'
```

Atualize `active` com a versão de `previous` e os três IDs conferidos caso estejam
desatualizados. Remova apenas `pending` depois da confirmação. Se houver falha,
preserve os arquivos para diagnóstico. Não use `down -v` nem sobrescreva o banco.
