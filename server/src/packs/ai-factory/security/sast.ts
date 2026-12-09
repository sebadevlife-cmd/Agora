import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { countBySeverity, type Finding, type Severity } from "../artifacts.ts";
import { safeRelativePath } from "../sandbox/runner.ts";

export interface ScanFile {
  path: string;
  /** Contenido completo; si no está, se analizan las líneas agregadas del diff. */
  content?: string;
  lines?: Array<{ line: number; text: string }>;
}

interface Rule {
  id: string;
  title: string;
  severity: Severity;
  cwe: string;
  pattern: RegExp;
  recommendation: string;
  /** Sólo en estos archivos (por extensión). */
  files?: RegExp;
  secret?: boolean;
}

const CODE = /\.(c|m)?[jt]sx?$|\.py$|\.rb$|\.php$|\.go$|\.java$|\.cs$/i;

/**
 * Reglas del escáner incorporado: secretos y lo básico de inyección. No reemplaza a
 * Semgrep; es la red mínima que siempre corre, aunque no haya nada instalado.
 */
export const BUILTIN_RULES: Rule[] = [
  { id: "secret.aws_access_key", title: "Clave de acceso de AWS en el código", severity: "critical", cwe: "CWE-798", secret: true,
    pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/, recommendation: "Revocá la clave, movela a la bóveda y leela por variable de entorno." },
  { id: "secret.github_token", title: "Token de GitHub en el código", severity: "critical", cwe: "CWE-798", secret: true,
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/, recommendation: "Revocá el token en GitHub y usá la bóveda (github.token)." },
  { id: "secret.slack_token", title: "Token de Slack en el código", severity: "high", cwe: "CWE-798", secret: true,
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/, recommendation: "Revocá el token y guardalo en la bóveda." },
  { id: "secret.stripe_key", title: "Clave secreta de Stripe en el código", severity: "critical", cwe: "CWE-798", secret: true,
    pattern: /\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}\b/, recommendation: "Rotá la clave en Stripe y leela desde la bóveda." },
  { id: "secret.openai_key", title: "Clave de API de un proveedor de IA en el código", severity: "critical", cwe: "CWE-798", secret: true,
    pattern: /\bsk-(proj-|ant-)?[A-Za-z0-9_-]{20,}\b/, recommendation: "Rotá la clave y usala sólo desde variables de entorno del servidor." },
  { id: "secret.private_key", title: "Clave privada embebida", severity: "critical", cwe: "CWE-321", secret: true,
    pattern: /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY( BLOCK)?-----/, recommendation: "Sacá la clave del repositorio, rotala y guardala en la bóveda." },
  { id: "secret.generic_assignment", title: "Credencial asignada en texto plano", severity: "high", cwe: "CWE-798", secret: true,
    pattern: /\b(pass(word|wd)?|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["'`][^"'`\s]{8,}["'`]/i,
    recommendation: "Leé la credencial de una variable de entorno o de la bóveda." },
  { id: "injection.eval", title: "Ejecución dinámica de código (eval / new Function)", severity: "high", cwe: "CWE-95", files: CODE,
    pattern: /\beval\s*\(|\bnew\s+Function\s*\(/, recommendation: "Evitá evaluar strings; usá un parser o un mapa de funciones permitidas." },
  { id: "injection.command", title: "Comando de sistema armado con datos variables", severity: "high", cwe: "CWE-78", files: CODE,
    pattern: /\b(exec|execSync|spawn|spawnSync)\s*\(\s*(`[^`]*\$\{|["'][^"']*["']\s*\+)|shell\s*:\s*true/,
    recommendation: "Usá execFile/spawn con argumentos separados y sin shell; validá contra una lista permitida." },
  { id: "injection.sql", title: "SQL armado concatenando o interpolando datos", severity: "high", cwe: "CWE-89", files: CODE,
    pattern: /\b(query|execute|raw)\s*\(\s*(`\s*(SELECT|INSERT|UPDATE|DELETE)[^`]*\$\{|["']\s*(SELECT|INSERT|UPDATE|DELETE)[^"']*["']\s*\+)/i,
    recommendation: "Usá consultas parametrizadas ($1, ?) o el query builder." },
  { id: "xss.inner_html", title: "HTML sin sanitizar (innerHTML / dangerouslySetInnerHTML)", severity: "medium", cwe: "CWE-79", files: CODE,
    pattern: /\.innerHTML\s*=(?!\s*["'`]\s*["'`])|dangerouslySetInnerHTML/, recommendation: "Usá textContent o sanitizá con una librería probada (DOMPurify)." },
  { id: "tls.disabled", title: "Verificación TLS desactivada", severity: "high", cwe: "CWE-295", files: CODE,
    pattern: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|verify\s*=\s*False/, recommendation: "No desactives TLS; configurá la CA correcta." },
  { id: "crypto.weak_hash", title: "Hash débil (MD5/SHA-1) para seguridad", severity: "low", cwe: "CWE-327", files: CODE,
    pattern: /createHash\(\s*["'](md5|sha1)["']\s*\)|hashlib\.(md5|sha1)\(/i, recommendation: "Usá SHA-256 o mejor; para contraseñas, scrypt/argon2." },
  { id: "random.insecure", title: "Math.random para tokens o secretos", severity: "medium", cwe: "CWE-338", files: CODE,
    pattern: /(token|secret|password|nonce|salt)\w*\s*=.*Math\.random\(/i, recommendation: "Usá crypto.randomBytes / crypto.randomUUID." },
  { id: "path.traversal", title: "Ruta de archivo armada con datos de la request", severity: "medium", cwe: "CWE-22", files: CODE,
    pattern: /(readFile|createReadStream|sendFile)\w*\s*\([^)]*\b(req|request)\.(params|query|body)/, recommendation: "Normalizá y verificá que la ruta quede dentro del directorio permitido." }
];

const mask = (text: string) => text.replace(/([A-Za-z0-9_\-]{4})[A-Za-z0-9_\-]{8,}/g, "$1••••••••");

export function builtinScan(files: ScanFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const lines = file.content !== undefined
      ? file.content.split(/\r?\n/).map((text, index) => ({ line: index + 1, text }))
      : file.lines ?? [];
    for (const rule of BUILTIN_RULES) {
      if (rule.files && !rule.files.test(file.path)) continue;
      for (const { line, text } of lines) {
        if (text.length > 5000 || !rule.pattern.test(text)) continue;
        if (/sast-ignore/.test(text)) continue;
        findings.push({
          id: `${rule.id}:${file.path}:${line}`,
          ruleId: rule.id,
          title: rule.title,
          severity: rule.severity,
          cwe: rule.cwe,
          file: file.path,
          line,
          snippet: (rule.secret ? mask(text.trim()) : text.trim()).slice(0, 300),
          recommendation: rule.recommendation,
          status: "open"
        });
      }
    }
  }
  return findings;
}

// --- Semgrep (si está instalado) ---------------------------------------------------------

let semgrepChecked: boolean | null = null;

export function semgrepAvailable(): boolean {
  if (process.env.AIFACTORY_SEMGREP === "off") return false;
  if (semgrepChecked === null) {
    try {
      semgrepChecked = spawnSync("semgrep", ["--version"], { timeout: 10_000, windowsHide: true, shell: false }).status === 0;
    } catch {
      semgrepChecked = false;
    }
  }
  return semgrepChecked;
}

const semgrepSeverity = (value: string): Severity =>
  value === "ERROR" ? "high" : value === "WARNING" ? "medium" : value === "INFO" ? "low" : "medium";

export async function semgrepScan(files: ScanFile[], timeoutMs = 120_000): Promise<Finding[]> {
  const dir = join(tmpdir(), "agora-sast", randomUUID());
  await mkdir(dir, { recursive: true });
  try {
    for (const file of files) {
      if (file.content === undefined) continue;
      const target = join(dir, ...safeRelativePath(file.path).split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.content);
    }
    const config = process.env.AIFACTORY_SEMGREP_CONFIG ?? "p/default";
    const output = await new Promise<string>((resolveRun, reject) => {
      const child = spawn("semgrep", ["scan", "--json", "--quiet", "--metrics=off", "--config", config, "."], { cwd: dir, shell: false, windowsHide: true });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { if (out.length < 5_000_000) out += chunk.toString("utf8"); });
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.on("error", reject);
      child.on("close", () => {
        clearTimeout(timer);
        resolveRun(out);
      });
    });
    const parsed = JSON.parse(output || "{}") as { results?: Array<{ check_id: string; path: string; start?: { line?: number }; extra?: { message?: string; severity?: string; lines?: string; metadata?: { cwe?: string | string[] } } }> };
    return (parsed.results ?? []).map((result) => {
      const cwe = Array.isArray(result.extra?.metadata?.cwe) ? result.extra?.metadata?.cwe[0] : result.extra?.metadata?.cwe;
      const path = result.path.replace(/\\/g, "/").replace(/^\.\//, "");
      return {
        id: `semgrep:${result.check_id}:${path}:${result.start?.line ?? 0}`,
        ruleId: result.check_id,
        title: (result.extra?.message ?? result.check_id).slice(0, 500),
        severity: semgrepSeverity(result.extra?.severity ?? ""),
        ...(cwe ? { cwe: String(cwe).match(/CWE-\d+/)?.[0] ?? String(cwe).slice(0, 40) } : {}),
        file: path,
        ...(result.start?.line ? { line: result.start.line } : {}),
        snippet: mask(result.extra?.lines ?? "").slice(0, 300),
        status: "open" as const
      };
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface SastReport {
  scanner: string;
  target: string;
  status: "clean" | "findings" | "error";
  findings: Finding[];
  totals: Record<Severity, number>;
  scannedFiles: number;
  ranAt: string;
}

export function buildReport(scanner: string, target: string, files: number, findings: Finding[]): SastReport & { blocking: number } {
  const unique = [...new Map(findings.map((finding) => [finding.id, finding])).values()]
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
  const totals = countBySeverity(unique);
  return {
    scanner, target, status: unique.length ? "findings" : "clean", findings: unique, totals, scannedFiles: files,
    ranAt: new Date().toISOString(), blocking: totals.critical + totals.high
  };
}

const severityRank = (severity: Severity) => ["critical", "high", "medium", "low", "info"].indexOf(severity);
