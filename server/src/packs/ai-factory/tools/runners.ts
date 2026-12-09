import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { badRequest } from "../../../lib/errors.ts";
import * as artifacts from "../../../modules/artifacts/service.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { repoName, repoPath } from "../connectors/github.ts";
import { addedLines } from "../diff.ts";
import { SECRETS } from "../mode.ts";
import { getSandboxRunner, LIMITS, parseTap, SANDBOX_PROFILES, type SandboxFile } from "../sandbox/runner.ts";
import { MOCK_NPM_AUDIT, parseNpmAudit } from "../security/deps.ts";
import { buildReport, builtinScan, semgrepAvailable, semgrepScan, type ScanFile } from "../security/sast.ts";
import { githubFor } from "./github.ts";

interface CodeChangeFile {
  path: string;
  status: string;
  diff?: string;
  content?: string;
}

interface CodeChangeContent {
  repo?: string;
  branch?: string;
  files?: CodeChangeFile[];
}

async function codeChange(ctx: ToolContext, artifactId: string) {
  const artifact = await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, artifactId);
  if (artifact.type !== "code_change") throw badRequest("artifact_type_mismatch", "La pieza indicada no es un cambio de código.");
  return { artifact, content: (artifact.currentRevision?.content ?? {}) as CodeChangeContent };
}

/** Archivos de la rama completa (repo + cambio), con los límites del sandbox. */
async function repoSnapshot(ctx: ToolContext, repo: string, ref: string): Promise<SandboxFile[]> {
  const api = await githubFor(ctx);
  const tree = await api.tree(repo, ref);
  const blobs = tree.entries.filter((entry) => entry.type === "blob" && (entry.size ?? 0) <= 200_000 && !/(^|\/)(node_modules|\.git)\//.test(entry.path)).slice(0, LIMITS.maxFiles);
  const files: SandboxFile[] = [];
  let total = 0;
  for (const blob of blobs) {
    const file = await api.file(repo, blob.path, ref);
    if (!file) continue;
    total += Buffer.byteLength(file.content);
    if (total > LIMITS.maxTotalBytes) break;
    files.push({ path: file.path, content: file.content });
  }
  return files;
}

const inlineFile = z.object({ path: repoPath, content: z.string().max(200_000) });

registerTool({
  id: "sandbox.run",
  name: "Sandbox: correr pruebas o lint",
  description:
    "Ejecuta pruebas (node --test), un script de Node o un chequeo de sintaxis en un directorio temporal aislado: lista cerrada de comandos, " +
    "sin red, sin acceso fuera del directorio, con límite de tiempo y memoria. Toma los archivos de un code_change (rama completa) o de files.",
  category: "ai-factory",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [SECRETS.github],
  input: z.object({
    artifactId: z.string().uuid().optional(),
    files: z.array(inlineFile).max(LIMITS.maxFiles).optional(),
    /** Repo y rama a ejecutar completos (sin code_change). */
    repo: repoName.optional(),
    ref: z.string().max(200).optional(),
    /** Con artifactId: sumar el resto de la rama del repo (por defecto sí). */
    includeRepo: z.boolean().default(true),
    profile: z.enum(SANDBOX_PROFILES).default("node-test"),
    entry: repoPath.optional(),
    args: z.array(z.string().max(200)).max(LIMITS.maxArgs).optional(),
    timeoutMs: z.number().int().min(100).max(LIMITS.maxTimeoutMs).optional(),
    network: z.boolean().default(false)
  }).refine((value) => value.artifactId || value.files?.length || value.repo, { message: "Enviá artifactId, repo o files." }),
  async handler(input, ctx) {
    const files = new Map<string, string>();
    let target = "archivos enviados";
    if (input.repo && !input.artifactId) {
      const ref = input.ref ?? (await (await githubFor(ctx)).tree(input.repo)).ref;
      target = `${input.repo}@${ref}`;
      for (const file of await repoSnapshot(ctx, input.repo, ref)) files.set(file.path, file.content);
    }
    if (input.artifactId) {
      const { artifact, content } = await codeChange(ctx, input.artifactId);
      target = `${content.repo ?? "repo"}@${content.branch ?? "?"}`;
      if (input.includeRepo && content.repo && content.branch && repoName.safeParse(content.repo).success) {
        for (const file of await repoSnapshot(ctx, content.repo, content.branch)) files.set(file.path, file.content);
      }
      for (const file of content.files ?? []) {
        if (file.status === "deleted") files.delete(file.path);
        else if (typeof file.content === "string") files.set(file.path, file.content);
      }
      if (!files.size) throw badRequest("sandbox_no_files", `El cambio «${artifact.title}» no trae contenido de archivos para ejecutar.`);
    }
    for (const file of input.files ?? []) files.set(file.path, file.content);

    const result = await getSandboxRunner().run({
      files: [...files].map(([path, content]) => ({ path, content })),
      profile: input.profile, entry: input.entry, args: input.args, timeoutMs: input.timeoutMs, network: input.network
    });
    const tap = input.profile === "node-test" ? parseTap(result.stdout) : null;
    const ok = result.exitCode === 0 && !result.timedOut;
    const status = result.timedOut ? "timeout" : ok ? "passed" : tap && tap.totals.failed > 0 ? "failed" : result.exitCode === null ? "error" : "failed";
    const report = {
      suite: target,
      command: result.command,
      runner: result.runner,
      status,
      totals: tap?.totals ?? { total: 1, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0 },
      durationMs: result.durationMs,
      cases: tap?.cases ?? [],
      outputExcerpt: `${result.stdout.slice(-8000)}${result.stderr ? `\n--- stderr ---\n${result.stderr.slice(-4000)}` : ""}`.slice(0, 20_000),
      ...(input.artifactId ? { codeChangeArtifactId: input.artifactId } : {}),
      ranAt: new Date().toISOString()
    };
    return {
      data: { ok, exitCode: result.exitCode, timedOut: result.timedOut, outputLimited: result.outputLimited, durationMs: result.durationMs, runner: result.runner, files: files.size, report },
      summary: ok ? `Pruebas OK (${report.totals.passed}/${report.totals.total}) en ${result.durationMs} ms.`
        : result.timedOut ? "La ejecución superó el tiempo límite y la corté." : `Fallaron ${report.totals.failed} de ${report.totals.total}.`
    };
  }
});

registerTool({
  id: "sast.scan",
  name: "SAST: análisis de seguridad del código",
  description:
    "Analiza un cambio de código (o un repo) buscando secretos expuestos e inyecciones (SQL, comandos, eval, XSS, TLS). Usa Semgrep si está instalado y siempre el escáner incorporado.",
  category: "security",
  risk: "read",
  secrets: [SECRETS.github],
  input: z.object({
    artifactId: z.string().uuid().optional(),
    files: z.array(inlineFile).max(LIMITS.maxFiles).optional(),
    repo: repoName.optional(),
    ref: z.string().max(200).optional(),
    engine: z.enum(["auto", "builtin", "semgrep"]).default("auto")
  }).refine((value) => value.artifactId || value.files?.length || value.repo, { message: "Enviá artifactId, files o repo." }),
  async handler(input, ctx) {
    const scan: ScanFile[] = [];
    let target = "archivos enviados";
    if (input.artifactId) {
      const { content } = await codeChange(ctx, input.artifactId);
      target = `${content.repo ?? "repo"}@${content.branch ?? "?"}`;
      for (const file of content.files ?? []) {
        if (file.status === "deleted") continue;
        scan.push(typeof file.content === "string" ? { path: file.path, content: file.content } : { path: file.path, lines: addedLines(file.diff ?? "") });
      }
    }
    if (input.repo) {
      target = `${input.repo}@${input.ref ?? "rama por defecto"}`;
      const api = await githubFor(ctx);
      const ref = input.ref ?? (await api.tree(input.repo)).ref;
      for (const file of await repoSnapshot(ctx, input.repo, ref)) scan.push(file);
    }
    for (const file of input.files ?? []) scan.push(file);

    const engines = ["builtin"];
    const findings = input.engine === "semgrep" ? [] : builtinScan(scan);
    if (input.engine !== "builtin" && semgrepAvailable()) {
      findings.push(...(await semgrepScan(scan)));
      engines.push("semgrep");
    } else if (input.engine === "semgrep") {
      throw badRequest("semgrep_unavailable", "Semgrep no está instalado en este servidor.");
    }
    const report = buildReport(engines.join("+"), target, scan.length, findings);
    const { blocking, ...content } = report;
    return {
      data: { report: content, blocking, engines, findings: report.findings.length },
      summary: report.findings.length ? `${report.findings.length} hallazgo(s), ${blocking} bloqueante(s) (crítico/alto).` : "Sin hallazgos de seguridad."
    };
  }
});

function npmCli(): string | null {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
  ].filter((value): value is string => Boolean(value && value.endsWith(".js")));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** npm audit real sobre package.json + package-lock.json (necesita red hacia el registry). */
async function runNpmAudit(packageJson: string, lockfile: string): Promise<unknown> {
  const cli = npmCli();
  if (!cli) throw badRequest("npm_unavailable", "No encontramos npm en este servidor.");
  const dir = join(tmpdir(), "agora-audit", randomUUID());
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(join(dir, "package.json"), packageJson);
    await writeFile(join(dir, "package-lock.json"), lockfile);
    const output = await new Promise<string>((resolveRun, reject) => {
      const child = spawn(process.execPath, [cli, "audit", "--json", "--package-lock-only", "--ignore-scripts"], {
        cwd: dir, shell: false, windowsHide: true,
        env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", HOME: dir, USERPROFILE: dir, npm_config_cache: join(dir, ".npm") }
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { if (out.length < 10_000_000) out += chunk.toString("utf8"); });
      const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
      child.on("error", reject);
      child.on("close", () => {
        clearTimeout(timer);
        resolveRun(out);
      });
    });
    return JSON.parse(output || "{}");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

registerTool({
  id: "deps.audit",
  name: "Auditoría de dependencias (npm audit)",
  description:
    "Interpreta la salida JSON de npm audit (la del CI o la que se pega acá) como hallazgos con severidad y CWE. Con AIFACTORY_NPM_AUDIT=1 la corre sobre el lockfile del repo; sin datos usa un ejemplo simulado.",
  category: "security",
  risk: "read",
  secrets: [SECRETS.github],
  input: z.object({
    auditJson: z.union([z.string().max(5_000_000), z.record(z.string(), z.unknown())]).optional(),
    repo: repoName.optional(),
    ref: z.string().max(200).optional()
  }),
  async handler(input, ctx) {
    let source: "provided" | "npm" | "mock" = "provided";
    let raw: unknown = input.auditJson;
    if (raw === undefined && input.repo && process.env.AIFACTORY_NPM_AUDIT === "1") {
      const api = await githubFor(ctx);
      const [pkg, lock] = await Promise.all([api.file(input.repo, "package.json", input.ref), api.file(input.repo, "package-lock.json", input.ref)]);
      if (!pkg || !lock) throw badRequest("lockfile_missing", "El repositorio no tiene package.json y package-lock.json.");
      raw = await runNpmAudit(pkg.content, lock.content);
      source = "npm";
    }
    if (raw === undefined) {
      raw = MOCK_NPM_AUDIT;
      source = "mock";
    }
    const findings = parseNpmAudit(raw);
    const report = buildReport("npm-audit", input.repo ?? "dependencias", 1, findings);
    const { blocking, ...content } = report;
    return {
      data: { report: content, blocking, source, findings: findings.length },
      summary: findings.length ? `npm audit: ${findings.length} vulnerabilidad(es), ${blocking} crítica(s)/alta(s)${source === "mock" ? " (ejemplo simulado)" : ""}.` : "npm audit: sin vulnerabilidades."
    };
  }
});
