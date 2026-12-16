# PWA privada dos bots

O Tailscale Serve entrega a origem HTTPS configurada em `BOTS_WEB_ORIGIN`. Na raiz, o dono entra, gera um código e pode copiar o conteúdo do QR. Em `/bots/`, confirme a origem, dê um nome ao dispositivo e informe os oito dígitos ou cole o conteúdo do QR. A PWA usa um token próprio no IndexedDB. Para revogar, tire o acesso do dispositivo na página do dono.

A conversa pessoal usa `/bots/dm/<botId>`. Ao abrir ou recarregar esse endereço, a PWA aguarda a autenticação do canal, carrega os bots e abre a DM do bot selecionado. A rota `/bots/approvals` reserva o espaço de aprovações para #175 e #176.

## Build

Na raiz, rode `bun run --filter @disruptive/web build:pwa`. O servidor em desenvolvimento lê `apps/web/build/pwa`. O Dockerfile de bots-server roda o mesmo build e copia a saída para `/app/web/pwa`, junto da página do dono. Para montar a imagem a partir da raiz, use `docker build -f apps/bots-server/Dockerfile .`. O estágio final dispensa o Vite.

Os PNGs de 192 e 512 pixels vêm do ícone do desktop gerado a partir de `design/brand/app-icon.svg`. O modo PWA exclui a entrada do Tauri. O worker em `/bots/sw.js` só atende as URLs exatas dos scripts, estilos e fontes com hash do build. A troca de versão remove o cache anterior. HTML, API e credenciais ficam fora do cache. Abrir ou recarregar exige rede. Se a conexão cair durante a conversa, o rascunho fica na memória e o envio exige nova ação depois da reconexão.

## Validação no dispositivo

1. Em HTTPS, abra a PWA no navegador, instale e pareie. Verifique lista, conversa e aprovações com teclado, em telas estreitas e largas e nos dois temas do sistema.
2. Copie o endereço da DM, abra em outra aba e recarregue. Confira o nome do bot e o histórico.
3. Desconecte a rede. Confira que Enter e o botão de envio não enviam mensagens. Reconecte e confirme que o rascunho continua disponível.
4. Publique um build com recursos alterados e reabra a PWA. Em Cache Storage, confira a troca do cache e a ausência de respostas privadas.
5. Revogue o dispositivo na página do dono. Confira a volta ao pareamento, a remoção da credencial no IndexedDB e a limpeza do cache da PWA.
