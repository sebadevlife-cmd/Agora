import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { badRequest } from "../../../lib/errors.ts";

/**
 * Ejecución aislada de pruebas y lint.
 *
 * El contrato (`SandboxRunner`) es independiente del aislamiento: en producción se
 * reemplaza con setSandboxRunner() por uno basado en contenedores, Firecracker o Vercel
 * Sandbox. La implementación local (`LocalProcessSandbox`) es para desarrollo:
 * - Sólo perfiles de una lista cerrada; el servidor arma el argv (nunca hay shell).
 * - Cada ejecución usa un directorio temporal propio que se borra al terminar.
 * - Node corre con el modelo de permisos (--permission): lee y escribe sólo en ese
 *   directorio, sin procesos hijos, workers, addons ni eval de strings.
 * - Sin red por defecto: un preload anula net/tls/dns/http/fetch/dgram.
 * - Límite de tiempo (mata el proceso), de memoria (V8) y de salida.
 * - Entorno vacío: ningún secreto ni variable del servidor llega al proceso.
 */

export interface SandboxFile {
  path: string;
  content: string;
}

export const SANDBOX_PROFILES = ["node-test", "node", "lint"] as const;
export type SandboxProfile = (typeof SANDBOX_PROFILES)[number];

export interface SandboxRequest {
  files: SandboxFile[];
  profile: SandboxProfile;
  /** node: script a ejecutar. node-test: archivos de prueba (por defecto, *.test.js y test/**). */
  entry?: string;
  args?: string[];
  timeoutMs?: number;
  memoryMb?: number;
  network?: boolean;
}

export interface SandboxResult {
  runner: string;
  profile: SandboxProfile;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  outputLimited: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface SandboxRunner {
  readonly name: string;
  run(request: SandboxRequest): Promise<SandboxResult>;
}

export const LIMITS = {
  maxFiles: 300,
  maxTotalBytes: 2 * 1024 * 1024,
  maxTimeoutMs: 120_000,
  defaultTimeoutMs: 30_000,
  maxMemoryMb: 512,
  defaultMemoryMb: 256,
  maxOutputBytes: 256 * 1024,
  maxArgs: 50
};

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Valida una ruta relativa: sin absolutas, unidades, `..`, flujos alternos ni nombres reservados de Windows. */
export function safeRelativePath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const bad = !path || path.length > 400 || isAbsolute(path) || /^[a-z]:/i.test(path) || normalized.startsWith("/") ||
    /[\u0000-\u001f:*?"<>|]/.test(normalized) ||
    parts.some((part) => !part || part === "." || part === ".." || RESERVED.test(part) || /[. ]$/.test(part)) ||
    parts[0]!.toLowerCase() === ".sandbox";
  if (bad) throw badRequest("sandbox_bad_path", `Ruta no permitida en el sandbox: «${path.slice(0, 120)}».`);
  return parts.join("/");
}

function inside(root: string, relative: string): string {
  const target = resolve(root, ...relative.split("/"));
  if (!target.startsWith(root + sep)) throw badRequest("sandbox_bad_path", `La ruta «${relative}» sale del directorio de trabajo.`);
  return target;
}

const NETWORK_GUARD = `"use strict";
const deny = (what) => function () { const e = new Error("Red deshabilitada en el sandbox (" + what + ")."); e.code = "ERR_SANDBOX_NETWORK"; throw e; };
const net = require("node:net");
net.connect = net.createConnection = deny("net.connect");
net.Socket.prototype.connect = deny("socket.connect");
net.createServer = deny("net.createServer");
const tls = require("node:tls");
tls.connect = deny("tls.connect");
for (const name of ["node:http", "node:https", "node:http2"]) {
  const mod = require(name);
  for (const fn of ["request", "get", "connect", "createServer", "createSecureServer"]) if (typeof mod[fn] === "function") mod[fn] = deny(name + "." + fn);
}
const dns = require("node:dns");
for (const fn of Object.keys(dns)) if (typeof dns[fn] === "function" && fn !== "Resolver") dns[fn] = deny("dns." + fn);
if (dns.promises) for (const fn of Object.keys(dns.promises)) if (typeof dns.promises[fn] === "function") dns.promises[fn] = deny("dns." + fn);
require("node:dgram").createSocket = deny("dgram");
globalThis.fetch = deny("fetch");
globalThis.WebSocket = undefined;
globalThis.EventSource = undefined;
`;

function testIsolationSupported(): boolean {
  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  return major > 22 || (major === 22 && minor >= 8);
}

class Semaphore {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolveWait) => this.waiting.push(resolveWait));
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}

export class LocalProcessSandbox implements SandboxRunner {
  readonly name = "local-process";
  private readonly root: string;
  private readonly slots: Semaphore;

  constructor(options: { rootDir?: string; concurrency?: number } = {}) {
    // Un directorio por usuario del sistema: dos cuentas en el mismo host no comparten permisos.
    const user = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
    const base = options.rootDir ?? process.env.AIFACTORY_SANDBOX_DIR ?? join(tmpdir(), `agora-sandbox${user}`);
    this.root = base;
    this.slots = new Semaphore(options.concurrency ?? Number(process.env.AIFACTORY_SANDBOX_CONCURRENCY ?? 2));
  }

  async run(request: SandboxRequest): Promise<SandboxResult> {
    if (request.files.length > LIMITS.maxFiles) throw badRequest("sandbox_limits", `Máximo ${LIMITS.maxFiles} archivos por ejecución.`);
    const total = request.files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
    if (total > LIMITS.maxTotalBytes) throw badRequest("sandbox_limits", "Los archivos superan los 2 MB permitidos en el sandbox.");
    if ((request.args?.length ?? 0) > LIMITS.maxArgs) throw badRequest("sandbox_limits", "Demasiados argumentos.");
    if (request.network && process.env.AIFACTORY_SANDBOX_ALLOW_NETWORK !== "1") {
      throw badRequest("sandbox_network_denied", "El sandbox no tiene red. Habilitala con AIFACTORY_SANDBOX_ALLOW_NETWORK=1 sólo si es imprescindible.");
    }
    const byPath = new Map(request.files.map((file) => [safeRelativePath(file.path).toLowerCase(), { path: safeRelativePath(file.path), content: file.content }]));
    const files = [...byPath.values()];
    const timeoutMs = Math.min(Math.max(request.timeoutMs ?? LIMITS.defaultTimeoutMs, 100), LIMITS.maxTimeoutMs);
    const memoryMb = Math.min(Math.max(request.memoryMb ?? LIMITS.defaultMemoryMb, 32), LIMITS.maxMemoryMb);

    return this.slots.use(async () => {
      await mkdir(join(this.root, "runs"), { recursive: true });
      await mkdir(join(this.root, "guards"), { recursive: true });
      const realRoot = realpathSync.native(this.root);
      const id = randomUUID();
      // En Windows, dos permisos donde uno es prefijo de texto del otro (<id> y <id>.cjs) rompen --allow-fs-read.
      const workdir = join(realRoot, "runs", id);
      const guard = join(realRoot, "guards", `${id}.cjs`);
      await mkdir(workdir);
      try {
        for (const file of files) {
          const target = inside(workdir, file.path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, file.content, { flag: "wx" });
        }
        await mkdir(join(workdir, ".tmp"));
        await writeFile(guard, NETWORK_GUARD);
        const base = [
          "--permission",
          `--allow-fs-read=${workdir}`,
          `--allow-fs-read=${guard}`,
          `--allow-fs-write=${workdir}`,
          `--max-old-space-size=${memoryMb}`,
          "--disallow-code-generation-from-strings",
          ...(request.network ? [] : ["--require", guard])
        ];
        const commands = this.commands(request, files, workdir);
        const started = Date.now();
        const results: SandboxResult[] = [];
        for (const args of commands) {
          const remaining = timeoutMs - (Date.now() - started);
          const result = await this.exec([...base, ...args], workdir, Math.max(remaining, 50), request.profile);
          results.push(result);
          if (result.timedOut || result.outputLimited) break;
        }
        const failed = results.find((result) => result.exitCode !== 0) ?? results.at(-1)!;
        return {
          ...failed,
          command: commands.map((args) => `node ${args.join(" ")}`).join(" && "),
          durationMs: Date.now() - started,
          stdout: results.map((r) => r.stdout).join("").slice(0, LIMITS.maxOutputBytes),
          stderr: results.map((r) => r.stderr).join("").slice(0, LIMITS.maxOutputBytes)
        };
      } finally {
        await rm(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
        await rm(guard, { force: true }).catch(() => undefined);
      }
    });
  }

  /** Arma los argv permitidos para cada perfil; todo archivo debe existir dentro del directorio. */
  private commands(request: SandboxRequest, files: SandboxFile[], workdir: string): string[][] {
    const paths = new Set(files.map((file) => file.path));
    const own = (path: string) => {
      const relative = safeRelativePath(path);
      if (!paths.has(relative)) throw badRequest("sandbox_bad_entry", `«${relative}» no está entre los archivos enviados.`);
      inside(workdir, relative);
      return relative;
    };
    const args = (request.args ?? []).map((arg) => {
      if (arg.startsWith("-") || arg.length > 200) throw badRequest("sandbox_bad_args", "Los argumentos no pueden ser opciones de Node.");
      return arg;
    });
    switch (request.profile) {
      case "node":
        if (!request.entry) throw badRequest("sandbox_bad_entry", "Indicá el script a ejecutar (entry).");
        return [[own(request.entry), ...args]];
      case "node-test": {
        if (!testIsolationSupported()) throw badRequest("sandbox_unsupported", "El perfil node-test requiere Node 22.8 o superior.");
        const tests = request.entry ? [own(request.entry)]
          : args.length ? args.map(own)
            : [...paths].filter((path) => /(^|\/)test\/.*\.(c|m)?js$|\.test\.(c|m)?js$/.test(path)).sort();
        if (!tests.length) throw badRequest("sandbox_no_tests", "No encontramos archivos de prueba (*.test.js o test/).");
        return [["--test", "--test-isolation=none", "--test-reporter=tap", ...tests]];
      }
      case "lint": {
        const sources = [...paths].filter((path) => /\.(c|m)?js$/.test(path)).sort().slice(0, 100);
        if (!sources.length) throw badRequest("sandbox_no_sources", "No hay archivos JavaScript para revisar.");
        return sources.map((path) => ["--check", path]);
      }
    }
  }

  private exec(args: string[], workdir: string, timeoutMs: number, profile: SandboxProfile): Promise<SandboxResult> {
    return new Promise((resolveRun) => {
      const started = Date.now();
      const child = spawn(process.execPath, args, {
        cwd: workdir,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: "",
          SystemRoot: process.env.SystemRoot ?? "",
          TEMP: join(workdir, ".tmp"),
          TMP: join(workdir, ".tmp"),
          TMPDIR: join(workdir, ".tmp"),
          HOME: workdir,
          USERPROFILE: workdir,
          NODE_ENV: "test",
          NO_COLOR: "1"
        }
      });
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      let timedOut = false;
      let outputLimited = false;
      const collect = (which: "out" | "err") => (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > LIMITS.maxOutputBytes * 4) {
          outputLimited = true;
          child.kill("SIGKILL");
          return;
        }
        if (which === "out" && stdout.length < LIMITS.maxOutputBytes) stdout += chunk.toString("utf8");
        if (which === "err" && stderr.length < LIMITS.maxOutputBytes) stderr += chunk.toString("utf8");
      };
      child.stdout.on("data", collect("out"));
      child.stderr.on("data", collect("err"));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      const finish = (exitCode: number | null) => {
        clearTimeout(timer);
        resolveRun({
          runner: this.name, profile, command: `node ${args.join(" ")}`,
          exitCode: timedOut || outputLimited ? null : exitCode, timedOut, outputLimited,
          durationMs: Date.now() - started, stdout, stderr
        });
      };
      child.on("error", (error) => {
        stderr += String(error.message);
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }
}

let current: SandboxRunner | null = null;

/** Reemplaza el sandbox (contenedores, Firecracker, Vercel Sandbox...). */
export function setSandboxRunner(runner: SandboxRunner | null): void {
  current = runner;
}

export function getSandboxRunner(): SandboxRunner {
  if (process.env.AIFACTORY_SANDBOX === "disabled") throw badRequest("sandbox_disabled", "El sandbox de ejecución está deshabilitado en este servidor.");
  current ??= new LocalProcessSandbox();
  return current;
}

// --- Informe de pruebas a partir de TAP -------------------------------------------------

export interface ParsedTap {
  totals: { total: number; passed: number; failed: number; skipped: number };
  cases: Array<{ name: string; status: "passed" | "failed" | "skipped"; durationMs?: number; message?: string }>;
}

export function parseTap(output: string): ParsedTap {
  const cases: ParsedTap["cases"] = [];
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i]!.match(/^(\s*)(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO).*)?$/i);
    if (!match) continue;
    const status = match[4] ? "skipped" : match[2] === "ok" ? "passed" : "failed";
    let durationMs: number | undefined;
    let message: string | undefined;
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
      const line = lines[j]!;
      if (/^\s*\.\.\.\s*$/.test(line)) break;
      const duration = line.match(/duration_ms:\s*([\d.]+)/);
      if (duration) durationMs = Number(duration[1]);
      const error = line.match(/^\s*error:\s*(.*)$/);
      if (error && !message) message = error[1]!.replace(/^['|>-]\s*/, "").replace(/'$/, "").trim() || lines[j + 1]?.trim();
    }
    cases.push({ name: match[3]!.trim(), status, ...(durationMs !== undefined ? { durationMs } : {}), ...(message ? { message: message.slice(0, 1000) } : {}) });
  }
  const summary = (key: string) => {
    const found = output.match(new RegExp(`^# ${key} (\\d+)`, "m"));
    return found ? Number(found[1]) : undefined;
  };
  const passed = summary("pass") ?? cases.filter((c) => c.status === "passed").length;
  const failed = summary("fail") ?? cases.filter((c) => c.status === "failed").length;
  const skipped = (summary("skipped") ?? 0) + (summary("todo") ?? 0);
  return { totals: { total: summary("tests") ?? passed + failed + skipped, passed, failed, skipped }, cases };
}

export const sandboxAvailable = () => process.env.AIFACTORY_SANDBOX !== "disabled" && existsSync(process.execPath);
