import { copyFile, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Queryable, Row } from "./db.ts";

/** Un volcado cada 15 minutos. */
export const DEFAULT_BACKUP_INTERVAL_MS = 900_000;
/** Conservar las últimas copias de intervalo (~12 h). */
export const INTERVAL_KEEP = 48;
/** Conservar una copia por día natural durante este número de días. */
export const DAILY_KEEP_DAYS = 14;

const INTERVAL_RE = /^agora-interval-(\d{8})-(\d{6})\.sql$/;
const DAILY_RE = /^agora-daily-(\d{8})\.sql$/;

export interface BackupController {
  /** Cancela el temporizador y escribe una última copia si no hay otra en curso. */
  stop(): Promise<void>;
}

export interface StartBackupsOptions {
  directory: string;
  intervalMs?: number;
  disabled?: boolean;
  keepInterval?: number;
  keepDailyDays?: number;
  log?: (line: string) => void;
  now?: () => Date;
}

/**
 * Volcado lógico por la conexión ya abierta.
 * PGlite expone `dumpDataDir`, pero eso empaqueta el directorio PGDATA (el mismo
 * tipo de copia que corrompió el WAL). Aquí el archivo es SQL generado con consultas.
 */
export function startLogicalBackups(db: Queryable, options: StartBackupsOptions): BackupController {
  const log = options.log ?? (() => undefined);
  if (options.disabled) {
    return { async stop() {} };
  }
  const intervalMs = sanitizeInterval(options.intervalMs);
  const now = options.now ?? (() => new Date());
  let stopped = false;
  let inflight: Promise<void> | null = null;

  const run = (wait: boolean): Promise<void> => {
    if (inflight) return wait ? inflight : Promise.resolve();
    const job = dumpOnce(db, options.directory, {
      keepInterval: options.keepInterval,
      keepDailyDays: options.keepDailyDays,
      log,
      now
    }).then(() => {}).finally(() => {
      if (inflight === job) inflight = null;
    });
    inflight = job;
    return job;
  };

  const timer = setInterval(() => {
    if (stopped) return;
    void run(false);
  }, intervalMs);
  timer.unref?.();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await run(true);
    }
  };
}

export async function dumpOnce(
  db: Queryable,
  directory: string,
  options: {
    keepInterval?: number;
    keepDailyDays?: number;
    log?: (line: string) => void;
    now?: () => Date;
  } = {}
): Promise<string | undefined> {
  const log = options.log ?? (() => undefined);
  const now = (options.now ?? (() => new Date()))();
  try {
    await mkdir(directory, { recursive: true });
    const stamp = stampDate(now);
    const clock = stampClock(now);
    const finalName = `agora-interval-${stamp}-${clock}.sql`;
    const finalPath = join(directory, finalName);
    const tmpPath = join(directory, `.${finalName}.${process.pid}.tmp`);
    await writeSqlDump(db, tmpPath);
    await rename(tmpPath, finalPath);
    const dailyName = `agora-daily-${stamp}.sql`;
    const dailyPath = join(directory, dailyName);
    const names = await readdir(directory);
    if (!names.includes(dailyName)) await copyFile(finalPath, dailyPath);
    await pruneBackupDir(directory, now, options.keepInterval ?? INTERVAL_KEEP, options.keepDailyDays ?? DAILY_KEEP_DAYS);
    log(`Copia de seguridad escrita en ${finalPath}`);
    return finalPath;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`No se pudo escribir la copia de seguridad: ${message}`);
    return undefined;
  }
}

/** Escribe INSERTs de las tablas de `public` a través de la conexión abierta. */
export async function writeSqlDump(db: Queryable, filePath: string): Promise<void> {
  const tables = await listPublicTables(db);
  const handle = await open(filePath, "w");
  try {
    await handle.write(
      "-- Copia lógica de Ágora. Solo datos del esquema public; el esquema está en las migraciones.\n" +
        "-- Restaurar con el servidor detenido: en server/, npm run db:restore -- --from <este-archivo>.\n" +
        "-- El script migra una base nueva, conserva el historial de migraciones y no borra la base anterior.\n" +
        "BEGIN;\n" +
        "SET session_replication_role = replica;\n"
    );
    if (tables.length) {
      const list = tables.map((table) => quoteIdent(table.name)).join(", ");
      await handle.write(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE;\n`);
    }
    for (const table of tables) {
      const rows = await db.query<Row>(`SELECT * FROM ${quoteIdent(table.schema)}.${quoteIdent(table.name)}`);
      if (!rows.length) continue;
      const cols = table.columns.map((column) => quoteIdent(column.name)).join(", ");
      for (const row of rows) {
        const values = table.columns.map((column) => sqlLiteral(row[column.name], column.dataType)).join(", ");
        await handle.write(
          `INSERT INTO ${quoteIdent(table.schema)}.${quoteIdent(table.name)} (${cols}) VALUES (${values});\n`
        );
      }
    }
    await handle.write("SET session_replication_role = DEFAULT;\nCOMMIT;\n");
  } finally {
    await handle.close();
  }
}

interface DumpColumn {
  name: string;
  dataType: string;
}

interface DumpTable {
  schema: string;
  name: string;
  columns: DumpColumn[];
}

async function listPublicTables(db: Queryable): Promise<DumpTable[]> {
  const rows = await db.query<{ table_name: string; column_name: string; data_type: string; udt_name: string }>(
    `SELECT c.table_name, c.column_name, c.data_type, c.udt_name
     FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.ordinal_position`
  );
  const tables = new Map<string, DumpTable>();
  for (const row of rows) {
    let table = tables.get(row.table_name);
    if (!table) {
      table = { schema: "public", name: row.table_name, columns: [] };
      tables.set(row.table_name, table);
    }
    const dataType = row.data_type === "ARRAY" ? `${row.udt_name}[]` : row.data_type === "USER-DEFINED" ? row.udt_name : row.data_type;
    table.columns.push({ name: row.column_name, dataType });
  }
  return [...tables.values()];
}

export interface TableCount {
  table: string;
  rows: number;
}

/** Cuenta las filas de cada tabla de public. No modifica la base. */
export async function tableCounts(db: Queryable): Promise<TableCount[]> {
  const tables = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`
  );
  const counts: TableCount[] = [];
  for (const { table_name } of tables) {
    const [row] = await db.query<{ count: number | string }>(
      `SELECT count(*)::int AS count FROM "public".${quoteIdent(table_name)}`
    );
    counts.push({ table: table_name, rows: Number(row?.count ?? 0) });
  }
  return counts;
}

/** Cuenta los INSERT por tabla de un volcado lógico de writeSqlDump. */
export function countDumpRows(sql: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const insert = /INSERT INTO "public"\."((?:[^"]|"")+)"\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = insert.exec(sql))) {
    const table = match[1]!.replaceAll('""', '"');
    counts[table] = (counts[table] ?? 0) + 1;
  }
  return counts;
}

export interface SequenceState {
  table: string;
  column: string;
  sequence: string;
  lastValue: string;
  isCalled: boolean;
  max: string;
  stale: boolean;
}

/** Revisa todas las secuencias de columnas identidad o serial respecto del máximo actual. */
export async function inspectSequences(db: Queryable): Promise<SequenceState[]> {
  const columns = await db.query<{ table_name: string; column_name: string; sequence: string | null }>(
    `SELECT c.table_name, c.column_name,
            pg_get_serial_sequence(format('%I.%I', c.table_schema, c.table_name), c.column_name) AS sequence
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND (c.is_identity = 'YES' OR c.column_default LIKE 'nextval(%')
      ORDER BY c.table_name, c.ordinal_position`
  );
  const states: SequenceState[] = [];
  for (const column of columns) {
    if (!column.sequence) continue;
    const [maxRow] = await db.query<{ max: string | null }>(
      `SELECT COALESCE(MAX(${quoteIdent(column.column_name)}), 0)::text AS max
         FROM "public".${quoteIdent(column.table_name)}`
    );
    const [seqRow] = await db.query<{ last_value: string; is_called: boolean }>(
      `SELECT last_value::text AS last_value, is_called FROM ${column.sequence}`
    );
    const max = String(maxRow?.max ?? "0");
    const lastValue = String(seqRow?.last_value ?? "1");
    const isCalled = Boolean(seqRow?.is_called);
    const next = isCalled ? BigInt(lastValue) + 1n : BigInt(lastValue);
    states.push({
      table: column.table_name,
      column: column.column_name,
      sequence: column.sequence,
      lastValue,
      isCalled,
      max,
      stale: next <= BigInt(max)
    });
  }
  return states;
}

/** Deja cada secuencia en max(columna) + 1 para que el próximo INSERT no choque. */
export async function resetSequences(db: Queryable): Promise<number> {
  const states = await inspectSequences(db);
  for (const state of states) {
    const target = BigInt(state.max) + 1n;
    await db.query("SELECT setval($1::regclass, $2::bigint, false)", [state.sequence, target.toString()]);
  }
  return states.length;
}

export function selectBackupsToDelete(
  names: readonly string[],
  now: Date,
  keepInterval = INTERVAL_KEEP,
  keepDailyDays = DAILY_KEEP_DAYS
): string[] {
  const intervals = names.filter((name) => INTERVAL_RE.test(name)).sort();
  const extraIntervals = intervals.length > keepInterval ? intervals.slice(0, intervals.length - keepInterval) : [];
  const cutoff = startOfLocalDay(now);
  cutoff.setDate(cutoff.getDate() - (keepDailyDays - 1));
  const oldDailies = names.filter((name) => {
    const match = DAILY_RE.exec(name);
    if (!match) return false;
    return parseDay(match[1]!) < cutoff;
  });
  return [...extraIntervals, ...oldDailies];
}

export async function pruneBackupDir(
  directory: string,
  now = new Date(),
  keepInterval = INTERVAL_KEEP,
  keepDailyDays = DAILY_KEEP_DAYS
): Promise<string[]> {
  const names = await readdir(directory);
  const doomed = selectBackupsToDelete(names, now, keepInterval, keepDailyDays);
  await Promise.all(doomed.map((name) => rm(join(directory, name), { force: true })));
  return doomed;
}

function sanitizeInterval(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BACKUP_INTERVAL_MS;
  if (!Number.isFinite(value) || value < 1000) return DEFAULT_BACKUP_INTERVAL_MS;
  return value;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function sqlLiteral(value: unknown, dataType: string): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return quoteText(value.toISOString());
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `'\\x${Buffer.from(value).toString("hex")}'`;
  }
  const arrayType = dataType.endsWith("[]") ? dataType.slice(0, -2) : "";
  if (arrayType && Array.isArray(value)) {
    return `ARRAY[${value.map((item) => sqlLiteral(item, arrayType)).join(", ")}]`;
  }
  if (dataType === "json" || dataType === "jsonb") {
    const json = typeof value === "string" ? value : JSON.stringify(value);
    return `${quoteText(json)}::${dataType}`;
  }
  if (typeof value === "object") return `${quoteText(JSON.stringify(value))}::jsonb`;
  if (isNumericType(dataType) && typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return value;
  return quoteText(String(value));
}

function isNumericType(dataType: string): boolean {
  return (
    dataType === "smallint" ||
    dataType === "integer" ||
    dataType === "bigint" ||
    dataType === "numeric" ||
    dataType === "decimal" ||
    dataType === "real" ||
    dataType === "double precision"
  );
}

function stampDate(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function stampClock(date: Date): string {
  return `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function parseDay(stamp: string): Date {
  return new Date(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)));
}
