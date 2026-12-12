/**
 * Notifications preference (Ajustes › Geral, spec m1/08): system notifications always, only while the
 * window is not in focus, or never. Pure logic, stored in `localStorage` like the theme.
 */
import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

export const notificationPreferences = ["always", "unfocused", "never"] as const;
export type NotificationPreference = (typeof notificationPreferences)[number];

export const NOTIFICATIONS_STORAGE_KEY = `${STORAGE_PREFIX}notifications`;

export function isNotificationPreference(value: unknown): value is NotificationPreference {
  return typeof value === "string" && (notificationPreferences as readonly string[]).includes(value);
}

/** Stored preference; anything missing or unknown is "unfocused" (the default of the spec). */
export function loadNotificationPreference(store: KeyValueStore | undefined): NotificationPreference {
  const raw = readString(store, NOTIFICATIONS_STORAGE_KEY);
  return isNotificationPreference(raw) ? raw : "unfocused";
}

export function saveNotificationPreference(store: KeyValueStore | undefined, preference: NotificationPreference): void {
  writeString(store, NOTIFICATIONS_STORAGE_KEY, preference);
}

/** Whether a system notification should be shown now. */
export function shouldNotify(preference: NotificationPreference, windowFocused: boolean): boolean {
  if (preference === "never") return false;
  return preference === "always" || !windowFocused;
}
