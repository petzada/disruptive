# Spec M2-01: Instalador e compose

[Épico #59](https://github.com/petzada/disruptive/issues/59). ADRs 0002, 0005, 0008. [Contrato](../../contracts/bots-rpc.md). [Mapa de porte](../../08-mapa-reaproveitamento.md): D/install.sh, docker-compose.yml, packages/setup/src.

## Preparar o host e preservar o acesso SSH

install.sh na raiz aceita Ubuntu 24.04 e sudo. Verifica arquitetura, disco, porta SSH efetiva e pacotes antes de mudar o host. Instala Docker com Compose v2 e Tailscale de fontes assinadas. Se houver configuração incompatível, para com diagnóstico. Oferece verificação sem escrita e etapa só de host.

## Definir o compose e os volumes da VPS

Em deploy/compose.yaml, isolar Postgres 17 com pgvector, bots-server e Firecrawl. Preparar a imagem disruptive-runner sem iniciar bot ocioso. Imagens versionadas e substituíveis para teste. Persistir banco e logs. Só o ingresso local alcança a aplicação. Sem socket Docker ou chave mestra montados nos serviços.

## Separar Serve e Funnel

Configurar Serve HTTPS privado para a aplicação e Funnel em porta distinta com destino local exclusivo para /webhooks/*. O destino recusa caminhos ambíguos, rotas desconhecidas e requisições sem validação do provedor. Até haver receptor, responde 404. Ler auth key em terminal oculto, sem argumento em claro. Reusar nó já vinculado.

## Concluir o bootstrap e validar na Contabo

Integrar as etapas em sudo bash install.sh a partir da distribuição. Gerar 32 bytes aleatórios uma vez em /etc/disruptive/master.key, root 0600, diretório 0700. Exigir cópia offline pelo dono em terminal privado e confirmação antes de ativar o Vault. Chamar bootstrap da conta de M2-02. Retomar após interrupção sem sobrescrever chaves ou volumes.

## Critérios de aceite

- [ ] Em VM limpa e na repetição, o script preserva dados e permite uma segunda sessão SSH.
- [ ] Firewall libera SSH antes de negar entrada por padrão em IPv4 e IPv6. Testes simulam falha de instalação e verificam que nenhuma porta Docker pública é criada.
- [ ] Compose valida e sobe com imagens de teste, healthchecks e dependências explícitas.
- [ ] Uma linha persistida sobrevive ao reinício e a extensão vector funciona. Banco, Firecrawl e API ficam inacessíveis pela interface pública.
- [ ] Testes demonstram que o ingresso público nunca serve UI, API, WS ou saúde, inclusive com caminhos codificados.
- [ ] Sem autorização da tailnet, o script informa como retomar e mantém acesso SSH e aplicação privada.
- [ ] Teste com imagens reais de M2-02 e M2-03 cobre instalação, saúde, login e segunda execução sem duplicar conta.
- [ ] Registrar evidências sanitizadas na Contabo de SSH, isolamento, Serve e Funnel. Nenhum segredo em argumento, saída capturada ou histórico.
