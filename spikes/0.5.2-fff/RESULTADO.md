# Resultado do spike 0.5.2: `@ff-labs/fff-node` no Bun compilado

**Decisão: fica o caminho principal (`@ff-labs/fff-node` 0.11.0).** Ele funciona no binário de `bun build --compile` para Windows x64, indexa o repositório em ~60 ms e responde buscas fuzzy em menos de 1 ms. O plano B (ripgrep) não é necessário. A condição: o fff **não pode ficar só dentro do .exe**. A DLL nativa precisa ir em disco, ao lado do sidecar (detalhes em "Como o nativo é empacotado").

## Ambiente

- Windows 11 Pro (build 26300), x64. Intel Core i7-13620H, 16 GB de RAM, SSD.
- Bun 1.4.5. `bun build --compile --target=bun-windows-x64` (o .exe tem 111 MB, quase tudo o runtime do Bun).
- `@ff-labs/fff-node` 0.11.0 (a mesma versão do T3 Code v0.1.15), com `ffi-rs` 1.3.7.
- ripgrep: o `rg.exe` que vem com o Cursor (só para comparar o plano B).

## O que foi medido

`src/bench.ts`, rodado por `scripts/measure.ts`: 5 execuções por linha, cada uma num processo novo. O índice é criado do zero em cada processo, mas o cache de disco do Windows já está quente. Cada busca roda 25 vezes, com até 20 resultados. Os números são medianas.

- **Carga do módulo:** o `import`/`require` do engine (inclui carregar o addon do `ffi-rs`).
- **Indexação:** do `FileFinder.create` até o `waitForIndexReady` (fff), ou do spawn ao fim do `rg --files` (plano B). O fff foi criado como o T3 cria o índice só de caminhos (`disableContentIndexing`, `disableMmapCache`), e também com `disableWatch`.
- **Busca:** `fileSearch` (fff) ou filtro por subsequência em TS (rg). Consultas: `claude`, `adr stack`, `fundacao`, `tokens.css`, `pkgjson`.

### Este repositório (a worktree, ~158 arquivos)

| Modo | Engine | Arquivos | Carga (ms) | Indexação (ms) | Busca, mediana (ms) e total de resultados |
|---|---|---|---|---|---|
| bun run | fff-static | 158 | 12 | 65 (62–236) | `claude` 0.96 (37); `adr stack` 0.90 (95); `fundacao` 0.36 (9); `tokens.css` 0.23 (5); `pkgjson` 0.75 (25) |
| bun run | fff-sidecar | 158 | 9.6 | 62 (62–63) | `claude` 0.80; `adr stack` 0.83; `fundacao` 0.34; `tokens.css` 0.21; `pkgjson` 0.76 |
| bun run | rg | 157 | 1.3 | 18 (16–19) | `claude` 0.04 (2); `adr stack` 0.04 (1); `fundacao` 0.03 (1); `tokens.css` 0.04 (1); `pkgjson` 0.03 (16) |
| **compilado** | fff-static | 158 | 4.1 | 60 (60–65) | `claude` 0.72; `adr stack` 0.74; `fundacao` 0.31; `tokens.css` 0.21; `pkgjson` 0.68 |
| **compilado** | **fff-sidecar** | 158 | 5.3 | **62 (61–63)** | `claude` 0.82; `adr stack` 0.85; `fundacao` 0.34; `tokens.css` 0.22; `pkgjson` 0.73 |
| compilado | rg | 157 | 0.3 | 17 (16–22) | `claude` 0.04; `adr stack` 0.04; `fundacao` 0.03; `tokens.css` 0.04; `pkgjson` 0.03 |

O piso de ~60 ms do fff é o polling do `waitForIndexReady`, que confere a cada 50 ms. A varredura em si é mais rápida. A busca do fff é mais lenta que o filtro em TS neste repo pequeno, mas sempre abaixo de 1 ms. Em troca, ela traz mais resultados úteis: casamento tolerante a erros de digitação, por termos e com ranking. O filtro do plano B é só por subsequência.

### Repositório grande, para ver a escala (T3 Code v0.1.15 em `reference/`, ~35 mil arquivos)

| Modo | Engine | Arquivos | Indexação (ms) | Busca, mediana (ms) |
|---|---|---|---|---|
| bun run | fff-sidecar | 35 115 | 218 (216–225) | 5.4 a 11 |
| bun run | rg | 35 099 | 764 (668–826) | 15 a 20 |
| **compilado** | **fff-sidecar** | 35 115 | **231 (217–295)** | 5.4 a 9.7 |
| compilado | fff-static | 35 115 | 217 (216–273) | 5.0 a 9.7 |
| compilado | rg | 35 099 | 810 (767–1023) | 14 a 20 |

A primeira execução de todas, com o disco frio, levou 1,9 s (fff). As seguintes ficaram em ~220 ms. Em escala, o fff indexa 3,5 vezes mais rápido que o `rg --files` e busca 2 a 3 vezes mais rápido que o filtro em TS.

## Resultado

| Critério | Resultado |
|---|---|
| Funciona no Bun compilado (Windows x64) | **Sim**, com a DLL em disco ao lado do .exe (variante `fff-sidecar`) |
| Indexa o próprio repositório em menos de 1 s | **Sim**: 62 ms (158 arquivos). 231 ms num repo de 35 mil arquivos |
| Responde buscas fuzzy | **Sim**: de 0,2 a 0,9 ms por busca neste repo, e de 5 a 10 ms com 35 mil arquivos |
| Plano B necessário | **Não**. Ele foi medido para comparar: funciona, mas é mais lento em escala e o ranking é pior |

## Como o nativo é empacotado (importante para o sidecar no Tauri)

O `@ff-labs/fff-node` tem **duas** peças nativas:

1. **`ffi-rs.win32-x64-msvc.node`** (addon N-API do pacote `@yuuang/ffi-rs-win32-x64-msvc`, cerca de 0,8 MB). É a ponte FFI, carregada com `require` estático.
2. **`fff_c.dll`** (pacote `@ff-labs/fff-bin-win32-x64`, cerca de 12 MB). É o finder em Rust, aberto em tempo de execução pelo `ffi-rs` num caminho que o `findBinary()` calcula com `createRequire(<pasta do fff-node>).resolve("@ff-labs/fff-bin-win32-x64/package.json")`.

O que o `bun build --compile` faz com cada uma:

- **Import estático (`fff-static`):** o JS do fff-node e o addon do `ffi-rs` são **embutidos** no .exe e carregam. A `fff_c.dll` **não é embutida**. O fff-node calcula a pasta do pacote a partir do caminho de origem gravado no build. Por isso funciona na máquina que compilou, porque a DLL ainda está em `node_modules`. Numa máquina limpa ou com o `node_modules` renomeado, falha com `fff native library not found`. É um falso positivo perigoso: passa no teste local e quebra no instalador. Não há variável de ambiente nem opção para apontar outra DLL.
- **Fora do .exe (`fff-sidecar`, recomendado):** o mesmo modelo do T3 Code, que deixa o fff como pacote externo, "em disco". O sidecar carrega o fff-node de um `node_modules/` ao lado do executável. Funciona numa pasta isolada, fora do repositório e sem o `node_modules` do spike. Três detalhes do Bun 1.4.5 apareceram no teste:
  - `createRequire(...)("@ff-labs/fff-node")` (especificador "nu") **não resolve** a partir da pasta do .exe, e o `require` da pasta do pacote também não. O que funciona é o `require` do caminho absoluto do arquivo de entrada: `<dir>/node_modules/@ff-labs/fff-node/dist/index.cjs`. Dali para dentro, os `require` do fff-node (`ffi-rs`, `@ff-labs/fff-bin-win32-x64/package.json`) resolvem normalmente.
  - O `require("@yuuang/ffi-rs-win32-x64-msvc")` **não resolve** no compilado, porque o `main` desse pacote é um `.node`. O contorno: copiar o `ffi-rs.win32-x64-msvc.node` para dentro de `node_modules/ffi-rs/`, onde o `ffi-rs` procura primeiro. O `scripts/build.ts` já faz isso.
  - Com o require dinâmico, nada do fff entra no .exe, e a versão do pacote fica num lugar só.

Layout que vale para o sidecar da ADE (13,4 MB além do .exe):

```
ade-server.exe
node_modules/
  @ff-labs/fff-node/            (JS, 0,5 MB)
  @ff-labs/fff-bin-win32-x64/   (fff_c.dll, 12 MB)
  ffi-rs/                       (index.js + ffi-rs.win32-x64-msvc.node copiado)
  @yuuang/ffi-rs-win32-x64-msvc/  (opcional depois da cópia acima)
```

No Tauri 2, esses arquivos entram como `bundle.resources`, e o sidecar (`externalBin`) recebe o caminho deles numa variável de ambiente (no spike, `FFF_NODE_MODULES_DIR`). O instalador assina a DLL e o `.node` junto com o resto. Essa parte fica para a issue do empacotamento do sidecar.

## O que ficou de fora

- O content search (`grep` do fff), o watcher e o frecency não foram medidos: a issue pede só a busca de arquivos.
- Windows ARM64 não foi testado. O pacote existe (`@ff-labs/fff-bin-win32-arm64`), e o layout é o mesmo.
- O empacotamento real no Tauri (resources mais sidecar e a assinatura) não foi feito. Ele fica para a issue do sidecar, seguindo o layout acima.
