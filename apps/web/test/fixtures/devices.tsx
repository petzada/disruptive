import type { BotsLinkSnapshot, BotsStatus } from "@disruptive/desktop";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { createComponent } from "solid-js";

import type { DeviceList } from "../../../../packages/contracts/src/bots/devices.ts";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import type { BotsNative, PairInput } from "../../src/lib/bots/native.ts";
import { BotsContext, type BotsController, createBotsController } from "../../src/lib/bots/store.ts";
import { DevicesSection } from "../../src/settings/DevicesSection.tsx";

export const ORIGIN = "https://bots.example.ts.net";
export const SELF_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_ID = "22222222-2222-4222-8222-222222222222";

/** A native side kept in memory: records every call and lets the test push link and server events. */
export function fakeNative(options: { paired?: boolean; link?: BotsLinkSnapshot; failStatus?: boolean } = {}) {
  const calls: Array<{ command: string; args?: unknown }> = [];
  const linkListeners = new Set<(link: BotsLinkSnapshot) => void>();
  const eventListeners = new Set<(frame: unknown) => void>();
  let paired = options.paired ?? false;
  let link: BotsLinkSnapshot = options.link ?? { state: paired ? "online" : "unpaired" };
  const devices: DeviceList = {
    items: [
      { id: SELF_ID, label: "Este PC", kind: "desktop", lastSeenAt: new Date().toISOString() },
      { id: OTHER_ID, label: "Celular", kind: "pwa" },
    ],
    nextCursor: null,
  };
  const status = (): BotsStatus =>
    paired ? { paired: true, origin: ORIGIN, deviceId: SELF_ID, link } : { paired: false, link };
  /** Pending `devices` answers, when `holdDevices` is on: the test resolves them in any order. */
  const held: Array<(list: DeviceList) => void> = [];
  const native: BotsNative & {
    pairResult?: unknown;
    unpairResult: { remoteRevoked: boolean };
    holdDevices: boolean;
  } = {
    holdDevices: false,
    unpairResult: { remoteRevoked: true },
    status: async () => {
      calls.push({ command: "status" });
      if (options.failStatus === true) throw { code: "vault" };
      return status();
    },
    pair: async (input: PairInput) => {
      calls.push({ command: "pair", args: input });
      if (native.pairResult !== undefined) throw native.pairResult;
      paired = true;
      link = { state: "connecting" };
      return status();
    },
    devices: async (after) => {
      calls.push({ command: "devices", args: after });
      if (native.holdDevices) return new Promise<DeviceList>((resolve) => held.push(resolve));
      return devices;
    },
    revoke: async (deviceId) => {
      calls.push({ command: "revoke", args: deviceId });
      if (deviceId === SELF_ID) paired = false;
    },
    unpair: async () => {
      calls.push({ command: "unpair" });
      paired = false;
      return native.unpairResult;
    },
    connect: async () => {
      calls.push({ command: "connect" });
      return link;
    },
    onLink: (listener) => {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    onEvent: (listener) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  };
  return {
    native,
    calls,
    pushLink: (next: BotsLinkSnapshot) => {
      link = next;
      if (next.state === "revoked") paired = false;
      for (const listener of linkListeners) listener(next);
    },
    pushEvent: (frame: unknown) => {
      for (const listener of eventListeners) listener(frame);
    },
    listeners: () => linkListeners.size + eventListeners.size,
    devices,
    /** Answers the oldest held `devices` call (or the one at `index`). */
    answer: (list: DeviceList = devices, index = 0) => {
      const [resolve] = held.splice(index, 1);
      resolve?.(list);
    },
    held: () => held.length,
  };
}

/**
 * Ajustes › Dispositivos. The controller is created inside the render root, as `BotsProvider` does in the app,
 * and started there; `ready` resolves once its first status is read.
 */
export function mountDevices(native: BotsNative, locale: "pt-BR" | "en" = "pt-BR") {
  const i18n = createI18n({ locale });
  let controller: BotsController | undefined;
  let ready: Promise<void> = Promise.resolve();
  const mounted = mount(() => {
    const created = createBotsController(native);
    controller = created;
    ready = created.start();
    return (
      <I18nProvider i18n={i18n}>
        {createComponent(BotsContext, {
          value: created,
          get children() {
            return <DevicesSection />;
          },
        })}
      </I18nProvider>
    );
  });
  if (controller === undefined) throw new Error("controller not created");
  return { ...mounted, controller, ready };
}
