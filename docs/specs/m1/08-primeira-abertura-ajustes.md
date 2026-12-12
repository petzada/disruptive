# Spec M1-08: primeira abertura, ajustes e Sobre

ADR 0005 (o onboarding completo é no M2), 0008 e 0009. Telas: `05-primeira-abertura.html`, `12-configuracoes-geral.html`, `13-configuracoes-atalhos.html` e `08-agentes-contas.html` (parte de provedores). Contrato: `settings.*` e `providers.status`.

## Primeira abertura (M1)
São 3 passos, todos puláveis:
1. **Boas-vindas:** idioma (pt-BR/en) e tema.
2. **Ferramentas:**
   - verifica o git, o Claude Code (instalado e logado) e o `gh` (instalado e logado);
   - cada item mostra ✓ ou um botão de ação: "Instalar" abre a página oficial; "Entrar" abre o terminal com o comando.
3. **Primeiro projeto:** Abrir pasta, Clonar do GitHub ou Detectar (os mesmos fluxos de M1-01).

Depois disso, a tela principal. Uma faixa "Deixe tudo pronto (2 de 4)" fica no rodapé da sidebar até tudo ficar verde. No M1 ela lista git, Claude, GitHub e "VPS (em breve)".

## Ajustes (M1)
- **Geral:**
  - idioma e tema;
  - shell padrão do terminal;
  - pasta das worktrees;
  - pastas para detectar repositórios;
  - pasta padrão de clone (`C:\dev`);
  - notificações (ligar e desligar, e "só quando a janela não está em foco").
- **Agentes:**
  - estado do Claude Code (versão, logado);
  - modelo padrão;
  - permissão padrão (Automático);
  - compactação automática (ligada a 85%).
- **Chaves:**
  - campo para a chave da API Anthropic (opcional; usada no resumo da compactação e no texto gerado, quando presente), guardada no keyring;
  - aviso "No M2, as chaves passam para o Vault da VPS".
- **GitHub:** estado da conexão (de onde vem o token), Trocar e Desconectar.
- **Atalhos:** a lista da tela 13, só leitura no M1.
- **Sobre:**
  - versão do app e do ade-server, "Procurar atualizações" e licença AGPL-3.0, com link para o código;
  - **"Based on agentes.chat by AGENTESCHAT, LLC"** e o link para `THIRD_PARTY_NOTICES`.

## Atualização
O updater do Tauri verifica ao abrir e a cada 6 h. Com atualização disponível, um aviso discreto "Atualizar e reiniciar". Com turnos rodando, o app espera eles terminarem antes de reiniciar.

## Critérios de aceite
- [ ] Num Windows sem o Claude Code, a primeira abertura indica como instalar e, depois de instalado, detecta sem reiniciar o app (botão "Verificar de novo").
- [ ] Todos os ajustes persistem e têm efeito imediato.
- [ ] A chave da API nunca aparece em logs nem na UI depois de salva (só os últimos 4 caracteres).
- [ ] O Sobre mostra a atribuição exigida.
- [ ] Uma tag nova gera uma atualização que o app instala sozinho.
