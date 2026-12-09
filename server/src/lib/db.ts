import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { Config } from "./config.ts";

export type Row = Record<string, unknown>;

/**
 * Superficie mínima común a pg y PGlite. Los repos sólo usan esto.
 * Convenciones: los parámetros jsonb se pasan con JSON.stringify y `$n::jsonb`;
 * int8/bigint vuelve siempre como string (cursores, seq).
 */
export interface Queryable {
  query<T = Row>(text: string, params?: readonly unknown[]): Promise<T[]>;
  /** Ejecuta SQL con varias sentencias y sin parámetros (migraciones). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  readonly kind: "pg" | "pglite";
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** LISTEN en un canal; devuelve la función para dejar de escuchar. */
  listen(channel: string, onNotify: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export async function one<T>(promise: Promise<T[]>): Promise<T> {
  const rows = await promise;
  if (!rows[0]) throw new Error("Se esperaba una fila y la consulta no devolvió ninguna.");
  return rows[0];
}

export async function maybeOne<T>(promise: Promise<T[]>): Promise<T | undefined> {
  return (await promise)[0];
}

export const json = (value: unknown): string => JSON.stringify(value);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export async function createDb(config: Pick<Config, "databaseUrl" | "pgliteDir">): Promise<Db> {
  if (config.databaseUrl) return createPgDb(config.databaseUrl);
  return createPgliteDb(config.pgliteDir);
}

export function createPgDb(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on("error", () => {
    // Un cliente ocioso que se cae no debe tumbar el proceso; pg lo reemplaza.
  });
  const wrap = (client: pg.Pool | pg.PoolClient): Queryable => ({
    async query<T>(text: string, params: readonly unknown[] = []) {
      const result = await client.query(text, params as unknown[]);
      return result.rows as T[];
    },
    async exec(sql: string) {
      await client.query(sql);
    }
  });
  const base = wrap(pool);
  return {
    kind: "pg",
    query: base.query,
    exec: base.exec,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(wrap(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async listen(channel, onNotify) {
      const client = new pg.Client({ connectionString });
      client.on("error", () => undefined);
      await client.connect();
      client.on("notification", (message) => {
        if (message.channel === channel) onNotify(message.payload ?? "");
      });
      await client.query(`LISTEN ${pg.escapeIdentifier(channel)}`);
      return async () => {
        await client.end().catch(() => undefined);
      };
    },
    async close() {
      await pool.end();
    }
  };
}

export async function createPgliteDb(dataDir = "memory://"): Promise<Db> {
  if (!dataDir.startsWith("memory://")) mkdirSync(dataDir, { recursive: true });
  // int8 como string, igual que pg.
  const db = await PGlite.create(dataDir, { parsers: { 20: (value: string) => value } });
  const wrap = (client: Pick<PGlite, "query" | "exec">): Queryable => ({
    async query<T>(text: string, params: readonly unknown[] = []) {
      const result = await client.query<T>(text, params as unknown[]);
      return result.rows;
    },
    async exec(sql: string) {
      await client.exec(sql);
    }
  });
  const base = wrap(db);
  return {
    kind: "pglite",
    query: base.query,
    exec: base.exec,
    tx: (fn) => db.transaction((tx) => fn(wrap(tx))),
    async listen(channel, onNotify) {
      const unsubscribe = await db.listen(channel, onNotify);
      return async () => {
        if (!db.closed) await unsubscribe();
      };
    },
    async close() {
      if (!db.closed) await db.close();
    }
  };
}
