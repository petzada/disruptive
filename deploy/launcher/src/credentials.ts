/**
 * Instance credentials on the host, one file per instance (`<dir>/<botId>/<instanceId>`), mounted read-only into that
 * instance's container at `/run/disruptive/credential`. The folder lives on a tmpfs (`/run`), is the launcher's alone
 * (0700) and is never mounted into any service: only the bind mount of one file reaches each container. The file is
 * removed together with its container. Files are grouped by bot so that every change to a bot's files happens under
 * that bot's lock. Nothing here logs or returns the credential.
 */
import { chmodSync, chownSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BOT_UID } from "./docker.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface CredentialFile {
  readonly botId: string;
  readonly instanceId: string;
}

export interface CredentialFiles {
  /** Writes the credential of an instance and returns the absolute path of its file. */
  write(botId: string, instanceId: string, credential: string): string;
  remove(botId: string, instanceId: string): void;
  /** Bots that have a folder, and the instances with a file. */
  bots(): string[];
  list(botId: string): string[];
}

function check(botId: string, instanceId?: string): void {
  if (!UUID.test(botId) || (instanceId !== undefined && !UUID.test(instanceId))) throw new Error("invalid id");
}

export function createCredentialFiles(dir: string, isRoot = process.getuid?.() === 0): CredentialFiles {
  const ensure = (path: string) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  };
  const names = (path: string) => {
    try {
      return readdirSync(path).filter((name) => UUID.test(name));
    } catch {
      return [];
    }
  };
  return {
    write(botId, instanceId, credential) {
      check(botId, instanceId);
      ensure(dir);
      ensure(join(dir, botId));
      const path = join(dir, botId, instanceId);
      rmSync(path, { force: true });
      // As root the file belongs to the bot's uid and only it reads it. Otherwise (tests, a docker-group user) it is
      // world-readable inside folders only the launcher can open: only the bind mount reaches it.
      writeFileSync(path, credential, { mode: isRoot ? 0o400 : 0o444, flag: "wx" });
      if (isRoot) chownSync(path, BOT_UID, BOT_UID);
      return path;
    },
    remove(botId, instanceId) {
      check(botId, instanceId);
      rmSync(join(dir, botId, instanceId), { force: true });
      if (names(join(dir, botId)).length === 0) rmSync(join(dir, botId), { recursive: true, force: true });
    },
    bots: () => names(dir),
    list(botId) {
      check(botId);
      return names(join(dir, botId));
    },
  };
}

/** In-memory files for tests. `files` maps instance id to credential. */
export function memoryCredentialFiles(dir = "/run/disruptive-launcher/credentials"): CredentialFiles & {
  readonly files: Map<string, string>;
  /** Every instance id with a file. */
  ids(): string[];
} {
  const files = new Map<string, string>();
  const owner = new Map<string, string>();
  return {
    files,
    write(botId, instanceId, credential) {
      check(botId, instanceId);
      if (files.has(instanceId)) throw new Error("exists");
      files.set(instanceId, credential);
      owner.set(instanceId, botId);
      return `${dir}/${botId}/${instanceId}`;
    },
    remove(botId, instanceId) {
      check(botId, instanceId);
      if (owner.get(instanceId) !== botId) return;
      files.delete(instanceId);
      owner.delete(instanceId);
    },
    bots: () => [...new Set(owner.values())],
    list: (botId) => [...owner].filter(([, b]) => b === botId).map(([i]) => i),
    ids: () => [...files.keys()],
  };
}
