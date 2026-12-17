# Próximos passos: o que falta e quem faz

Estado em 14/12/2026. Atualize este arquivo quando um passo for feito.

**Feito em 14/12:** o repositório ficou **público** (o histórico foi varrido antes: só tokens falsos de teste). O dono não quer proteção na `main` por enquanto. A VPS Contabo foi **reinstalada** (passo 6 feito):
- **Sistema:** Ubuntu 24.04 LTS, com 8 vCPU, 23 GB de RAM e 145 GB de disco.
- **Acesso:** `ubuntu@<IP público da Contabo>`, só com a chave ed25519 deste PC (agente SSH do Windows) e com sudo sem senha. Login por senha e login de root estão desligados.
- **Ainda falta:** Tailscale, firewall e endurecimento. Isso fica com o instalador da #59.
- **O CI das outras orgs saiu dela antes do reset:** foi para o GitHub-hosted, e o job `receita` do garimpo foi para a VM Oracle em SP. Os detalhes estão em `marct-tecnologia/vps`.

**Feito antes:** passo 2 (o token `UPDATER_GITHUB_TOKEN` existe). A **v0.1.3** saiu com ele: instaladores assinados e um `latest.json` que aponta para a API dos assets. Instale a v0.1.3 à mão uma vez, pelo seu navegador e fora do app do Claude ([release](https://github.com/petzada/disruptive/releases/tag/v0.1.3)). As versões seguintes chegam sozinhas.

## Onde estamos

| Marco | Estado |
|---|---|
| **M0. Fundação** | Pronto. 23 issues fechadas. |
| **M1. ADE de dogfood** | Pronto. 40 issues fechadas, mais as correções #139 a #147. O disruptive já abriu sozinho uma PR no próprio repositório (#146). |
| **M2. VPS e bots** | [12 specs e contrato](specs/m2/README.md), 37 issues filhas (#153 a #189) nos épicos #59 a #70. |
| **M3. Ponte e rotinas** | 8 épicos (#71 a #78), sem spec detalhada. |
| **M4. Integrações** | 8 épicos (#79 a #86), sem spec detalhada. |
| **M5. Navegador e provedores** | 5 épicos (#87 a #91), sem spec detalhada. |

- **Versões publicadas:** v0.0.1 a v0.1.3 nos [Releases](https://github.com/petzada/disruptive/releases).
- **No repositório:** nenhuma PR aberta.
- **Secrets e variáveis do repositório:** já existem `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` e `TAURI_UPDATER_PUBKEY`. Também existe `UPDATER_GITHUB_TOKEN`.

## Parte 1. O que você faz agora, em ordem

### 0. Reinstalar o app você mesmo (5 min)
A v0.1.2 que está neste PC foi instalada e aberta por dentro do app do Claude. No Windows, isso pode guardar o app, o banco e as worktrees numa pasta virtual que só o Claude vê. Um sinal disso: o git registrou a worktree em `...\Packages\Claude_...\LocalCache\Local\disruptive\...`. É provável que isso também cause a falha do `bun install` no setup.

1. Feche o disruptive: ícone da bandeja › **Sair**.
2. Baixe `disruptive_0.1.2_x64-setup.exe` no [release v0.1.2](https://github.com/petzada/disruptive/releases/tag/v0.1.2) pelo seu navegador.
3. Rode o instalador e abra o app pelo menu Iniciar.
4. Se o projeto `Reinvent` não aparecer, adicione de novo por **Abrir pasta**.

### 1. Guardar a chave do updater (5 min)
A chave privada e a senha estão em `C:\Users\Marcio\.tauri\`:
- `disruptive.key`
- `disruptive.key.password`
- `disruptive.key.pub`

1. Copie os três arquivos para o seu gerenciador de senhas (como anexo ou nota segura).
2. Sem eles, os apps já instalados nunca mais aceitam uma atualização.
3. Depois de guardar, pode apagar a pasta, se quiser. Os secrets do repositório já têm a chave.

### 2. Criar o token de leitura do updater (5 min)
Enquanto o repositório for privado, o app só acha atualizações com este token.

1. Abra [Fine-grained tokens › Generate new token](https://github.com/settings/personal-access-tokens/new).
2. Preencha:
   - **Token name:** `disruptive-updater`;
   - **Expiration:** a mais longa que aceitar;
   - **Resource owner:** `petzada`;
   - **Repository access:** *Only select repositories* › `disruptive`;
   - **Permissions › Repository › Contents:** *Read-only*. Nenhuma outra permissão.
3. Gere o token, copie e rode no terminal (ele pede o valor):
   ```powershell
   gh secret set UPDATER_GITHUB_TOKEN -R petzada/disruptive
   ```
4. Me avise. Eu publico a v0.1.3. A partir dela, o app se atualiza sozinho. Você instala a v0.1.3 à mão uma última vez, porque a v0.1.2 foi gerada sem o token.

O token vai dentro do instalador, e qualquer um com o instalador pode extraí-lo. Por isso ele é só de leitura e só deste repositório.

### 3. Testar a correção do setup na v0.1.2 (10 min)
Faça este passo depois do passo 0, com o app aberto pelo menu Iniciar.

1. No app, crie uma **Nova thread** no projeto `Reinvent`.
2. Veja se o bloco do setup aparece na conversa e se o `bun install` passa.
3. Se falhar, me avise: o log em `%LOCALAPPDATA%\disruptive\logs` agora grava o comando completo, e com isso eu acho a causa.

### 4. Decidir a proteção da `main` (2 min)
A regra "só entra por PR com CI verde" (ADR 0008) não pode ser ligada num repositório privado no plano grátis. Escolha uma opção:
- **GitHub Pro** (US$ 4/mês, veja os [planos](https://github.com/pricing)). Depois de assinar, me avise e eu configuro a regra pelo `gh`.
- **Deixar como está** até o repositório ficar público. Hoje eu confiro o CI antes de cada merge.

### 5. Chave da API da Anthropic (opcional, 3 min)
- **Para que serve:** compactar a conversa com o Haiku pela API, mais rápido e barato que o fallback pelo próprio Claude Code. Os bots vão usá-la a partir do M2.
- **Onde criar:** [platform.claude.com › API keys](https://platform.claude.com/keys/api-keys).
- **Onde colar:** no app, em **Ajustes › Chaves**. Ela vai para o cofre do Windows e nunca para o repositório.

## Parte 2. O que você prepara antes do M2 (bots na VPS)

O M2 instala os bots na VPS Contabo `agentes`. O ADR 0002 descreve a arquitetura e os ADRs 0005 e 0008 descrevem as contas e o deploy. Faça os passos 6 a 9 antes de eu começar o M2. Os passos 10 e 11 podem esperar.

### 6. Autorizar o reset da VPS
- O ADR 0008 diz que a Contabo `agentes` só é zerada com a sua confirmação explícita.
- Antes de autorizar, salve o que quiser manter dela.
- O painel fica em [my.contabo.com](https://my.contabo.com).
- **Você me diz:** "pode resetar a VPS agentes".

### 7. Tailscale (15 min)
O bots-server só aceita conexões pela sua tailnet, e o deploy entra nela por uma GitHub Action.

1. Crie a conta ou entre no [console do Tailscale](https://login.tailscale.com/admin).
2. Instale o Tailscale no PC: [download para Windows](https://tailscale.com/download/windows).
3. Em [Access controls](https://login.tailscale.com/admin/acls/file), declare as tags `tag:server` e `tag:ci` em `tagOwners`. Se preferir, eu escrevo o trecho e você cola.
4. Crie uma **auth key** *reusable*, com a tag `tag:server`, em [Settings › Keys](https://login.tailscale.com/admin/settings/keys). Ela é usada pelo instalador da VPS. Veja o [guia de auth keys](https://tailscale.com/kb/1085/auth-keys).
5. Crie um **OAuth client** com escopo de escrita em devices e a tag `tag:ci`, em [Settings › OAuth clients](https://login.tailscale.com/admin/settings/oauth). Ele é usado pela Action de deploy. Veja o [guia de OAuth clients](https://tailscale.com/kb/1215/oauth-clients).
6. Grave o client como secrets do repositório. Os nomes finais saem na spec do M2. A proposta é esta:
   ```powershell
   gh secret set TS_OAUTH_CLIENT_ID -R petzada/disruptive
   gh secret set TS_OAUTH_SECRET -R petzada/disruptive
   ```
7. A auth key da VPS **não** vai para o GitHub. Ela é colada na hora de rodar o instalador.

### 8. Cloudflare: backup no R2 e token master (15 min)
1. Crie a conta ou entre no [painel da Cloudflare](https://dash.cloudflare.com).
2. Ative o **R2** e crie um bucket `disruptive-backups`. Veja a [documentação do R2](https://developers.cloudflare.com/r2/).
3. Crie um **token de API do R2** com leitura e escrita só nesse bucket. O backup diário da VPS usa esse token.
4. Crie o **token master** da conta em [API Tokens](https://dash.cloudflare.com/profile/api-tokens). Ele dá aos bots acesso a deploy, DNS, Workers e R2. Ele só é colado no onboarding do M2, que o guarda no Vault, então guarde no gerenciador de senhas até lá.

### 9. Token master do GitHub para os bots (3 min, no onboarding do M2)
- Os bots clonam e abrem PR com ele, pelo proxy de git. Ele nunca entra no container.
- Use o link pré-preenchido do [token classic com `repo`, `workflow` e `read:org`](https://github.com/settings/tokens/new?scopes=repo,workflow,read:org&description=disruptive).
- Só crie quando o onboarding do M2 pedir, porque ele é colado direto no Vault.

### 10. No dia da instalação da VPS
- Guarde **offline** a cópia da `master.key` que o instalador mostrar, por exemplo impressa ou num pendrive. Sem ela, o Vault não abre depois de uma restauração.
- Crie também o par de chaves `age` que criptografa o backup, e guarde a chave privada junto com a `master.key`.
- Rode o `install.sh` de novo depois da #325. Ele passa a construir e subir o proxy de saída (`egress-proxy`, projeto `disruptive-egress`) antes do Firecrawl. Se o proxy foi posto de pé à mão pelo passo do launcher, remova-o antes, como o instalador indica. Sem isso, o atualizador recusa o próximo deploy. A validação na VPS (Firecrawl lendo uma página pública pelo proxy) fica para o próximo deploy.
- Rode o `install.sh` de novo depois da #344. Ele passa a instalar o launcher dos bots no host (`disruptive-launcher.service`, depois do Vault e do proxy de saída) e a subir a entrada de máquina (`bots-machine`, projeto `disruptive-egress`). Sem isso nenhum bot roda, e o atualizador recusa o próximo deploy. O deploy por tag publica três imagens no GHCR (`bots-server`, `runner` e `bots-machine`), e a aprovação local passa a ter três linhas ([README do atualizador](../deploy/update/README.md#aprovar-e-executar)). Deixe os três pacotes **públicos** em *Package settings*: a VPS baixa sem login. O `disruptive-bots-machine` nasce privado na primeira tag.

### 11. Sentry (opcional)
- O ADR 0008 prevê dois projetos no [Sentry](https://sentry.io/signup/): um para o desktop e a web, outro para os servidores.
- Ainda não há código de Sentry no app.
- Se quiser, crie os projetos e me passe os DSNs como secrets na hora de ligar.

## Parte 3. Até concluir o projeto

### O caminho
1. **Fechar a distribuição do M1:** passos 1 a 4 e a v0.1.3 com atualização automática.
2. **Detalhar o M2:**
   - specs e backlog publicados;
   - decisões reversíveis ficam documentadas nas specs;
   - as telas novas seguem o `DESIGN.md`.
3. **Implementar o M2,** nesta ordem:
   1. instalador e compose (#59);
   2. bots-server (#60);
   3. runner (#61);
   4. bot como sessão de CLI (#62);
   5. DM com o bot (#63);
   6. memória (#64);
   7. aprovações (#65);
   8. Vault (#66);
   9. onboarding (#67);
   10. PWA (#68);
   11. deploy (#69);
   12. custo e auditoria (#70).

   Aqui entram os passos 6 a 10.
4. **M3, ponte entre a ADE e os bots:** proxy de git, passar caso, rotinas, quadro, Decisões, ⌘K. Não pede conta nova.
5. **M4, integrações.** Pede contas novas na hora:
   - WhatsMiau (WhatsApp);
   - uma caixa de e-mail com IMAP e SMTP;
   - Firecrawl self-host, que fica na VPS e não pede conta.
6. **M5, navegador e provedores:**
   - extensão no Brave;
   - preview;
   - Codex, que pede assinatura ou chave da OpenAI;
   - Gemini e Grok, que pedem chaves;
   - API direta.
7. **Abrir o repositório,** que o ADR 0008 deixa para depois do rebrand e do `THIRD_PARTY_NOTICES` em dia. Isso também:
   - libera a proteção da `main` sem custo;
   - dispensa o token do updater.

### Pendências de código já conhecidas (sem bloquear)
- Arrastar uma pasta para adicionar projeto só funciona no desktop.
- O `Ctrl+C` no macOS não foi tratado. O MVP é só para Windows.
- A causa do erro do `bun install` no setup ainda não foi reproduzida. O app já tenta de novo sozinho e mostra o erro na conversa.

### Decisões que um agente tomou e você pode querer rever
- Sem chave da Anthropic, a compactação usa o modelo da própria thread para resumir.
- A primeira abertura tem 3 passos, como manda a spec, e não os 4 da tela 05.
- `/clear` cria uma thread nova com outra worktree.
- Os 4 últimos caracteres da chave da Anthropic ficam guardados no navegador, para identificar a chave na tela.
