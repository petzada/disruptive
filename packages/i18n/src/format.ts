import { defaultCurrency, type Locale } from "./catalog.ts";

export type DateInput = Date | number;

export interface FormatOptions {
  /** IANA time zone. Defaults to the system's. */
  readonly timeZone?: string;
}

export interface Formatters {
  /** pt-BR: `03/12/2026`. en: `12/03/2026`. */
  date(value: DateInput): string;
  /** pt-BR: `14h30` (ADR 0009). en: `2:30 PM`. */
  time(value: DateInput): string;
  /** pt-BR: `03/12/2026, 14h30`. en: `12/03/2026, 2:30 PM`. */
  dateTime(value: DateInput): string;
  /** pt-BR: `1.234,5`. en: `1,234.5`. */
  number(value: number, options?: Intl.NumberFormatOptions): string;
  /** pt-BR: `R$ 1.234,56`. en: `$1,234.56`. `currency` defaults to BRL (pt-BR) or USD (en). */
  currency(value: number, currency?: string): string;
  /** `há 5 minutos`, `ontem`, `em 2 horas` / `5 minutes ago`, `yesterday`, `in 2 hours`. */
  relativeTime(value: DateInput, base?: DateInput): string;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

const relativeUnits: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [
  ["year", YEAR],
  ["month", MONTH],
  ["week", WEEK],
  ["day", DAY],
  ["hour", HOUR],
  ["minute", MINUTE],
  ["second", SECOND],
];

const toTime = (value: DateInput): number => (typeof value === "number" ? value : value.getTime());

export function createFormatters(locale: Locale, options: FormatOptions = {}): Formatters {
  const zone: Intl.DateTimeFormatOptions = options.timeZone === undefined ? {} : { timeZone: options.timeZone };
  const dateFormat = new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", ...zone });
  const timeFormat =
    locale === "pt-BR"
      ? new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...zone })
      : new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...zone });
  const relativeFormat = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });

  const time = (value: DateInput): string => {
    if (locale !== "pt-BR") return timeFormat.format(value);
    // Intl gives "14:30"; the Brazilian style is "14h30" (and "9h05", not "09h05").
    const parts = timeFormat.formatToParts(value);
    const hour = parts.find((part) => part.type === "hour")?.value ?? "0";
    const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
    return `${Number(hour)}h${minute}`;
  };

  return {
    date: (value) => dateFormat.format(value),
    time,
    dateTime: (value) => `${dateFormat.format(value)}, ${time(value)}`,
    number: (value, numberOptions) => new Intl.NumberFormat(locale, numberOptions).format(value),
    currency: (value, currency = defaultCurrency[locale]) =>
      new Intl.NumberFormat(locale, { style: "currency", currency }).format(value),
    relativeTime: (value, base = Date.now()) => {
      const diff = toTime(value) - toTime(base);
      const abs = Math.abs(diff);
      for (const [unit, size] of relativeUnits) {
        if (abs >= size || unit === "second") {
          return relativeFormat.format(Math.round(diff / size), unit);
        }
      }
      return relativeFormat.format(0, "second");
    },
  };
}
