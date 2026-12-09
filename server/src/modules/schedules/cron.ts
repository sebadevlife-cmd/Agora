/**
 * Cron de 5 campos (minuto hora día-del-mes mes día-de-la-semana) evaluado en una zona IANA.
 * Admite *, listas, rangos, pasos (*\/15, 1-5/2), nombres (JAN, MON-FRI) y 7 = domingo.
 * Día del mes y día de la semana restringidos a la vez se combinan con OR (como Vixie cron).
 *
 * Horario de verano:
 * - Hora inexistente (el reloj salta 02:00 → 03:00): la franja corre en el primer instante
 *   válido posterior (02:30 → 03:30 hora de verano), una sola vez.
 * - Hora repetida (03:00 → 02:00): corre sólo en la primera ocurrencia.
 */

export interface CronSpec {
  source: string;
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

export class CronError extends Error {}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function parseField(field: string, min: number, max: number, names?: string[]): Set<number> {
  const values = new Set<number>();
  const value = (token: string) => {
    const upper = token.toUpperCase();
    const named = names?.indexOf(upper) ?? -1;
    if (named >= 0) return named + (names === MONTHS ? 1 : 0);
    if (!/^\d+$/.test(token)) throw new CronError(`Valor inválido «${token}».`);
    return Number(token);
  };
  for (const part of field.split(",")) {
    const [range, stepText] = part.split("/");
    if (range === undefined || range === "") throw new CronError(`Campo inválido «${field}».`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new CronError(`Paso inválido en «${part}».`);
    let start: number;
    let end: number;
    if (range === "*") {
      start = min;
      end = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-");
      start = value(a!);
      end = value(b!);
    } else {
      start = value(range);
      end = stepText === undefined ? start : max;
    }
    if (start < min || end > max || start > end) throw new CronError(`Fuera de rango en «${part}» (${min}-${max}).`);
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *"
};

export function parseCron(source: string): CronSpec {
  const expanded = MACROS[source.trim().toLowerCase()] ?? source.trim();
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) throw new CronError("La expresión cron necesita 5 campos: minuto hora día mes día-de-la-semana.");
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  const weekdays = parseField(dow, 0, 7, WEEKDAYS);
  if (weekdays.has(7)) {
    weekdays.delete(7);
    weekdays.add(0);
  }
  return {
    source,
    minutes: parseField(m, 0, 59),
    hours: parseField(h, 0, 23),
    days: parseField(dom, 1, 31),
    months: parseField(mon, 1, 12, MONTHS),
    weekdays,
    dayRestricted: dom !== "*" && !dom.startsWith("*/"),
    weekdayRestricted: dow !== "*" && !dow.startsWith("*/")
  };
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric"
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Hora de pared en la zona, codificada como milisegundos "UTC ingenuos". */
export function wallClock(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}

const offsetAt = (instant: number, timeZone: string) => wallClock(instant, timeZone) - Math.floor(instant / 1000) * 1000;

/**
 * Primer instante cuya hora de pared es `wall`, o el primer instante válido después del
 * salto si `wall` cae en el hueco del cambio de hora.
 */
export function wallToInstant(wall: number, timeZone: string): number {
  const candidates = new Set<number>();
  for (const probe of [wall - 36 * 3_600_000, wall, wall + 36 * 3_600_000]) {
    candidates.add(wall - offsetAt(probe, timeZone));
  }
  const exact = [...candidates].filter((instant) => wallClock(instant, timeZone) === wall).sort((a, b) => a - b);
  if (exact.length) return exact[0]!;
  // Hueco: con el offset previo al salto, el instante ya cae en el horario nuevo.
  const before = wall - offsetAt(wall - 36 * 3_600_000, timeZone);
  const after = wall - offsetAt(wall + 36 * 3_600_000, timeZone);
  return Math.max(before, after);
}

function dayMatches(spec: CronSpec, wallDay: Date): boolean {
  if (!spec.months.has(wallDay.getUTCMonth() + 1)) return false;
  const dom = spec.days.has(wallDay.getUTCDate());
  const dow = spec.weekdays.has(wallDay.getUTCDay());
  if (spec.dayRestricted && spec.weekdayRestricted) return dom || dow;
  if (spec.dayRestricted) return dom;
  if (spec.weekdayRestricted) return dow;
  return dom && dow;
}

const sorted = (set: Set<number>) => [...set].sort((a, b) => a - b);

/** Próxima franja estrictamente posterior a `after`, o null si no hay en los próximos 5 años. */
export function nextRun(spec: CronSpec, timeZone: string, after: Date): Date | null {
  const afterMs = after.getTime();
  const hours = sorted(spec.hours);
  const minutes = sorted(spec.minutes);
  const startWall = wallClock(afterMs, timeZone);
  const day = new Date(startWall);
  day.setUTCHours(0, 0, 0, 0);
  // Un día antes por si un hueco de DST adelanta una franja de ayer.
  day.setUTCDate(day.getUTCDate() - 1);
  for (let i = 0; i < 366 * 5; i += 1, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!dayMatches(spec, day)) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const wall = day.getTime() + hour * 3_600_000 + minute * 60_000;
        if (wall < startWall - 2 * 3_600_000) continue;
        const instant = wallToInstant(wall, timeZone);
        if (instant > afterMs) return new Date(instant);
      }
    }
  }
  return null;
}

/** Las próximas n franjas (vista previa en la interfaz). */
export function upcoming(spec: CronSpec, timeZone: string, from: Date, count: number): Date[] {
  const result: Date[] = [];
  let cursor = from;
  while (result.length < count) {
    const next = nextRun(spec, timeZone, cursor);
    if (!next) break;
    result.push(next);
    cursor = next;
  }
  return result;
}
