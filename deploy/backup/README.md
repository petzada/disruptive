# Backup e restauração do Postgres

O bootstrap instala e ativa `disruptive-backup.timer` depois da subida do Compose. Ele roda às 04h em America/Sao_Paulo e recupera uma execução perdida ao voltar a ligar o host. O host usa os pacotes age e rclone do Ubuntu 24.04 (universe). Ao atualizar os pins, confira as versões disponíveis nas duas arquiteturas.

O serviço executa `pg_dump` no container `postgres` por socket local. Só o banco `disruptive` entra no arquivo. A chave mestra, os perfis, os repositórios e os volumes dos bots ficam fora. Guarde a cópia offline de `master.key` feita na instalação em local separado.

Em `/var/backups/disruptive` (0700), os dumps locais ficam **sem cifra age** e com modo 0600. O serviço lê todo o arquivo temporário com `pg_restore` antes de publicar por renomeação. O nome contém data UTC e SHA-256. A rotação descarta arquivos com hash divergente e conserva até sete válidos. O hash detecta corrupção acidental. O ensaio de restauração verifica se os dados podem ser usados.

## Configurar o R2

1. Em uma máquina de confiança fora da VPS, rode `umask 077`, `age-keygen -o identidade.age` e `age-keygen -y identidade.age > backup.age.pub`. Guarde a identidade privada offline. Copie **só** o arquivo público para `/etc/disruptive/backup.age.pub` na VPS, sob controle de root.
2. Crie um bucket e credenciais S3 restritas a esse bucket, com leitura e gravação de objetos. Configure o ciclo de vida no R2 conforme a retenção desejada. O script não remove objetos remotos.
3. Como root, com `umask 077`, grave `/etc/disruptive/secrets/backup-r2` em modo 0600 usando um editor privado. Use quatro linhas literais com finais LF, sem aspas, espaços extras ou nomes de variáveis. Na ordem, informe o ID hexadecimal da conta Cloudflare, o nome do bucket, o ID da chave de acesso S3 e o segredo S3. O endpoint padrão do R2 usa região `auto`. Nunca cole os valores no comando.
4. Confira com `sudo systemctl list-timers disruptive-backup.timer`. Para antecipar um backup, rode `sudo systemctl start disruptive-backup.service` e consulte `sudo journalctl -u disruptive-backup.service`.

Sem configuração ou com permissões inseguras, o envio fica pendente. Falha de cifra ou upload marca erro no serviço. Em ambos os casos a cópia local permanece. A execução seguinte gera e tenta enviar uma nova cópia. Não há reenvio automático das anteriores.

## Ensaiar fora da VPS

Em uma máquina isolada com Bash, Docker, age e espaço para o banco, baixe um objeto de origem confiável do R2 com um cliente autorizado. Mantenha o nome original. Use um diretório privado, sem outros dumps, e monte a mídia da identidade privada somente para leitura. Para um dump local, copie o arquivo para esse diretório e pule a decifragem.

```bash
set -euo pipefail
umask 077
object=(disruptive-*.dump.age)
dump=${object[0]%.age}
age -d -i /media/offline/identidade.age <"${object[0]}" >"$dump"
```

No mesmo terminal, valide o arquivo e restaure em um container novo, sem portas, rede externa ou volumes da instalação. O Docker escolhe o identificador e o volume descartável. O comando de restauração usa apenas esse identificador e o banco de ensaio.

```bash
set -euo pipefail
dump=(disruptive-*.dump)
[[ ${#dump[@]} == 1 && -f $dump ]]
hash=${dump##*-}
printf '%s  %s\n' "${hash%.dump}" "$dump" | sha256sum -c -
db=$(docker run -d --network none -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_USER=disruptive -e POSTGRES_DB=ensaio pgvector/pgvector:0.8.1-pg17)
trap 'docker rm -fv "$db" >/dev/null' EXIT
for attempt in {1..60}; do
  docker exec "$db" pg_isready -q -h localhost -U disruptive -d ensaio && break
  sleep 1
done
docker exec "$db" pg_isready -h localhost -U disruptive -d ensaio
docker exec -i "$db" pg_restore -U disruptive -d ensaio --exit-on-error \
  --single-transaction --no-owner --no-acl <"$dump"
docker exec "$db" psql -X -U disruptive -d ensaio -c '\dt'
```

Confira tabelas, contagens e uma amostra conhecida sem imprimir segredos. Encerre o shell para remover o container e o volume. Descarte a cópia decifrada e desmonte a mídia. A chave privada age abre o arquivo externo. A leitura de dados do Vault exigirá a cópia separada da chave mestra correspondente.

## Testes

- `bun test deploy/backup deploy/bootstrap deploy/host` cobre retenção, falhas, proteção de credenciais e reinstalação.
- Em Linux com Docker Compose v2, OpenSSL e age, rode `DISRUPTIVE_BACKUP_IT=1 bun test deploy/backup`. O ensaio usa dois Postgres descartáveis sem rede, R2 simulado e duas identidades age de teste. A primeira abre o objeto. A segunda simula a chave separada do Vault até o M2-08. O teste compara o segredo restaurado sem exibi-lo e confirma que uma tabela criada depois do dump continua só na origem.
