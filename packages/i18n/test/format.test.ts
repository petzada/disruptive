import { describe, expect, test } from "bun:test";
import { createFormatters, createI18n } from "../src/index.ts";

// Intl uses non-breaking spaces in some outputs; compare with plain spaces.
const plain = (value: string): string => value.replace(/[  ]/g, " ");

const afternoon = Date.UTC(2026, 11, 3, 14, 30);
const morning = Date.UTC(2026, 11, 3, 9, 5);

describe("formatters pt-BR", () => {
  const f = createFormatters("pt-BR", { timeZone: "UTC" });

  test("date", () => {
    expect(f.date(afternoon)).toBe("03/12/2026");
    expect(f.date(new Date(afternoon))).toBe("03/12/2026");
  });

  test("time uses 14h30", () => {
    expect(f.time(afternoon)).toBe("14h30");
    expect(f.time(morning)).toBe("9h05");
    expect(f.time(Date.UTC(2026, 11, 3, 0, 0))).toBe("0h00");
  });

  test("dateTime", () => {
    expect(f.dateTime(afternoon)).toBe("03/12/2026, 14h30");
  });

  test("number", () => {
    expect(f.number(1234.5)).toBe("1.234,5");
    expect(f.number(0.25, { style: "percent" })).toBe("25%");
  });

  test("currency defaults to BRL", () => {
    expect(plain(f.currency(1234.56))).toBe("R$ 1.234,56");
    expect(plain(f.currency(10, "USD"))).toBe("US$ 10,00");
  });

  test("relativeTime", () => {
    const now = afternoon;
    expect(f.relativeTime(now - 5 * 60_000, now)).toBe("há 5 minutos");
    expect(f.relativeTime(now + 2 * 3_600_000, now)).toBe("em 2 horas");
    expect(f.relativeTime(now - 24 * 3_600_000, now)).toBe("ontem");
    expect(f.relativeTime(now, now)).toBe("agora");
  });
});

describe("formatters en", () => {
  const f = createFormatters("en", { timeZone: "UTC" });

  test("date, time and dateTime", () => {
    expect(f.date(afternoon)).toBe("12/03/2026");
    expect(plain(f.time(afternoon))).toBe("2:30 PM");
    expect(plain(f.dateTime(afternoon))).toBe("12/03/2026, 2:30 PM");
  });

  test("number and currency (USD by default)", () => {
    expect(f.number(1234.5)).toBe("1,234.5");
    expect(f.currency(1234.56)).toBe("$1,234.56");
    expect(f.currency(10, "BRL")).toBe("R$10.00");
  });

  test("relativeTime", () => {
    const now = afternoon;
    expect(f.relativeTime(now - 5 * 60_000, now)).toBe("5 minutes ago");
    expect(f.relativeTime(now - 24 * 3_600_000, now)).toBe("yesterday");
    expect(f.relativeTime(now + 3 * 7 * 24 * 3_600_000, now)).toBe("in 3 weeks");
  });
});

describe("i18n.format follows the locale signal", () => {
  test("switches with setLocale", () => {
    const i18n = createI18n({ locale: "pt-BR", timeZone: "UTC" });
    expect(i18n.format.time(afternoon)).toBe("14h30");
    expect(plain(i18n.format.currency(5))).toBe("R$ 5,00");
    i18n.setLocale("en");
    expect(plain(i18n.format.time(afternoon))).toBe("2:30 PM");
    expect(i18n.format.currency(5)).toBe("$5.00");
  });
});
