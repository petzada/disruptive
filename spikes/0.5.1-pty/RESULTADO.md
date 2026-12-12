# Resultado: spike 0.5.1, PTY no Bun compilado (ConPTY)

**Decisão: caminho principal.** A API de terminal do Bun (`Bun.Terminal` + `Bun.spawn({ terminal })`) funciona no Windows a partir do binário compilado. O plano B (`node-pty` num processo Node filho) não é necessário e não foi montado.

## Ambiente

| Item | Valor |
|---|---|
| SO | Windows 11 Pro, build 26300, x64 |
| CPU | Intel Core i7-13620H |
| Bun | 1.4.5 (`a7733435c`) |
| Binário | `bun build --compile --target=bun-windows-x64` → `dist/pty-spike.exe` (~110 MB) |
| Shell | `powershell.exe` 5.1.26100 (o `pwsh` **não** está instalado nesta máquina) |
| Data | 2026-12-12 |

O output começa com `\e[?9001h` (win32-input-mode), o que confirma que é o ConPTY do Windows por baixo.

## O que foi medido

Cinco execuções do binário compilado e uma com `bun src/main.ts` (sem compilar), todas com resultado PASSOU. Faixas observadas:

| Passo | Resultado | Tempo |
|---|---|---|
| `Bun.spawn` com `terminal` | OK, `proc.terminal` presente | 5,5 a 10 ms |
| Primeiro prompt (`PS ...>`) | OK | 290 a 600 ms |
| Input → output, `echo` de marcador (x20) | OK, 20/20 | p50 de 10 a 28 ms; o primeiro comando leva 150 a 650 ms (aquecimento do PSReadLine) |
| UTF-8 (`ação✓`) | OK, depois de `[Console]::OutputEncoding = UTF8` | 17 a 38 ms |
| Resize 80x24 → 132x40 | OK: `$Host.UI.RawUI.WindowSize` e `mode con` mostram 132x40 | 29 a 63 ms até o shell enxergar |
| `proc.kill()` | OK, `exited` resolve com 143 (`SIGTERM`) | 9 a 12 ms |
| `exit 7` no shell | OK, `exited` = 7 | 75 a 95 ms |
| Kill da árvore com `taskkill /T /F` | OK, shell e `ping.exe` encerrados, `exited` = 1 | 157 a 301 ms |
| 5 sessões em paralelo até o prompt | OK, todas saem com 0 | 477 a 707 ms |

O binário compilado e o `bun` sem compilar deram números equivalentes.

## Achados que o adaptador de PTY precisa tratar

1. **`proc.kill()` mata só o shell.** Um filho em primeiro plano (no teste, `ping -t`) continua vivo enquanto o pseudo-console existir. Ele morre quando chamamos `terminal.close()` (o `ClosePseudoConsole` derruba o console). Para fechar um terminal de verdade, o adaptador deve matar a árvore (`taskkill /PID <pid> /T /F`, como o `node-pty` faz no Windows) e depois chamar `terminal.close()`.
2. **O callback `exit` do `Bun.Terminal` só dispara depois do `close()`**, não quando o processo sai. Para saber que o processo terminou, use `proc.exited` (ou `onExit`), como a própria documentação recomenda.
3. **Exit code no kill:** `proc.kill()` dá 143 com `signalCode = "SIGTERM"` e `exitCode = null`; o `taskkill /F` dá 1. A UI deve tratar os dois como "encerrado pelo usuário".
4. **UTF-8 no PowerShell 5.1:** o padrão do console não é UTF-8. Defina `[Console]::OutputEncoding` ao abrir a sessão (ou prefira `pwsh` quando existir).
5. **Documentação desatualizada:** os typings do Bun 1.4.5 (`bun-types`) dizem que a opção `terminal` é "only available on POSIX systems". No Windows ela funciona. Vale fixar a versão do Bun e manter este spike como teste de regressão ao atualizar.
6. **`pwsh` não vem com o Windows.** O adaptador deve procurar `pwsh` e cair para `powershell.exe`.

## Decisão

Seguir com o **caminho principal** do ADR 0001: PTY pela API de terminal do Bun, dentro do sidecar compilado. Sem processo Node filho, sem `node-pty`. O ADR foi atualizado para registrar a verificação e os cuidados acima.

## Fora do escopo

- O plano B (`node-pty`) não foi medido, porque o principal passou.
- Não foi testado com `pwsh` (não instalado), `cmd.exe`, Git Bash ou WSL.
- Não foi testado com o sidecar rodando dentro do Tauri (fica para a issue do sidecar).
