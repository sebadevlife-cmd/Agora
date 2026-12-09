import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { badRequest, forbidden } from "../../../lib/errors.ts";
import { slugify } from "../../../lib/ids.ts";
import { registerContextProvider } from "../../../modules/agents/context.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { branchName, LiveGitHub, MockGitHub, repoName, repoPath, type GitHubApi } from "../connectors/github.ts";
import { checkGitUrl, livePushBranch, liveReadFile, mockRepoKey } from "../connectors/git.ts";
import { requireHumanApproval, resolveMode, SECRETS, setting } from "../mode.ts";
import { adoptFactoryGitHubToken, ensureFactoryRepoAccess } from "../repo.ts";

const PROTECTED = /^(main|master|production|prod|release(\/.*)?|develop)$/i;

export async function githubFor(ctx: ToolContext): Promise<GitHubApi> {
  const { mode, secret } = await resolveMode(ctx, SECRETS.github);
  return mode === "live"
    ? new LiveGitHub(secret!, setting(ctx, "apiUrl", "GITHUB_API_URL", "https://api.github.com"))
    : new MockGitHub(ctx.db, ctx.actor.orgId);
}

export function connectionRequest(repo?: string): string {
  const where = repo ? ` para ${repo}` : "";
  return `GitHub no está conectado${where}. Si hace falta el remoto, usá github.connect: abre el navegador en esta máquina y la persona confirma ahí. No pidas un token ni lo pegues en el chat. Si esa tool dice que falta el CLI, el otro camino es Administración → Conectores → GitHub, y reiniciar Ágora.`;
}

export function parseGhLogin(output: string): { url?: string; code?: string } {
  const code = output.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i)?.[1]
    ?? output.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
  const url = output.match(/https:\/\/github\.com\/login\/(?:device|oauth)[^\s)]*/)?.[0];
  return { ...(code ? { code } : {}), ...(url ? { url } : {}) };
}

async function connectedGitHub(ctx: ToolContext, repo: string): Promise<GitHubApi> {
  if (ctx.config.needsConnection === true) throw badRequest("github_not_connected", connectionRequest(repo));
  return githubFor(ctx);
}

registerContextProvider({
  name: "github-connection",
  order: 80,
  async provide({ db, room }) {
    const [row] = await db.query<{ config: { needsConnection?: boolean; repo?: string } }>(
      "SELECT config FROM room_tool_setting WHERE room_id = $1 AND tool_id = 'github.read_tree'",
      [room.id]
    );
    if (!row?.config?.needsConnection) return null;
    const repo = typeof row.config.repo === "string" ? row.config.repo : "";
    return {
      key: "github-connection",
      title: "Conexión a GitHub",
      content: `${connectionRequest(repo)} El código de esta copia se lee con local.read_tree y local.read_file, y se prueba con local.check.`
    };
  }
});

function allowedRepo(ctx: ToolContext, repo: string) {
  const allowed = ctx.config.allowedRepos;
  if (Array.isArray(allowed) && allowed.length && !allowed.map((r) => String(r).toLowerCase()).includes(repo.toLowerCase())) {
    throw forbidden(`El repositorio ${repo} no está habilitado en esta sala (allowedRepos).`);
  }
}

/** El repo que la sala ya configuró en otra herramienta de GitHub (p. ej. github.read_tree). */
async function roomRepo(ctx: ToolContext): Promise<string | undefined> {
  const rows = await ctx.db.query<{ config: Record<string, unknown> | null }>(
    "SELECT config FROM room_tool_setting WHERE room_id = $1 AND tool_id LIKE 'github.%' AND config IS NOT NULL",
    [ctx.roomId]
  ).catch(() => []);
  for (const { config } of rows) {
    const allowed = Array.isArray(config?.allowedRepos) ? config.allowedRepos.map(String).filter(Boolean) : [];
    if (allowed.length === 1) return allowed[0];
    if (typeof config?.repo === "string" && config.repo.trim()) return config.repo.trim();
  }
  return undefined;
}

/**
 * Si la sala tiene un solo repo habilitado, o uno configurado en otra herramienta de GitHub,
 * o un repo por defecto (config.defaultRepo o AIFACTORY_DEFAULT_REPO), se puede omitir el campo.
 */
async function requireRepo(ctx: ToolContext, repo?: string): Promise<string> {
  const allowed = Array.isArray(ctx.config.allowedRepos) ? ctx.config.allowedRepos.map((item) => String(item)).filter(Boolean) : [];
  const own = [ctx.config.defaultRepo, ctx.config.repo].find((value) => typeof value === "string" && value.trim()) as string | undefined;
  const chosen = repo?.trim() || (allowed.length === 1 ? allowed[0] : undefined) || own?.trim() || await roomRepo(ctx)
    || (process.env.AIFACTORY_DEFAULT_REPO ?? "").trim() || undefined;
  if (!chosen) {
    throw badRequest("repo_required", allowed.length
      ? `Indicá el repositorio. En esta sala están habilitados: ${allowed.join(", ")}.`
      : "Indicá el repositorio (dueño/nombre).");
  }
  allowedRepo(ctx, chosen);
  return chosen;
}

const notProtected = (branch: string) => {
  if (PROTECTED.test(branch)) throw forbidden(`No se escribe directo en «${branch}»: los cambios entran por pull request.`);
};

const fileChange = z.object({ path: repoPath, content: z.string().max(200_000).nullable() });
const secrets = [SECRETS.github] as const;

registerTool({
  id: "github.read_tree",
  name: "GitHub: ver archivos del repo",
  description: "Lista los archivos y carpetas de un repositorio en una rama o commit. Si la sala tiene un solo repo habilitado, podés omitir repo.",
  category: "github",
  risk: "read",
  secrets,
  input: z.object({ repo: repoName.optional(), ref: z.string().max(200).optional(), prefix: z.string().max(400).optional() }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const tree = await api.tree(repo, input.ref);
    const entries = tree.entries.filter((entry) => !input.prefix || entry.path.startsWith(input.prefix)).slice(0, 1000);
    return { data: { ...tree, entries, mode: api.mode }, summary: `${repo}@${tree.ref}: ${entries.length} entradas${api.mode === "mock" ? " (simulado, no es el remoto)." : "."}` };
  }
});

registerTool({
  id: "github.read_file",
  name: "GitHub: leer un archivo",
  description: "Lee el contenido de un archivo del repositorio (con offset y limit en caracteres para archivos grandes). Si la sala tiene un solo repo habilitado, podés omitir repo.",
  category: "github",
  risk: "read",
  secrets,
  input: z.object({
    repo: repoName.optional(),
    path: repoPath,
    ref: z.string().max(200).optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100_000).default(100_000)
  }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const file = await api.file(repo, input.path, input.ref);
    if (!file) throw badRequest("file_not_found", `No existe ${input.path} en ${repo}.`);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 100_000;
    const content = file.content.slice(offset, offset + limit);
    const truncated = offset + limit < file.content.length;
    return {
      data: { ...file, content, offset, limit, totalLength: file.content.length, truncated, mode: api.mode },
      summary: `Leí ${input.path} (${file.size} bytes, tramo ${offset}..${offset + content.length} de ${file.content.length}).`
    };
  }
});

registerTool({
  id: "github.create_branch",
  name: "GitHub: crear rama",
  description: "Crea una rama de trabajo desde la rama base (por defecto, feat/<título>). Si ya existe, la reutiliza.",
  category: "github",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets,
  input: z.object({ repo: repoName.optional(), branch: branchName.optional(), title: z.string().max(200).optional(), from: branchName.optional() }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const branch = input.branch ?? `feat/${slugify(input.title ?? "cambio").slice(0, 50) || "cambio"}`;
    notProtected(branch);
    const api = await connectedGitHub(ctx, repo);
    const result = await api.createBranch(repo, branch, input.from);
    return { data: { ...result, repo, mode: api.mode }, summary: `${result.created ? "Creé" : "Reutilicé"} la rama ${branch} desde ${result.from}.` };
  }
});

registerTool({
  id: "github.commit_files",
  name: "GitHub: commitear archivos",
  description: "Crea un commit en una rama de trabajo con los archivos indicados (content null borra). Nunca en ramas protegidas.",
  category: "github",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets,
  input: z.object({ repo: repoName.optional(), branch: branchName, message: z.string().trim().min(1).max(2000), files: z.array(fileChange).min(1).max(100) }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    notProtected(input.branch);
    const api = await connectedGitHub(ctx, repo);
    const commit = await api.commitFiles(repo, input.branch, input.files, input.message, ctx.idempotencyKey);
    return {
      data: { ...commit, repo, branch: input.branch, commits: [{ sha: commit.sha, message: input.message }], mode: api.mode },
      summary: `Commit ${commit.sha.slice(0, 7)} en ${input.branch} con ${commit.files.length} archivo(s).`
    };
  }
});

registerTool({
  id: "github.open_pr",
  name: "GitHub: abrir pull request",
  description: "Abre (o reutiliza) un pull request de la rama de trabajo hacia la base.",
  category: "github",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets,
  input: z.object({
    repo: repoName.optional(), head: branchName, base: branchName.optional(), title: z.string().trim().min(1).max(256),
    body: z.string().max(60_000).default(""), draft: z.boolean().optional()
  }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const pr = await api.openPr(repo, input);
    return {
      data: { ...pr, pr: { number: pr.number, url: pr.url, state: pr.state }, mode: api.mode },
      summary: `${pr.created ? "Abrí" : "Ya estaba abierto"} el PR #${pr.number}: ${pr.url}`
    };
  }
});

registerTool({
  id: "github.read_checks",
  name: "GitHub: estado del CI",
  description: "Lee los checks y estados de CI de una rama o commit.",
  category: "github",
  risk: "read",
  secrets,
  input: z.object({ repo: repoName.optional(), ref: z.string().min(1).max(200) }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const checks = await api.checks(repo, input.ref);
    return { data: { ...checks, mode: api.mode }, summary: `CI de ${input.ref}: ${checks.status} (${checks.checks.length} checks).` };
  }
});

registerTool({
  id: "github.comment",
  name: "GitHub: comentar un PR",
  description: "Publica un comentario en un pull request (resultado de pruebas, hallazgos, decisiones).",
  category: "github",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets,
  input: z.object({ repo: repoName.optional(), number: z.number().int().min(1), body: z.string().trim().min(1).max(60_000) }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const comment = await api.comment(repo, input.number, input.body, ctx.idempotencyKey);
    return { data: { ...comment, mode: api.mode }, summary: `Comenté en el PR #${input.number}.` };
  }
});

registerTool({
  id: "github.merge_pr",
  name: "GitHub: fusionar PR",
  description: "Fusiona un pull request con el CI en verde. Siempre requiere la aprobación de una persona.",
  category: "github",
  risk: "publish",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  secrets,
  input: z.object({ repo: repoName.optional(), number: z.number().int().min(1), method: z.enum(["merge", "squash", "rebase"]).default("squash") }),
  async handler(input, ctx) {
    const repo = await requireRepo(ctx, input.repo);
    const { approvedBy } = await requireHumanApproval(ctx, "Fusionar un pull request");
    const api = await connectedGitHub(ctx, repo);
    const pr = await api.pull(repo, input.number);
    if (pr.state === "open") {
      const checks = await api.checks(repo, pr.head);
      if (checks.status !== "success") throw badRequest("checks_failing", `El CI del PR #${input.number} está en ${checks.status}: no se fusiona.`);
    }
    const result = await api.merge(repo, input.number, input.method);
    return {
      data: { ...result, pr: { number: result.pr.number, url: result.pr.url, state: result.pr.state, mergedSha: result.sha }, approvedBy, mode: api.mode },
      summary: `Fusioné el PR #${input.number} (${result.sha.slice(0, 7)}).`
    };
  }
});

const GH_LOGIN_ARGS = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--skip-ssh-key", "--scopes", "repo,read:org,workflow"];

type PendingLogin = { child: ChildProcess; output: string };

let pendingLogin: PendingLogin | null = null;

function ghCandidates(): string[] {
  const local = process.env.LOCALAPPDATA;
  const program = process.env.ProgramFiles || "C:\\Program Files";
  return [
    local ? join(local, "Microsoft", "WinGet", "Links", "gh.exe") : "",
    local ? join(local, "Programs", "GitHub CLI", "gh.exe") : "",
    join(program, "GitHub CLI", "gh.exe")
  ].filter(Boolean);
}

function lookupGh(): Promise<string | null> {
  const command = process.platform === "win32" ? "where.exe" : "which";
  return new Promise((resolve) => {
    const child = spawn(command, ["gh"], { shell: false, windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? out.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null : null));
  });
}

async function findGh(): Promise<string | null> {
  for (const path of ghCandidates()) if (existsSync(path)) return path;
  return lookupGh();
}

function readGhToken(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, ["auth", "token"], { shell: false, windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { if (out.length < 500) out += chunk.toString("utf8"); });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? out.trim() : null));
  });
}

function loginHint(output: string): string {
  const { url, code } = parseGhLogin(output);
  const where = url ?? "https://github.com/login/device";
  const clip = code ? ` El código de un solo uso es ${code}.` : "";
  return `Abrí ${where} y autorizá GitHub en el navegador.${clip} El token no pasa por el chat. Cuando confirmes, avisame.`;
}

registerTool({
  id: "github.connect",
  name: "GitHub: iniciar autorización",
  description: "Inicia el login de GitHub en el navegador de esta máquina. La persona confirma ahí. No recibe ni muestra el token. Si ya está conectado, no abre nada.",
  category: "github",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({}),
  async handler(_input, ctx) {
    const access = await ensureFactoryRepoAccess(ctx.db);
    if (access?.live) return { data: { connected: true }, summary: "GitHub ya está conectado. Podés usar el remoto." };
    if (pendingLogin && pendingLogin.child.exitCode === null) {
      return { data: { connected: false, pending: true, ...parseGhLogin(pendingLogin.output) }, summary: loginHint(pendingLogin.output) };
    }
    const bin = await findGh();
    if (!bin) {
      throw badRequest("gh_missing", "En esta máquina no está el CLI de GitHub. Cargá el token en Administración → Conectores → GitHub y reiniciá Ágora, o instalá GitHub CLI.");
    }
    const child = spawn(bin, GH_LOGIN_ARGS, { shell: false, windowsHide: true });
    const pending: PendingLogin = { child, output: "" };
    pendingLogin = pending;
    const take = (chunk: Buffer) => {
      if (pending.output.length < 4000) pending.output += chunk.toString("utf8");
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (code) => {
      if (pendingLogin?.child === child) pendingLogin = null;
      if (code !== 0) return;
      void readGhToken(bin).then((token) => token ? adoptFactoryGitHubToken(ctx.db, token) : undefined).catch(() => undefined);
    });
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 12_000);
      const early = () => {
        if (!parseGhLogin(pending.output).code && !parseGhLogin(pending.output).url) return;
        clearTimeout(timer);
        resolve(undefined);
      };
      child.stdout.on("data", early);
      child.stderr.on("data", early);
      child.on("close", () => { clearTimeout(timer); resolve(undefined); });
    });
    if (child.exitCode === 0) {
      const token = await readGhToken(bin);
      if (token) await adoptFactoryGitHubToken(ctx.db, token);
      return { data: { connected: true }, summary: "GitHub quedó conectado. El token está en la bóveda y no hace falta pegarlo." };
    }
    if (child.exitCode !== null) {
      return { data: { connected: false }, summary: "No pude iniciar el login de GitHub en esta máquina. El otro camino es Administración → Conectores → GitHub, y reiniciar Ágora." };
    }
    return { data: { connected: false, pending: true, ...parseGhLogin(pending.output) }, summary: loginHint(pending.output) };
  }
});

// --- Git genérico por HTTPS ---------------------------------------------------------

const gitUrl = z.string().url().max(500);

async function gitMode(ctx: ToolContext) {
  const { mode, secret } = await resolveMode(ctx, SECRETS.git);
  const hosts = [
    ...(Array.isArray(ctx.config.allowedHosts) ? (ctx.config.allowedHosts as string[]) : []),
    ...(process.env.AIFACTORY_GIT_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean)
  ];
  return { mode, secret, hosts, user: setting(ctx, "gitUser", "AIFACTORY_GIT_USER", "x-access-token") };
}

const mockFromUrl = (ctx: ToolContext, raw: string) => {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password) throw forbidden("Usá una URL HTTPS sin credenciales.");
  return { api: new MockGitHub(ctx.db, ctx.actor.orgId), key: mockRepoKey(url) };
};

registerTool({
  id: "git.read_repo",
  name: "Git (HTTPS): leer repositorio",
  description: "Clona en modo superficial un repositorio Git por HTTPS (GitLab, Gitea, Bitbucket...) y lista archivos o lee uno.",
  category: "git",
  risk: "read",
  secrets: [SECRETS.git],
  input: z.object({ url: gitUrl, ref: branchName.optional(), path: repoPath.optional() }),
  async handler(input, ctx) {
    const { mode, secret, hosts, user } = await gitMode(ctx);
    if (mode === "mock") {
      const { api, key } = mockFromUrl(ctx, input.url);
      const tree = await api.tree(key, input.ref);
      const file = input.path ? await api.file(key, input.path, input.ref) : null;
      return { data: { files: tree.entries.filter((e) => e.type === "blob").map((e) => e.path), content: file?.content ?? null, mode }, summary: `Leí ${key} (simulado).` };
    }
    const url = checkGitUrl(input.url, hosts);
    const result = await liveReadFile(url, input.ref, input.path ?? "README.md", secret!, user);
    return { data: { ...result, content: input.path ? result.content : null, mode }, summary: `Leí ${url.hostname}${url.pathname} (${result.files.length} archivos).` };
  }
});

registerTool({
  id: "git.push_branch",
  name: "Git (HTTPS): subir una rama",
  description: "Crea una rama desde la base, escribe los archivos, commitea y hace push por HTTPS. Nunca a ramas protegidas.",
  category: "git",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [SECRETS.git],
  input: z.object({
    url: gitUrl, base: branchName.default("main"), branch: branchName, message: z.string().trim().min(1).max(2000),
    files: z.array(fileChange).min(1).max(100)
  }),
  async handler(input, ctx) {
    notProtected(input.branch);
    const { mode, secret, hosts, user } = await gitMode(ctx);
    if (mode === "mock") {
      const { api, key } = mockFromUrl(ctx, input.url);
      await api.createBranch(key, input.branch, input.base);
      const commit = await api.commitFiles(key, input.branch, input.files, input.message, ctx.idempotencyKey);
      return { data: { sha: commit.sha, files: commit.files, branch: input.branch, mode }, summary: `Push simulado de ${input.branch} (${commit.sha.slice(0, 7)}).` };
    }
    const url = checkGitUrl(input.url, hosts);
    const result = await livePushBranch(url, input.base, input.branch, input.files, input.message, secret!, user);
    return { data: { ...result, branch: input.branch, mode }, summary: `Subí ${input.branch} (${result.sha.slice(0, 7)}) a ${url.hostname}.` };
  }
});
