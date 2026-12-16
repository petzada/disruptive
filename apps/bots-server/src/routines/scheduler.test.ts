import { expect, test } from "bun:test";
import { nextCronTime } from "./cron.ts";

test("listas, faixas, passos, domingo e dia do mês ou da semana no fuso local", () => {
  const now = new Date("2026-01-02T11:00:00Z");
  expect(nextCronTime("0,15 8-18/2 * * 1-5", "America/Sao_Paulo", now).toISOString()).toBe("2026-01-02T11:15:00.000Z");
  expect(nextCronTime("0 8 10 * 7", "UTC", now).toISOString()).toBe("2026-01-04T08:00:00.000Z");
  expect(nextCronTime("0 0 29 2 *", "UTC", new Date("2096-03-01Z")).toISOString()).toBe("2104-02-29T00:00:00.000Z");
  for (const expression of [
    "* * * * *",
    "*/4 * * * *",
    "0,58 * * * *",
    "0 24 * * *",
    "0 0 * *",
    "0 0 31 2 *",
    "*/0 * * * *",
  ]) {
    expect(() => nextCronTime(expression, "UTC", now)).toThrow();
  }
  expect(() => nextCronTime("0 0 * * *", "Invalid/Zone", now)).toThrow();
});

test("horário de verão avança na lacuna e não repete a hora ambígua", () => {
  const zone = "America/New_York";
  expect(nextCronTime("30 2 * * *", zone, new Date("2026-03-08T06:59Z")).toISOString()).toBe(
    "2026-03-08T07:00:00.000Z",
  );
  expect(nextCronTime("30 1 * * *", zone, new Date("2026-11-01T05:30Z")).toISOString()).toBe(
    "2026-11-02T06:30:00.000Z",
  );
});
