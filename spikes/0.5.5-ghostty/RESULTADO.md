# Resultado do spike 0.5.5: ghostty-web (WASM) no WebView2

**Resultado: passou.** O terminal ghostty (o `libghostty-vt` em WASM, com o adaptador do T3 Code) renderiza 10 mil linhas dentro do WebView2 do Tauri 2 sem travar e rola a ~60 fps, bem acima dos 30 fps pedidos. **Fica o caminho principal** (ADR 0001). O plano B, xterm.js 6 com WebGL, também passa e fica medido como reserva.

## Ambiente

| Item | Valor |
|---|---|
| Sistema | Windows 11 Pro 10.0.26300 |
| Máquina | Intel Core i7-13620H, 16 GB, GPU integrada Intel UHD Graphics, tela 1920x1080 a 60 Hz (escala 125%) |
| WebView2 | Runtime 156.0.4314.58 (Chromium 156.0.8078.80), confirmado pelo `userAgentData` dentro da janela |
| App | Tauri 2 mínimo (`src-tauri/`, Rust 1.100.1, release), janela 1240x800, página servida pelo protocolo do Tauri |
| Página | Vite 8.4.2; terminal de 1200x720 px CSS, fonte Cascadia Mono 14 px |
| Plano B | `@xterm/xterm` 6.0.0 + `@xterm/addon-webgl` 0.19.0 (renderer WebGL ativo nas 3 rodadas) |

Rodou no WebView2 de verdade, não no Edge headless. O Edge headless (mesmo Chromium 156) foi usado só para depurar a página e dá números parecidos.

## Origem do WASM e licença

- **Arquivo:** `ghostty-vt.wasm`, **774.334 bytes** (≈ 756 KB; 238 KB com gzip), mais o trampolim `ghostty-write-pty.wasm` de 137 bytes. SHA-256 do principal: `db55deece96c55d7f97ec52bdb929fda843ff15ff1ad42b29b662b67b67e611b`.
- **De onde veio:** pronto, do T3 Code v0.1.15 (`apps/web/src/terminal/ghostty/vendor/`). Não foi preciso compilar. É o build oficial do `libghostty-vt` (C ABI do Ghostty) na revisão `573c4a21e02311ae87844af26b6a7a179f82858e`, gerado pelo `apps/web/scripts/build-libghostty-wasm.sh` do T3 (Zig 0.17.0, clone do Ghostty). Esse script só roda em macOS e Linux; se um dia precisarmos recompilar, roda no CI Linux ou no WSL. Para o M1 basta copiar o artefato.
- **Licenças:** `libghostty-vt` é MIT (Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors); o adaptador TS do T3 é MIT. Ambos compatíveis com a AGPL-3.0. Registrado em `THIRD_PARTY_NOTICES.md`.
- **Alternativa vista e não usada:** o pacote npm `ghostty-web` (0.4.0, MIT) embrulha o Ghostty num API compatível com xterm. O mapa de reaproveitamento manda usar o adaptador do T3 (C ABI direto, sem camada xterm), que é o que foi medido aqui.

## O que foi medido

Conteúdo: 10.000 linhas, 1,88 MB, com SGR de 16, 256 e truecolor, negrito, itálico, sublinhado, riscado, inverso, linhas longas (1 em 8, quebram em 3 ou 4 linhas de tela), acentos, box drawing, CJK largo, emoji com ZWJ e bandeira. Com as quebras, dá ~13 mil linhas de tela.

Fases, para cada motor, com o terminal recriado entre a 1ª e a 2ª:

1. **Streaming:** 100 linhas por frame, como um log de build rápido (100 frames).
2. **Escrita de uma vez:** as 10 mil linhas num único `write` (replay de scrollback): tempo até processar e até a primeira pintura.
3. **Scroll de 10 linhas por frame**, do topo ao fim (roda do mouse rápida; ~1300 frames).
4. **Scroll de uma página por frame**, do topo ao fim (arrastar a barra; toda linha muda em todo frame).

Os fps vêm do intervalo entre callbacks de `requestAnimationFrame` (teto de 60 na tela de 60 Hz). "p5" é o fps dos 5% de frames mais lentos (1000 / p95 do intervalo). "Trabalho" é o tempo do nosso código no frame (ghostty: escrever + `snapshot()` + desenhar no canvas; no xterm o render é interno, então o número não compara). Long tasks vêm do `PerformanceObserver`. Ao fim, confere que a primeira e a última linha aparecem na tela.

## Medições (3 rodadas no WebView2)

JSON completos em `results/webview2-run{1,2,3}.json`. A rodada 2 caiu com escala 1,25 (backing store 25% maior); as outras com 1,0.

**ghostty (canvas 2D)**

| Fase | Rodada 1 | Rodada 2 | Rodada 3 |
|---|---|---|---|
| Streaming: média / p5 / pior frame | 58,8 / 59,2 fps / 50 ms | 57,1 / 59,5 fps / 83 ms | 60,0 / 59,5 fps / 17 ms |
| Streaming: trabalho p95 | 5,5 ms | 10,2 ms | 11,8 ms |
| 10k linhas de uma vez: processar / 1ª pintura | 31 / 35 ms | 37 / 42 ms | 22 / 26 ms |
| Scroll 10 linhas: média / p5 / frames > 50 ms | 59,7 / 59,5 fps / 0 | 58,4 / 59,5 fps / 2 | 59,7 / 59,5 fps / 1 |
| Scroll 10 linhas: trabalho p95 | 5,6 ms | 7,8 ms | 8,0 ms |
| Scroll por página: média / p5 / frames > 50 ms | 59,8 / 59,5 fps / 0 | 60,0 / 59,5 fps / 0 | 59,8 / 59,5 fps / 0 |
| Scroll por página: trabalho p95 | 8,0 ms | 8,3 ms | 8,3 ms |
| Long tasks (todas as fases) | nenhuma | 76 ms e 53 ms | nenhuma |
| Memória WASM após 10k linhas | 20,3 MB | 20,3 MB | 20,3 MB |
| Primeira e última linha visíveis | sim | sim | sim |

**xterm.js 6 + WebGL (plano B)**

| Fase | Rodada 1 | Rodada 2 | Rodada 3 |
|---|---|---|---|
| Streaming: média / p5 / pior frame | 53,6 / 59,5 fps / 150 ms | 53,6 / 59,5 fps / 167 ms | 55,0 / 30,0 fps / 50 ms |
| 10k linhas de uma vez: processar / 1ª pintura | 201 / 268 ms | 192 / 257 ms | 93 / 121 ms |
| Scroll 10 linhas: média / p5 / frames > 50 ms | 60,0 / 59,5 fps / 0 | 60,0 / 59,5 fps / 0 | 59,5 / 59,5 fps / 1 |
| Scroll por página: média / p5 / frames > 50 ms | 60,0 / 59,5 fps / 0 | 60,0 / 59,5 fps / 0 | 60,0 / 59,5 fps / 0 |
| Long tasks (pior) | 200 ms | 191 ms | 166 ms |
| Heap JS após 10k linhas | 70 MB | 71 MB | 47 MB |
| Primeira e última linha visíveis | sim | sim | sim |

Os poucos frames acima de 50 ms no scroll não coincidem com trabalho nosso (o trabalho máximo nesses frames ficou em 9 a 21 ms e não houve long task): são pausas do compositor ou do sistema. Numa rodada de teste anterior, antes de esperar a escala da janela assentar, apareceu uma pausa isolada de 1,5 s do mesmo tipo, sem long task, no meio do scroll.

## Leitura

- **Critério da spec:** ghostty passa com folga. Scroll a ~60 fps de média e p5 de 59,5 fps nas duas velocidades, 10 mil linhas processadas e pintadas em 26 a 42 ms, nenhuma trava.
- **Ghostty contra o plano B:** no scroll os dois batem no teto de 60 fps. O ghostty é ~5 a 8 vezes mais rápido para engolir 10 mil linhas de uma vez, não gera long tasks de 150 a 200 ms como o xterm, e usa bem menos memória (20 MB de WASM contra 47 a 71 MB de heap JS).
- **Onde o ghostty gasta:** o render é canvas 2D na thread principal, ~6 a 12 ms por frame (p95) num frame de 16,7 ms. Sobra folga nesta máquina, mas é o ponto a vigiar em máquinas fracas ou telas de 120 Hz. Se apertar, as saídas são desenhar só as linhas sujas (o renderer já faz isso fora do scroll) ou um renderer WebGL no futuro. O xterm manda o desenho para a GPU, então o trabalho na thread principal no scroll é quase zero.

## Cuidados para o M1 (porte para `apps/web`)

1. **Scrollback:** o limite padrão do adaptador do T3 é 10 MB (o mesmo do Ghostty), e é medido em memória, não em linhas. Com 145 colunas ele guarda só **~7.800 linhas de tela**: as 10 mil linhas não cabem e o começo é descartado. Com 64 MB couberam todas (~13.200 linhas de tela, 20 MB de WASM). Definir o limite no porte (sugestão: 32 a 64 MB, ou configurável em Ajustes).
2. **Escala da janela:** o WebView2 pode abrir com `devicePixelRatio` 1 e trocar para 1,25 logo depois. O `surface.ts` do T3 já escuta a mudança de DPR (`matchMedia`) e reconfigura o canvas; manter isso no porte para Solid.
3. **Altura da linha:** o renderer do T3 usa 1,35 da fonte (37 linhas na mesma área em que o xterm põe 44). É escolha visual; ajustar pelos tokens do design.
4. **Só o `surface.ts` é React.** `core.ts`, `renderer.ts`, `runtime.ts` e `keyCodes.ts` vieram sem mudança relevante (o shim de `@t3tools/shared/keybindings` tem 2 funções). O `surface.ts` (entrada, IME, seleção, links, scroll, cursor) é reescrito em Solid no M1.

## Decisão

**ghostty-web (WASM, adaptador do T3) fica como o terminal da UI**, sem mudança no ADR 0001 além do registro da verificação. O plano B (xterm.js 6 + `@xterm/addon-webgl`) foi medido, também passa no critério e continua como reserva caso o ghostty dê problema em entrada, IME ou compatibilidade no M1.

## Fora do escopo deste spike

- Entrada de teclado, IME, seleção, links e copiar e colar (são do `surface.ts`, que não foi portado).
- Ligação com o PTY real do servidor da ADE (o spike 0.5.1 cobre o PTY; o fio entre os dois é do M1).
- Máquinas mais fracas, telas de 120 Hz e GPU dedicada: só uma máquina foi medida.
