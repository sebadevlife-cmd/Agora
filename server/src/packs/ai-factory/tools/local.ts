import { spawn, type ChildProcess } from "node:child_process";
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

const CHECKS = {
  typecheck: { bin: ["node_modules", "typescript", "bin", "tsc"], args: ["--noEmit", "-p", "tsconfig.json"], timeoutMs: 120_000 },
  test: { bin: ["node_modules", "vitest", "vitest.mjs"], args: ["run", "--reporter=dot"], timeoutMs: 180_000 }
} as const;

interface CheckResult { exitCode: number | null; timedOut: boolean; output: string }
interface CheckFlight { id: symbol; check: keyof typeof CHECKS; cwd: string; startedAt: number; promise: Promise<CheckResult> }

let flight: CheckFlight | null = null;
let lastCheck: { check: keyof typeof CHECKS; cwd: string; at: number; result: CheckResult } | null = null;
const CHECK_CACHE_MS = 90_000;

function checkTimeout(check: keyof typeof CHECKS): number {
  const override = Number(process.env.AGORA_CHECK_TIMEOUT_MS);
  return Number.isFinite(override) && override >= 200 ? override : CHECKS[check].timeoutMs;
}

function stopChild(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { shell: false, windowsHide: true });
  } else {
    child.kill();
  }
}

function tail(text: string, max = 6_000) {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

/** Corre typecheck o la suite en server/ del checkout. No hereda secretos ni la base que está sirviendo. */
function runServerCheck(cwd: string, check: keyof typeof CHECKS): Promise<CheckResult> {
  const spec = CHECKS[check];
  const bin = join(cwd, ...spec.bin);
  if (!statSync(bin, { throwIfNoEntry: false })?.isFile()) {
    throw badRequest("check_unavailable", `No está instalado ${spec.bin.join("/")} en server/.`);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.CI = "1";
  env.NODE_ENV = "test";
  const timeoutMs = checkTimeout(check);
  return new Promise((resolveOut) => {
    const child = spawn(process.execPath, [bin, ...spec.args], { cwd, env, shell: false, windowsHide: true });
    let output = "";
    let timedOut = false;
    let settled = false;
    const take = (chunk: Buffer) => {
      if (output.length < 80_000) output += chunk.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild(child);
    }, timeoutMs);
    const hard = setTimeout(() => finish(null), timeoutMs + 5_000);
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hard);
      resolveOut({ exitCode, timedOut, output: tail(output) });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

function sameCheck(check: keyof typeof CHECKS, cwd: string, current: { check: keyof typeof CHECKS; cwd: string } | null): boolean {
  return current?.check === check && current.cwd === cwd;
}

function checkSummary(check: keyof typeof CHECKS, result: CheckResult, reuse: "fresh" | "shared" | "cached"): string {
  const passed = result.exitCode === 0 && !result.timedOut;
  const reuseNote = reuse === "shared"
    ? " Es la corrida que ya estaba en marcha: no la repitas."
    : reuse === "cached"
      ? " Es el resultado de hace un momento: no la relances."
      : "";
  if (passed) return `server/ ${check}: código 0.${reuseNote}`;
  const why = result.timedOut ? "se cortó porque seguía ocupada y el entorno quedó libre" : `código ${result.exitCode ?? "sin salida"}`;
  return `server/ ${check}: ${why}. No pasó.${reuseNote} No armes otro chequeo igual: corregí el error o informá este resultado una sola vez.`;
}

registerTool({
  id: "local.check",
  name: "Checkout local: pruebas o tipos",
  description: "Corre npm run typecheck o npm test en server/ de este checkout. No modifica el código ni usa la base que está sirviendo. Código distinto de 0 es un fallo: no lo informes como aprobado.",
  category: "repo",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({ check: z.enum(["typecheck", "test"]) }),
  async handler(input, ctx) {
    const serverDir = join(localRoot(ctx), "server");
    if (!statSync(join(serverDir, "package.json"), { throwIfNoEntry: false })?.isFile()) {
      throw badRequest("not_a_checkout", "Este checkout no tiene server/package.json.");
    }
    return joinCheck(serverDir, input.check);
  }
});

function cachedCheck(check: keyof typeof CHECKS, cwd: string, now: number) {
  if (!sameCheck(check, cwd, lastCheck) || now - lastCheck!.at >= CHECK_CACHE_MS) return null;
  const result = lastCheck!.result;
  const passed = result.exitCode === 0 && !result.timedOut;
  return {
    data: { check, exitCode: result.exitCode, timedOut: result.timedOut, passed, output: result.output, reused: "cached" as const },
    summary: checkSummary(check, result, "cached")
  };
}

async function joinCheck(cwd: string, check: keyof typeof CHECKS): Promise<{ data: Record<string, unknown>; summary: string }> {
  const now = Date.now();
  if (flight && now - flight.startedAt > checkTimeout(flight.check) + 5_000) flight = null;
  const cached = cachedCheck(check, cwd, now);
  if (!flight && cached) return cached;
  let created = false;
  if (!flight) {
    created = true;
    const id = Symbol("check");
    const promise = runServerCheck(cwd, check);
    flight = { id, check, cwd, startedAt: now, promise };
  }
  if (!sameCheck(check, cwd, flight)) {
    await flight.promise;
    return joinCheck(cwd, check);
  }
  const current = flight;
  try {
    const result = await current.promise;
    if (created && !result.timedOut) lastCheck = { check, cwd, at: Date.now(), result };
    const passed = result.exitCode === 0 && !result.timedOut;
    const reuse = created ? "fresh" : "shared";
    return { data: { check, exitCode: result.exitCode, timedOut: result.timedOut, passed, output: result.output, reused: reuse }, summary: checkSummary(check, result, reuse) };
  } finally {
    if (created && flight?.id === current.id) flight = null;
  }
}
