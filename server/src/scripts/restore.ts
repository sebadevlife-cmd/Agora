import { existsSync } from "node:fs";
import { readdir, readFile, rename, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  countDumpRows,
  resetSequences,
  tableCounts
} from "../lib/backup.ts";
import { loadConfig, loadDotEnv, serverRoot } from "../lib/config.ts";
import { createPgliteDb } from "../lib/db.ts";
import { migrate } from "../lib/migrate.ts";

interface ParsedArgs {
  from?: string;
  help: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  let from: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--from") {
      from = argv[i + 1];
      if (!from) throw new Error("Falta la ruta después de --from.");
      i += 1;
    } else if (arg.startsWith("--from=")) {
      from = arg.slice("--from=".length);
      if (!from) throw new Error("Falta la ruta después de --from=.");
    } else {
      throw new Error(`Argumento desconocido: ${arg}`);
    }
  }
  return { from, help: false };
}

async function latestDailyBackup(): Promise<string> {
  const directory = resolve(serverRoot, ".data/backups");
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    throw new Error(`No existe la carpeta de copias ${directory}. Pasá --from <archivo>.`);
  }
  const dailies = names.filter((name) => /^agora-daily-\d{8}\.sql$/.test(name)).sort();
  if (!dailies.length) throw new Error(`No hay copias diarias en ${directory}. Pasá --from <archivo>.`);
  return join(directory, dailies.at(-1)!);
}

async function resolveInput(input: string): Promise<string> {
  const candidates = isAbsolute(input)
    ? [input]
    : [resolve(process.cwd(), input), resolve(serverRoot, input)];
  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Probar el siguiente candidato.
    }
  }
  throw new Error(`No existe el archivo de respaldo: ${input}`);
}

async function assertPortFree(host: string, port: number): Promise<void> {
  if (port === 0) {
    console.warn("PORT=0: no se puede comprobar el servidor por el puerto. Asegurate de tenerlo detenido.");
    return;
  }
  await new Promise<void>((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(`El puerto ${host}:${port} está en uso. Detené el servidor antes de restaurar.`));
      } else {
        reject(error);
      }
    });
    server.once("listening", () => server.close(() => resolvePromise()));
    server.listen(port, host);
  });
}

function stampNow(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function uniquePath(base: string): string {
  if (!existsSync(base)) return base;
  let index = 2;
  while (existsSync(`${base}-${index}`)) index += 1;
  return `${base}-${index}`;
}

function formatCounts(actual: Map<string, number>, names: string[]): string {
  return names
    .map((name) => `${name}: ${actual.get(name) ?? 0}`)
    .join(", ");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Uso: npm run db:restore -- [--from <archivo.sql>]");
    console.log("Sin --from usa la copia diaria más reciente de server/.data/backups.");
    return;
  }
  loadDotEnv();
  const config = loadConfig();
  if (config.databaseUrl) {
    throw new Error("db:restore sólo restaura PGlite. Desactivá DATABASE_URL o restaura con pg_dump/psql.");
  }
  if (config.pgliteDir.startsWith("memory://")) {
    throw new Error("db:restore necesita un PGLITE_DIR en disco.");
  }
  await assertPortFree(config.host, config.port);
  const inputPath = args.from ? await resolveInput(args.from) : await latestDailyBackup();
  const sql = await readFile(inputPath, "utf8");
  if (!sql.trim()) throw new Error(`El respaldo está vacío: ${inputPath}`);
  if (!sql.includes("BEGIN;") || !/INSERT INTO|TRUNCATE TABLE/.test(sql)) {
    throw new Error(`El archivo no parece una copia lógica de Ágora: ${inputPath}`);
  }
  const expected = countDumpRows(sql);
  const stamp = stampNow();
  const parent = dirname(config.pgliteDir);
  const prefix = basename(config.pgliteDir);
  const restoreDir = uniquePath(join(parent, `${prefix}-restore-${stamp}`));
  const previousDir = uniquePath(join(parent, `${prefix}-anterior-${stamp}`));

  console.log(`Restaurando ${inputPath}`);
  console.log(`Base nueva: ${restoreDir}`);
  let db: Awaited<ReturnType<typeof createPgliteDb>> | undefined;
  try {
    db = await createPgliteDb(restoreDir);
    const migrations = await migrate(db);
    const migrationRows = await db.query<{ name: string; checksum: string; applied_at: unknown }>(
      "SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name"
    );
    await db.exec(sql);
    // El volcado trae el historial de migraciones de su fecha; el esquema ya está en la última versión.
    await db.tx(async (q) => {
      await q.query("DELETE FROM schema_migrations");
      for (const row of migrationRows) {
        await q.query(
          "INSERT INTO schema_migrations (name, checksum, applied_at) VALUES ($1, $2, $3)",
          [row.name, row.checksum, row.applied_at]
        );
      }
    });
    const sequences = await resetSequences(db);
    const counts = await tableCounts(db);
    const actual = new Map(counts.map((item) => [item.table, item.rows]));
    const mismatches: string[] = [];
    const tables = new Set([...Object.keys(expected), ...actual.keys()]);
    for (const table of [...tables].sort()) {
      if (table === "schema_migrations") continue;
      const want = expected[table] ?? 0;
      const got = actual.get(table) ?? 0;
      if (want !== got) mismatches.push(`${table}: en el volcado ${want}, restaurado ${got}`);
    }
    if (mismatches.length) {
      throw new Error(`Los conteos no coinciden con el volcado:\n  ${mismatches.join("\n  ")}`);
    }
    await db.close();
    db = undefined;

    const hadPrevious = existsSync(config.pgliteDir);
    if (hadPrevious) {
      await rename(config.pgliteDir, previousDir);
      try {
        await rename(restoreDir, config.pgliteDir);
      } catch (error) {
        await rename(previousDir, config.pgliteDir).catch(() => undefined);
        throw error;
      }
    } else {
      await rename(restoreDir, config.pgliteDir);
    }

    console.log(
      `Restaurada en ${config.pgliteDir}: ${migrations.applied.length} migraciones, ` +
        `${sequences} secuencias ajustadas.`
    );
    console.log(`Filas: ${formatCounts(actual, ["room", "message", "agent", "desk_project", "desk_task", "job", "tool_approval"])}.`);
    if (hadPrevious) console.log(`Base anterior guardada en: ${previousDir} (no se borró).`);
  } finally {
    if (db) await db.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`No se pudo restaurar: ${message}`);
  process.exit(1);
});
