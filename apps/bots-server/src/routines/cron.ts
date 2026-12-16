import { dayNumber, fromDayNumber, zonedParts, zonedTimeForward } from "./rrule.ts";
import { RoutineError } from "./store.ts";

export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part.trim());
    if (!m || (m[1] === "*" && m[2])) throw new RoutineError();
    const step = m[3] ? Number(m[3]) : 1;
    let from: number;
    let to: number;
    if (m[1] === "*") {
      from = min;
      to = max;
    } else {
      from = Number(m[1]);
      to = m[2] ? Number(m[2]) : m[3] ? max : from;
    }
    if (from < min || to > max || from > to || step < 1) throw new RoutineError();
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (expression.length > 160 || parts.length !== 5) throw new RoutineError();
  const [mi = "", h = "", d = "", mo = "", w = ""] = parts;
  const weekdays = field(w, 0, 7);
  if (weekdays.has(7)) {
    weekdays.delete(7);
    weekdays.add(0);
  }
  return {
    minutes: field(mi, 0, 59),
    hours: field(h, 0, 23),
    days: field(d, 1, 31),
    months: field(mo, 1, 12),
    weekdays,
    dayRestricted: d !== "*",
    weekdayRestricted: w !== "*",
  };
}

// A criação já valida o intervalo. Repete a guarda para configurações persistidas.
export function nextCronTime(expression: string, timeZone: string, after: Date) {
  if (!timeZone || /^[+-]/.test(timeZone)) throw new RoutineError();
  const spec = parseCron(expression);
  const times = [...spec.hours].flatMap((h) => [...spec.minutes].map((m) => h * 60 + m)).sort((a, b) => a - b);
  if (times.some((t, i) => t - (times[i - 1] ?? (times.at(-1) ?? 0) - 1440) < 5)) throw new RoutineError();
  const p = zonedParts(after, timeZone);
  const start = dayNumber(p.year, p.month, p.day);
  // Oito anos cobrem fevereiro bissexto mesmo na virada de um século não bissexto.
  for (let i = 0; i < 8 * 366; i++) {
    const { y, m, d, weekday } = fromDayNumber(start + i);
    if (!spec.months.has(m)) continue;
    const day = spec.days.has(d),
      week = spec.weekdays.has(weekday);
    if (!(spec.dayRestricted && spec.weekdayRestricted ? day || week : day && week)) continue;
    for (const t of times) {
      if (i === 0 && t <= p.hour * 60 + p.minute) continue;
      const at = zonedTimeForward(y, m, d, Math.floor(t / 60), t % 60, timeZone);
      if (at && at > after) return at;
    }
  }
  throw new RoutineError();
}
