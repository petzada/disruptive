/**
 * Instance credentials on the host, one file per instance, mounted read-only into that instance's container at
 * `/run/disruptive/credential`. The folder lives on a tmpfs (`/run`), is the launcher's alone (0700) and is never
 * mounted into any service: only the bind mount of one file reaches each container. The file is removed together with
 * its container. Nothing here logs or returns the credential.
 */
import { chmodSync, chownSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BOT_UID } from "./docker.ts";

const INSTANCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface CredentialFiles {
  /** Writes the credential of an instance and returns the absolute path of its file. */
  write(instanceId: string, credential: string): string;
  remove(instanceId: string): void;
  /** Instance ids that have a file. */
  list(): string[];
}

export function createCredentialFiles(dir: string, isRoot = process.getuid?.() === 0): CredentialFiles {
  const pathOf = (instanceId: string) => {
    if (!INSTANCE.test(instanceId)) throw new Error("invalid instance id");
    return join(dir, instanceId);
  };
  const ensureDir = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  };
  return {
    write(instanceId, credential) {
      ensureDir();
      const path = pathOf(instanceId);
      rmSync(path, { force: true });
      // As root the file belongs to the bot's uid and only it reads it. Otherwise (tests, a docker-group user) it is
      // world-readable inside a folder only the launcher can open: only the bind mount reaches it.
      writeFileSync(path, credential, { mode: isRoot ? 0o400 : 0o444, flag: "wx" });
      if (isRoot) chownSync(path, BOT_UID, BOT_UID);
      return path;
    },
    remove(instanceId) {
      rmSync(pathOf(instanceId), { force: true });
    },
    list() {
      try {
        return readdirSync(dir).filter((name) => INSTANCE.test(name));
      } catch {
        return [];
      }
    },
  };
}

/** In-memory files for tests. */
export function memoryCredentialFiles(dir = "/run/disruptive-launcher/credentials"): CredentialFiles & {
  readonly files: Map<string, string>;
} {
  const files = new Map<string, string>();
  return {
    files,
    write(instanceId, credential) {
      if (!INSTANCE.test(instanceId)) throw new Error("invalid instance id");
      files.set(instanceId, credential);
      return `${dir}/${instanceId}`;
    },
    remove(instanceId) {
      files.delete(instanceId);
    },
    list: () => [...files.keys()],
  };
}
