import type { Db } from "../../lib/db.ts";
import { loadModules } from "../../lib/modules.ts";

/** Lo que dejó el seed de la demo (ids por clave), para que cada pack siembre lo suyo encima. */
export interface DemoSeed {
  orgId: string;
  otherOrgId: string;
  users: Record<string, string>;
  agents: Record<string, string>;
  rooms: Record<string, string>;
  artifacts: Record<string, string>;
  samples?: boolean;
}

export type PackSeed = (db: Db, seed: DemoSeed) => Promise<void>;

const seeds = new Map<string, PackSeed>();

/** Un pack registra su siembra de demostración; corre después del seed base, en orden de nombre. */
export function registerPackSeed(name: string, seed: PackSeed): void {
  if (seeds.has(name)) throw new Error(`El pack ${name} ya registró su seed.`);
  seeds.set(name, seed);
}

/** Importa módulos y packs (registran sus piezas al importarse) y corre sus seeds. */
export async function runPackSeeds(db: Db, seed: DemoSeed): Promise<string[]> {
  await loadModules();
  const names = [...seeds.keys()].sort();
  for (const name of names) await seeds.get(name)!(db, seed);
  return names;
}
