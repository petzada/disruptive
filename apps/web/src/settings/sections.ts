/** Sections of Ajustes and their routes (`/settings/<section>`). */
export const settingsSections = [
  "general",
  "shortcuts",
  "agents",
  "connections",
  "keys",
  "github",
  "devices",
  "usage",
  "audit",
  "about",
] as const;
export type SettingsSection = (typeof settingsSections)[number];

export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === "string" && (settingsSections as readonly string[]).includes(value);
}

/** Route of a section. `/settings` alone opens Geral. */
export const settingsPath = (section: SettingsSection = "general"): string => `/settings/${section}`;
