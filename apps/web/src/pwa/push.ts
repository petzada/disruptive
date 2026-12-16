import { createSignal } from "solid-js";
import {
  decodePushKeyResponse,
  decodePushSubscriptionCreated,
  PUSH_KEY_PATH,
  PUSH_SUBSCRIPTIONS_PATH,
} from "../../../../packages/contracts/src/bots/push.ts";
import { privateRequest } from "./device.ts";

export type PushPermissionState = "unsupported" | "default" | "enabled" | "denied";
export type PushErrorKey = "pwa.push.failed" | "pwa.push.unavailable";

export interface PushNotificationApi {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
}

export interface PushSubscriptionLike {
  readonly endpoint: string;
  getKey(name: "p256dh" | "auth"): ArrayBuffer | null;
  unsubscribe(): Promise<boolean>;
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(options: { userVisibleOnly: true; applicationServerKey: Uint8Array }): Promise<PushSubscriptionLike>;
}

export interface ServiceWorkerReadyLike {
  readonly ready: Promise<{ readonly pushManager?: PushManagerLike }>;
}

export interface PushControllerOptions {
  token: string;
  online: () => boolean;
  revoked: () => void;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  notification?: PushNotificationApi;
  serviceWorker?: ServiceWorkerReadyLike;
  hasPushManager?: boolean;
}

export function base64UrlToUint8Array(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createPushController(options: PushControllerOptions) {
  const notification =
    options.notification ??
    (typeof Notification !== "undefined" ? (Notification as unknown as PushNotificationApi) : undefined);
  const serviceWorker =
    options.serviceWorker ??
    (typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? (navigator.serviceWorker as unknown as ServiceWorkerReadyLike)
      : undefined);
  const supported =
    notification !== undefined &&
    serviceWorker !== undefined &&
    (options.hasPushManager ?? typeof PushManager !== "undefined");

  const initial: PushPermissionState = !supported
    ? "unsupported"
    : notification.permission === "denied"
      ? "denied"
      : "default";

  const [state, setState] = createSignal<PushPermissionState>(initial);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<PushErrorKey | undefined>(undefined);
  let subscriptionId: string | undefined;

  const requestFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));

  // Leitura silenciosa do estado já concedido; nunca chama requestPermission() fora de gesto do usuário.
  if (supported && notification.permission === "granted") {
    void serviceWorker.ready
      .then((reg) => reg.pushManager?.getSubscription())
      .then((sub) => {
        if (sub) setState("enabled");
      })
      .catch(() => undefined);
  }

  async function enable(): Promise<void> {
    if (!supported || !notification || !serviceWorker) return;
    if (busy() || state() === "denied" || state() === "enabled") return;
    if (!options.online()) {
      setError("pwa.push.failed");
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      let permission = notification.permission;
      if (permission === "default") {
        permission = await notification.requestPermission();
      }
      if (permission !== "granted") {
        // Recusa tratada sem insistir.
        if (permission === "denied") setState("denied");
        return;
      }

      const keyResponse = await requestFetch(PUSH_KEY_PATH, {
        ...privateRequest,
        method: "GET",
        headers: { Authorization: `Bearer ${options.token}` },
      });
      if (keyResponse.status === 401) {
        options.revoked();
        return;
      }
      if (keyResponse.status === 503) {
        setError("pwa.push.unavailable");
        return;
      }
      if (!keyResponse.ok) {
        setError("pwa.push.failed");
        return;
      }
      const { publicKey } = decodePushKeyResponse(await keyResponse.json());

      const registration = await serviceWorker.ready;
      if (!registration.pushManager) {
        setState("unsupported");
        return;
      }
      const existing = await registration.pushManager.getSubscription();
      const subscription =
        existing ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(publicKey),
        }));

      const p256dhBuf = subscription.getKey("p256dh");
      const authBuf = subscription.getKey("auth");
      if (!p256dhBuf || !authBuf) {
        setError("pwa.push.failed");
        return;
      }

      const registerResponse = await requestFetch(PUSH_SUBSCRIPTIONS_PATH, {
        ...privateRequest,
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          keys: {
            p256dh: arrayBufferToBase64Url(p256dhBuf),
            auth: arrayBufferToBase64Url(authBuf),
          },
        }),
      });
      if (registerResponse.status === 401) {
        options.revoked();
        return;
      }
      if (!registerResponse.ok) {
        setError("pwa.push.failed");
        return;
      }
      const created = decodePushSubscriptionCreated(await registerResponse.json());
      subscriptionId = created.id;
      setState("enabled");
    } catch {
      setError("pwa.push.failed");
    } finally {
      setBusy(false);
    }
  }

  async function disable(): Promise<void> {
    if (!supported || !serviceWorker || busy() || state() !== "enabled") return;
    setBusy(true);
    setError(undefined);
    try {
      if (subscriptionId !== undefined && options.online()) {
        const res = await requestFetch(`${PUSH_SUBSCRIPTIONS_PATH}/${encodeURIComponent(subscriptionId)}`, {
          ...privateRequest,
          method: "DELETE",
          headers: { Authorization: `Bearer ${options.token}` },
        });
        if (res.status === 401) {
          options.revoked();
          return;
        }
      }
      const registration = await serviceWorker.ready;
      const existing = await registration.pushManager?.getSubscription();
      if (existing) await existing.unsubscribe();
      subscriptionId = undefined;
      setState("default");
    } catch {
      setError("pwa.push.failed");
    } finally {
      setBusy(false);
    }
  }

  return {
    state,
    busy,
    error,
    enable,
    disable,
  };
}
