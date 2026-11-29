import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { badRequest, forbidden } from "../../../lib/errors.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { safeRelativePath } from "../sandbox/runner.ts";

/**
 * Lectura del checkout local de la sala. La raíz sale de config.localRoot
 * (la fija el arranque para AI Factory). No escribe, no sigue enlaces y no abre
 * secretos ni la base embebida.
 */

const DENIED = /(^|\/)\.env($|\.)|(^|\/)\.git(\/|$)|(^|\/)node_modules(\/|$)|(^|\/)\.data(\/|$)|(^|\/)[^/]+\.(pem|key|pfx|p12)$|(^|\/)id_rsa($|\.)|(^|\/)credentials\.json$/i;

function localRoot(ctx: ToolContext): string {
  const configured = typeof ctx.config.localRoot === "string" ? ctx.config.localRoot.trim() : "";
  if (!configured) throw forbidden("Esta sala no tiene un repositorio local (localRoot).");
  let root: string;
  try {
    root = realpathSync(resolve(configured));
  } catch {
    throw forbidden("El repositorio local configurado no existe.");
  }
  if (!statSync(root).isDirectory()) throw forbidden("localRoot no es un directorio.");
  return root;
}

function denied(path: string): boolean {
  return DENIED.test(path.replace(/\\/g, "/"));
}

function staysInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function resolveInside(root: string, path: string): string {
  const safe = safeRelativePath(path);
  if (denied(safe)) throw forbidden(`No se lee «${safe}»: es un secreto o una carpeta excluida.`);
  const target = resolve(root, ...safe.split("/"));
  let real = target;
  try {
    real = realpathSync(target);
  } catch {
    // El archivo puede no existir: igual hay que comprobar que no se escapa.
  }
  if (!staysInside(root, real)) throw forbidden("La ruta sale del repositorio local.");
  return real;
}

interface Entry { path: string; type: "blob" | "tree" }

function walk(dir: string, prefix: string, out: Entry[], limit: number) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (denied(path) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      out.push({ path, type: "tree" });
      walk(join(dir, entry.name), path, out, limit);
    } else if (entry.isFile()) {
      out.push({ path, type: "blob" });
    }
  }
}

registerTool({
  id: "local.read_tree",
  name: "Repo local: ver archivos",
  description: "Lista el checkout local de la sala (sólo lectura). Omite .git, node_modules, .env y server/.data.",
  category: "repo",
  risk: "read",
  input: z.object({ prefix: z.string().max(400).optional() }),
  async handler(input, ctx) {
    const root = localRoot(ctx);
    const start = input.prefix ? resolveInside(root, input.prefix) : root;
    if (!statSync(start, { throwIfNoEntry: false })?.isDirectory()) {
      throw badRequest("not_a_directory", "El prefijo no es una carpeta del repositorio local.");
    }
    const entries: Entry[] = [];
    const prefix = input.prefix ? safeRelativePath(input.prefix) : "";
    walk(start, prefix, entries, 1000);
    return {
      data: { entries, truncated: entries.length >= 1000 },
      summary: `Checkout local${prefix ? ` (${prefix})` : ""}: ${entries.length} entradas.`
    };
  }
});

registerTool({
  id: "local.read_file",
  name: "Repo local: leer un archivo",
  description: "Lee un archivo del checkout local de la sala. No abre secretos, claves, .env, .git, node_modules ni la base local.",
  category: "repo",
  risk: "read",
  input: z.object({ path: z.string().min(1).max(400) }),
  async handler(input, ctx) {
    const root = localRoot(ctx);
    const target = resolveInside(root, input.path);
    const info = statSync(target, { throwIfNoEntry: false });
    if (!info?.isFile()) throw badRequest("file_not_found", `No existe ${input.path} en el checkout local.`);
    if (info.size > 1_000_000) throw badRequest("file_too_large", `«${input.path}» pesa demasiado para leerlo acá.`);
    const bytes = readFileSync(target);
    if (bytes.includes(0)) throw badRequest("binary_file", `«${input.path}» es binario. No lo leo.`);
    const content = bytes.toString("utf8");
    const shown = content.slice(0, 100_000);
    return {
      data: { path: safeRelativePath(input.path), content: shown, truncated: content.length > shown.length, size: info.size },
      summary: `Leí ${safeRelativePath(input.path)} del checkout local (${info.size} bytes).`
    };
  }
});
