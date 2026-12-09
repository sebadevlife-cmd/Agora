import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppError, forbidden } from "../../../lib/errors.ts";
import { unifiedDiff } from "../diff.ts";
import { safeRelativePath } from "../sandbox/runner.ts";
import type { ChangedFile } from "./github.ts";

/**
 * Git genérico por HTTPS (GitLab, Gitea, Bitbucket...) con el cliente `git` del sistema,
 * como alternativa cuando no hay API de GitHub. El token viaja como encabezado HTTP
 * (http.extraHeader), nunca en la URL ni en disco; sin prompts ni credential helpers.
 */
export function checkGitUrl(raw: string, allowedHosts: string[]): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw forbidden("Sólo se admiten repositorios por HTTPS.");
  if (url.username || url.password) throw forbidden("No pongas credenciales en la URL: usá el secreto git.token.");
  if (!allowedHosts.map((h) => h.toLowerCase()).includes(url.hostname.toLowerCase())) {
    throw forbidden(`El host ${url.hostname} no está permitido (AIFACTORY_GIT_ALLOWED_HOSTS o config.allowedHosts).`);
  }
  return url;
}

/** Clave estable del repo para el modo simulado. */
export const mockRepoKey = (url: URL) => `${url.hostname}${url.pathname.replace(/\.git$/, "")}`.toLowerCase();

async function git(args: string[], cwd: string, auth: string | null, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolveRun, reject) => {
    const child = spawn("git", [
      "-c", "credential.helper=", "-c", "core.askPass=", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
      ...(auth ? ["-c", `http.extraHeader=Authorization: Basic ${auth}`] : []),
      ...args
    ], {
      cwd, shell: false, windowsHide: true,
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", HOME: cwd, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, ".gitconfig-empty") }
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => { if (out.length < 5_000_000) out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { if (err.length < 20_000) err += chunk.toString("utf8"); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun(out);
      else reject(new AppError(502, "git_error", `git ${args[0]} falló: ${err.replace(/Authorization: Basic \S+/g, "⟦SECRETO⟧").slice(0, 400)}`));
    });
  });
}

async function withClone<T>(url: URL, ref: string | undefined, token: string, user: string, fn: (dir: string, auth: string) => Promise<T>): Promise<T> {
  const root = join(tmpdir(), "agora-git", randomUUID());
  await mkdir(root, { recursive: true });
  const auth = Buffer.from(`${user}:${token}`).toString("base64");
  try {
    await writeFile(join(root, ".gitconfig-empty"), "");
    await git(["clone", "--depth", "1", "--no-tags", ...(ref ? ["--branch", ref] : []), url.toString(), "repo"], root, auth, 120_000);
    return await fn(join(root, "repo"), auth);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

export async function liveReadFile(url: URL, ref: string | undefined, path: string, token: string, user: string) {
  return withClone(url, ref, token, user, async (dir) => {
    const files = (await git(["ls-files"], dir, null)).split(/\r?\n/).filter(Boolean);
    const relative = safeRelativePath(path);
    const content = files.includes(relative) ? await readFile(join(dir, ...relative.split("/")), "utf8") : null;
    return { files: files.slice(0, 2000), content };
  });
}

export async function livePushBranch(
  url: URL, base: string, branch: string, files: Array<{ path: string; content: string | null }>, message: string, token: string, user: string
): Promise<{ sha: string; files: ChangedFile[] }> {
  return withClone(url, base, token, user, async (dir, auth) => {
    await git(["checkout", "-b", branch], dir, null);
    const changed: ChangedFile[] = [];
    for (const file of files) {
      const relative = safeRelativePath(file.path);
      const target = join(dir, ...relative.split("/"));
      const before = await readFile(target, "utf8").catch(() => null);
      if (file.content === null) await rm(target, { force: true });
      else {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.content);
      }
      const { diff, additions, deletions } = unifiedDiff(relative, before, file.content);
      changed.push({ path: relative, status: before === null ? "added" : file.content === null ? "deleted" : "modified", diff, additions, deletions, ...(file.content !== null ? { content: file.content } : {}) });
    }
    await git(["add", "-A"], dir, null);
    await git(["-c", "user.name=Ágora AI Factory", "-c", "user.email=ai-factory@agora.local", "commit", "-m", message], dir, null);
    await git(["push", "origin", `HEAD:refs/heads/${branch}`], dir, auth, 120_000);
    const sha = (await git(["rev-parse", "HEAD"], dir, null)).trim();
    return { sha, files: changed };
  });
}
