import { type ConnectionState, claudeLogin } from "@disruptive/contracts/machine";
import { claudeEnv, claudePaths } from "./launch.ts";
import { bunSpawnCli, type SpawnCli } from "./process.ts";

export function checkClaude(spawn: SpawnCli = bunSpawnCli): Promise<ConnectionState> {
  const paths = claudePaths(process.env.HOME?.trim() || "/home/bot");
  return new Promise<ConnectionState>((resolve) => {
    let output = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const child = spawn({
        command: "claude",
        args: ["auth", "status", "--json"],
        cwd: paths.home,
        env: claudeEnv(paths, process.env),
        onLine(line) {
          if (output.length < 65536) output += line.slice(0, 65536);
        },
        onExit(code) {
          clearTimeout(timer);
          resolve(code === null ? "unavailable" : claudeLogin(output, code));
        },
      });
      timer = setTimeout(() => {
        resolve("unavailable");
        child.kill();
      }, 5000);
    } catch {
      resolve("unavailable");
    }
  });
}
