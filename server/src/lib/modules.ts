import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgoraModule } from "./module.ts";

const modulesDir = new URL("../modules/", import.meta.url);

/** Descubre src/modules/<nombre>/module.(ts|js) y los ordena por order y nombre. */
export async function loadModules(): Promise<AgoraModule[]> {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const dir = fileURLToPath(modulesDir);
  const entries = await readdir(dir, { withFileTypes: true });
  const modules: AgoraModule[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = `${dir}${entry.name}/module${ext}`;
    if (!existsSync(file)) continue;
    const imported = (await import(pathToFileURL(file).href)) as { default?: AgoraModule };
    if (!imported.default?.name) throw new Error(`El módulo ${entry.name} no exporta un AgoraModule por defecto.`);
    modules.push(imported.default);
  }
  const names = new Set<string>();
  for (const module of modules) {
    if (names.has(module.name)) throw new Error(`Hay dos módulos llamados ${module.name}.`);
    names.add(module.name);
  }
  return modules.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.name.localeCompare(b.name));
}
