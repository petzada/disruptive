import { type DeviceCreated, decodeDeviceCreated } from "../../../../packages/contracts/src/bots/devices.ts";
import { normalizeCode, normalizeDeviceLabel, pairingCodeFromFragment, parsePairingText } from "../lib/bots/input.ts";

export const deviceDatabase = "disruptive-bots";
export function device(
  operation: "read" | DeviceCreated | { remove: string } = "read",
): Promise<DeviceCreated | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(deviceDatabase, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("device");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("device", operation === "read" ? "readonly" : "readwrite");
      const store = tx.objectStore("device");
      const read = store.get("current");
      read.onsuccess = () => {
        if (operation === "read") return;
        if ("remove" in operation) {
          // Uma resposta tardia de outra aba não apaga o novo pareamento.
          if (read.result?.deviceId === operation.remove) store.clear();
        } else store.put(operation, "current");
      };
      tx.oncomplete = () => resolve(read.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

export async function forget(deviceId: string) {
  await device({ remove: deviceId });
  if ("serviceWorker" in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration?.("/bots/");
      const sub = await reg?.pushManager?.getSubscription();
      await sub?.unsubscribe();
    } catch {
      // Melhor esforço: a revogação no servidor já apaga a assinatura.
    }
  }
  if ("caches" in globalThis) {
    for (const name of await caches.keys()) if (name.startsWith("disruptive-bots-")) await caches.delete(name);
  }
}

/**
 * Lê o código do link do QR (`/bots/#pair=<código>`, #351) e tira o fragmento da barra de endereço e do histórico,
 * para o código não ficar à vista nem voltar com "Voltar". O fragmento nunca chega ao servidor. Sem link, `undefined`.
 */
export function takePairingLink(target: Pick<Location, "hash" | "pathname" | "search"> = location): string | undefined {
  if (!target.hash.startsWith("#pair=")) return undefined;
  const code = pairingCodeFromFragment(target.hash);
  history.replaceState(history.state, "", `${target.pathname}${target.search}`);
  return code ?? undefined;
}

export function pairingCode(input: string, origin: string) {
  const qr = parsePairingText(input);
  return qr?.origin === origin ? qr.code : normalizeCode(input);
}

export const privateRequest = {
  cache: "no-store",
  redirect: "error",
  credentials: "omit",
  mode: "same-origin",
  // Garante `Origin` certo no Safari mesmo se o documento vier com `no-referrer` (#349).
  referrerPolicy: "same-origin",
} as const;

export async function pair(input: string, name: string) {
  const code = pairingCode(input, location.origin);
  const label = normalizeDeviceLabel(name);
  if (!code || !label || !navigator.onLine) return;
  const response = await fetch("/api/v1/devices", {
    ...privateRequest,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, label, kind: "pwa" }),
  });
  if (!response.ok) return;
  const created = decodeDeviceCreated(await response.json());
  await device(created);
  return created;
}
