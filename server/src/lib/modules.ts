import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgoraModule } from "./module.ts";

const modulesDir = new URL("../modules/", import.meta.url);
const packsDir = new URL("../packs/", import.meta.url);

async function discover(dirUrl: URL, entryName: string, ext: string, label: string): Promise<AgoraModule[]> {
  const dir = fileURLToPath(dirUrl);
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const found: AgoraModule[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = `${dir}${entry.name}/${entryName}${ext}`;
    if (!existsSync(file)) continue;
    const imported = (await import(pathToFileURL(file).href)) as { default?: AgoraModule };
    if (!imported.default?.name) throw new Error(`El ${label} ${entry.name} no exporta un AgoraModule por defecto.`);
    found.push(imported.default);
  }
  return found;
}

/**
 * Descubre src/modules/<nombre>/module.(ts|js) y los packs de departamento
 * src/packs/<nombre>/pack.(ts|js), y los ordena por order y nombre.
 */
export async function loadModules(): Promise<AgoraModule[]> {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const modules = [
    ...(await discover(modulesDir, "module", ext, "módulo")),
    ...(await discover(packsDir, "pack", ext, "pack"))
  ];
  const names = new Set<string>();
  for (const module of modules) {
    if (names.has(module.name)) throw new Error(`Hay dos módulos llamados ${module.name}.`);
    names.add(module.name);
  }
  return modules.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.name.localeCompare(b.name));
}
