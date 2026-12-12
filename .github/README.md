# `.github`

Configuração do GitHub do disruptive:

- `workflows/ci.yml`: CI de PR (typecheck, lint, testes e build em Ubuntu e Windows).
- `workflows/release.yml`: release por tag `v*` (instalador Windows e updater). Ver [Release](#release).
- `pull_request_template.md`: modelo de PR.
- `ISSUE_TEMPLATE/`: modelos de issue (tarefa e bug). Issues em branco estão desligadas.

## Proteção da `main`

A proteção é configurada à mão, em **Settings › Branches** (ou **Settings › Rules › Rulesets**). Checklist:

- [ ] Regra para a branch `main`.
- [ ] PR obrigatória antes do merge (sem push direto).
- [ ] Status checks obrigatórios: `check (ubuntu-latest)` e `check (windows-latest)`.
- [ ] Branch atualizada com a `main` antes do merge.
- [ ] Sem force-push.
- [ ] Sem deleção da branch.
- [ ] Em **Settings › General › Pull Requests**: só **squash merge** habilitado.
- [ ] Em **Settings › General › Pull Requests**: **apagar a branch automaticamente** após o merge.

> **Observação:** o repositório é privado no plano gratuito, e o GitHub só permite proteger branches (ou usar rulesets) em repositório privado com GitHub Pro ou Team, ou tornando o repositório público. Até lá, a regra é seguida por processo: toda mudança entra por PR com o CI verde, sem push direto nem force-push na `main`. Os ajustes de squash merge e de apagar a branch após o merge funcionam no plano gratuito e já podem ser ligados.

## Release

Spec: [`docs/specs/m0/fundacao.md`](../docs/specs/m0/fundacao.md), E0.3 › 0.3.3. ADR: [0008](../docs/adr/0008-operacao.md).

### Como publicar

```sh
git switch main && git pull
git tag v0.0.1
git push origin v0.0.1
```

A tag `vX.Y.Z` dispara o `release.yml` no `windows-latest`:

1. `bun install --frozen-lockfile`, com cache do Bun e do Rust (`Swatinem/rust-cache`).
2. `bun scripts/release-version.ts <tag>` grava a versão da tag em `apps/desktop/src-tauri/tauri.conf.json` e `apps/desktop/package.json` (só no runner, sem commit). A tag precisa ser `vMAJOR.MINOR.PATCH` (pré-release só numérico, como `v0.1.0-1`), porque o `.msi` não aceita outra coisa. Uma tag fora do formato falha aqui, antes do build.
3. `tauri build`: o `beforeBuildCommand` compila o ade-server (sidecar) e a web, e saem o `.msi` e o `-setup.exe` (NSIS), com o `disruptive-ade.exe` dentro.
4. Com a chave do updater (secret `TAURI_SIGNING_PRIVATE_KEY` e variável `TAURI_UPDATER_PUBKEY`): o build liga `createUpdaterArtifacts` e injeta `plugins.updater` (pubkey e endpoint) por `--config` (o bundler do Tauri recusa `createUpdaterArtifacts` sem `plugins.updater`), e saem as assinaturas `.sig`. Com o secret `UPDATER_GITHUB_TOKEN`, o passo do `tauri build` recebe `DISRUPTIVE_UPDATER_TOKEN` e o Rust o embute no binário (ver [Token de leitura do updater](#token-de-leitura-do-updater-uma-vez-pelo-dono)); sem ele, o run segue e avisa no resumo ("Updater sem token"). Sem a chave (ou sem a variável): o run segue, publica só os instaladores e avisa no resumo ("Updater desligado").
5. Publica os instaladores (e as `.sig`) num GitHub Release da tag (`gh release create`; num re-run, `gh release upload --clobber`). Com o updater, o release nasce como rascunho; depois do upload, `bun scripts/updater-manifest.ts --assets` monta o `latest.json` com a URL da API de cada asset (`https://api.github.com/repos/<repo>/releases/assets/<id>`, com os ids lidos por `gh api`), sobe o `latest.json` e só então publica o release. Uma tag com pré-release vira um release marcado como pré-release.

O instalador não tem assinatura de código (ADR 0008): o SmartScreen avisa na primeira execução ("Mais informações › Executar assim mesmo").

A versão base no repositório é `0.0.1`. Não é preciso mudá-la a cada release: quem manda é a tag.

### Chave do updater (uma vez, pelo dono)

A chave assina os instaladores para o updater do Tauri. **Guarde a privada e a senha no gerenciador de senhas**: sem elas, os apps já instalados não aceitam nenhuma atualização nova.

1. Gere o par de chaves, fora do repositório:
   ```sh
   cd apps/desktop
   bun tauri signer generate -w ~/.tauri/disruptive.key
   ```
   Ele pede uma senha. Saem `~/.tauri/disruptive.key` (privada) e `~/.tauri/disruptive.key.pub` (pública).
2. Crie os dois secrets e a variável do repositório (**Settings › Secrets and variables › Actions**, abas *Secrets* e *Variables*), ou pelo `gh`:
   ```sh
   gh secret set TAURI_SIGNING_PRIVATE_KEY -R petzada/disruptive < ~/.tauri/disruptive.key
   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R petzada/disruptive   # cola a senha
   gh variable set TAURI_UPDATER_PUBKEY -R petzada/disruptive < ~/.tauri/disruptive.key.pub
   ```
   A pública não é segredo, por isso vai como variável. A partir da próxima tag, o release sai com `.sig` e `latest.json`.
3. A chave **pública** entra no app na 1.8.3 (updater no app, `docs/specs/m1/08-primeira-abertura-ajustes.md`), em `apps/desktop/src-tauri/tauri.conf.json`, junto com o registro do `tauri-plugin-updater` no Rust e a permissão `updater:default`:
   ```json
   "plugins": {
     "updater": {
       "pubkey": "<conteúdo de ~/.tauri/disruptive.key.pub>",
       "endpoints": ["https://github.com/petzada/disruptive/releases/latest/download/latest.json"]
     }
   }
   ```
   Ela não entra agora porque o plugin exige a `pubkey` na configuração e a chave ainda não existe. Até lá, o CI a injeta só no build do release, a partir da variável `TAURI_UPDATER_PUBKEY`. Quando ela estiver no `tauri.conf.json`, a variável continua valendo (o `--config` sobrepõe com o mesmo valor).

### Token de leitura do updater (uma vez, pelo dono)

Enquanto o repositório for privado, o endpoint público do `latest.json` e as URLs dos instaladores respondem 404 sem autenticação. O app leva um token de leitura (ADR 0008, #139): o Rust consulta `GET /repos/<repo>/releases/latest` com ele, lê o `latest.json` pela API do asset e baixa o instalador pelo mesmo caminho. A API redireciona o download para outro host, e o `reqwest` tira o `Authorization` nesse redirect: o token só vai ao `api.github.com`. O token nunca passa pelo JS da web, por log ou por comando.

1. Crie um **fine-grained personal access token** em **Settings › Developer settings › Personal access tokens › Fine-grained tokens › Generate new token**:
   - **Resource owner:** `petzada`;
   - **Repository access:** *Only select repositories* › `disruptive` (só ele);
   - **Permissions › Repository permissions › Contents:** *Read-only* (o *Metadata: Read-only* vem junto, obrigatório). Nada além disso;
   - **Expiration:** a mais longa que der (ou sem expiração). Quando ele expirar, os apps instalados param de achar atualização até alguém instalar à mão uma versão com o token novo.
2. Grave o token como secret do repositório:
   ```sh
   gh secret set UPDATER_GITHUB_TOKEN -R petzada/disruptive   # cola o token
   ```
   A partir da próxima tag, o instalador sai com o token embutido.

> **Atenção:** o token fica **dentro do instalador**. Qualquer pessoa com o instalador consegue extraí-lo do binário. Por isso ele é só de leitura e só deste repositório: no pior caso, dá para ler o código e os releases. Se ele vazar para quem não devia, revogue-o no GitHub, crie outro e publique uma versão nova (os apps com o token revogado não acham mais atualização e precisam da versão nova instalada à mão).

Para testar localmente, compile com uma variável de ambiente (nunca com um token real em log ou em commit): `DISRUPTIVE_UPDATER_TOKEN=ghp_fake bun run tauri build --debug --no-bundle`. Opcional: `DISRUPTIVE_UPDATER_REPO=dono/repo` troca o repositório (padrão `petzada/disruptive`). Se o repositório ficar público, basta apagar o secret: sem token, o app volta ao endpoint público.

### Como testar o instalador

Num Windows limpo (uma VM, ou o **Windows Sandbox**):

1. Baixe o `disruptive_<versão>_x64-setup.exe` do release.
2. Rode. O SmartScreen avisa: **Mais informações › Executar assim mesmo**.
3. Instale (por usuário, sem pedir administrador) e abra pelo menu Iniciar. A janela abre, e o `disruptive-ade.exe` aparece no Gerenciador de Tarefas como filho do `disruptive.exe`.
4. Repita com o `.msi` (este pede administrador).
