# Spike 0.5.5: ghostty-web (WASM) no WebView2

Verifica se o terminal do T3 Code baseado no `libghostty-vt` compilado para WASM roda dentro do WebView2 (o motor do Tauri 2 no Windows) com 10 mil linhas de output, sem travar e com mais de 30 fps no scroll. Mede também o plano B, xterm.js 6 com o addon WebGL. Issue #23, spec `docs/specs/m0/fundacao.md` (E0.5), ADR `docs/adr/0001-stack.md`.

O resultado e a decisão estão em [`RESULTADO.md`](./RESULTADO.md).

## Como rodar

Requer Bun 1.4.5, Rust (stable) e o WebView2 Runtime (já vem no Windows 11).

```powershell
cd spikes/0.5.5-ghostty
bun install
bun run build          # Vite: web/ -> web/dist (página + WASM)
bun run tauri:build    # cargo build --release do app Tauri mínimo (embute web/dist)
bun scripts/run-bench.ts results/webview2.json
```

`bun run bench` faz os três passos. O app abre uma janela 1240x800, roda o benchmark sozinho, grava o JSON (`BENCH_OUT`) e sai. O progresso sai no stderr com o prefixo `[bench]`. Sem o Tauri, a mesma página roda em qualquer Chromium com `bun run dev` (ou `vite preview web`); o resultado sai no console (`RESULT {...}`).

## O que tem aqui

- `web/src/ghostty/`: `core.ts`, `renderer.ts`, `runtime.ts`, `keyCodes.ts` e os dois `.wasm` portados do T3 Code v0.1.15 (`apps/web/src/terminal/ghostty/`). O `surface.ts` (React, entrada, seleção) não veio. Mudanças: `keyCodes.ts` importa um shim local no lugar de `@t3tools/shared/keybindings`, e `core.ts` ganhou `setGhosttyScrollbackBytes` para testar o limite de scrollback.
- `web/src/content.ts`: gera as 10 mil linhas (SGR 16/256/truecolor, negrito, itálico, sublinhado, inverso, linhas longas que quebram, acentos, box drawing, CJK largo, emoji com ZWJ e bandeira).
- `web/src/engines.ts`: os dois terminais atrás da mesma interface (ghostty em canvas 2D, xterm com WebGL).
- `web/src/frames.ts`: mede os frames com `requestAnimationFrame` (média, p5, p95, máximo, frames acima de 50 ms) e o tempo de trabalho do nosso código em cada frame.
- `web/src/main.ts`: as fases do benchmark (ver `RESULTADO.md`).
- `src-tauri/`: app Tauri 2 mínimo com os comandos `progress` e `report(json)`; sai sozinho ao receber o resultado (ou após `BENCH_TIMEOUT_SECS`).
- `results/`: os JSON das rodadas usadas no `RESULTADO.md`.
