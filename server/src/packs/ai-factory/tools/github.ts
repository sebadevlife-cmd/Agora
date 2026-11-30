import { z } from "zod";
import { badRequest, forbidden } from "../../../lib/errors.ts";
import { slugify } from "../../../lib/ids.ts";
import { registerContextProvider } from "../../../modules/agents/context.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { branchName, LiveGitHub, MockGitHub, repoName, repoPath, type GitHubApi } from "../connectors/github.ts";
import { checkGitUrl, livePushBranch, liveReadFile, mockRepoKey } from "../connectors/git.ts";
import { requireHumanApproval, resolveMode, SECRETS, setting } from "../mode.ts";

const PROTECTED = /^(main|master|production|prod|release(\/.*)?|develop)$/i;

export async function githubFor(ctx: ToolContext): Promise<GitHubApi> {
  const { mode, secret } = await resolveMode(ctx, SECRETS.github);
  return mode === "live"
    ? new LiveGitHub(secret!, setting(ctx, "apiUrl", "GITHUB_API_URL", "https://api.github.com"))
    : new MockGitHub(ctx.db, ctx.actor.orgId);
}

export function connectionRequest(repo?: string): string {
  const where = repo ? ` para ${repo}` : "";
  return `GitHub no está conectado${where}. Pedile a una persona de la sala que lo conecte en esta máquina con gh auth login y reinicie Ágora. No sigas con un remoto simulado ni le pidas el nombre del repositorio.`;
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

/** Si la sala tiene un solo repo habilitado, se puede omitir el campo. */
function requireRepo(ctx: ToolContext, repo?: string): string {
  const allowed = Array.isArray(ctx.config.allowedRepos) ? ctx.config.allowedRepos.map((item) => String(item)).filter(Boolean) : [];
  const chosen = repo ?? (allowed.length === 1 ? allowed[0] : undefined);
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
    const repo = requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const tree = await api.tree(repo, input.ref);
    const entries = tree.entries.filter((entry) => !input.prefix || entry.path.startsWith(input.prefix)).slice(0, 1000);
    return { data: { ...tree, entries, mode: api.mode }, summary: `${repo}@${tree.ref}: ${entries.length} entradas${api.mode === "mock" ? " (simulado, no es el remoto)." : "."}` };
  }
});

registerTool({
  id: "github.read_file",
  name: "GitHub: leer un archivo",
  description: "Lee el contenido de un archivo del repositorio. Si la sala tiene un solo repo habilitado, podés omitir repo.",
  category: "github",
  risk: "read",
  secrets,
  input: z.object({ repo: repoName.optional(), path: repoPath, ref: z.string().max(200).optional() }),
  async handler(input, ctx) {
    const repo = requireRepo(ctx, input.repo);
    const api = await connectedGitHub(ctx, repo);
    const file = await api.file(repo, input.path, input.ref);
    if (!file) throw badRequest("file_not_found", `No existe ${input.path} en ${repo}.`);
    return { data: { ...file, content: file.content.slice(0, 100_000), truncated: file.content.length > 100_000, mode: api.mode }, summary: `Leí ${input.path} (${file.size} bytes).` };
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
    const repo = requireRepo(ctx, input.repo);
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
    const repo = requireRepo(ctx, input.repo);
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
    const repo = requireRepo(ctx, input.repo);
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
    const repo = requireRepo(ctx, input.repo);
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
    const repo = requireRepo(ctx, input.repo);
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
    const repo = requireRepo(ctx, input.repo);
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
