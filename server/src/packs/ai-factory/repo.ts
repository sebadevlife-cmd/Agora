import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, serverRoot } from "../../lib/config.ts";
import type { Db } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import { loadRuntimeEnv } from "../../modules/jobs/env.ts";
import { updateRoomTool } from "../../modules/tools/service.ts";
import { Vault } from "../../modules/vault/service.ts";

const GITHUB_TOOLS = [
  "github.read_tree", "github.read_file", "github.read_checks",
  "github.create_branch", "github.commit_files", "github.open_pr", "github.comment", "github.merge_pr"
];
const LOCAL_TOOLS = ["local.read_tree", "local.read_file", "local.check"];

function capture(command: string, args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolveOut) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOut(value);
    };
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true });
    let out = "";
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (out.length < 4000) out += chunk.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? out.trim() : null));
  });
}

function parseGithubRepo(url: string): string | null {
  const match = url.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (!match) return null;
  return `${match[1]}/${match[2]}`;
}

/** Pide a Git la credencial de github.com. La respuesta no se loguea. */
function gitCredential(): Promise<string | null> {
  return new Promise((resolveOut) => {
    let settled = false;
    let out = "";
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOut(value);
    };
    const child = spawn("git", ["credential", "fill"], { shell: false, windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, 8_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (out.length < 4000) out += chunk.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      const password = out.split(/\r?\n/).find((line) => line.startsWith("password="))?.slice("password=".length).trim();
      finish(password || null);
    });
    child.stdin.write("protocol=https\nhost=github.com\n\n");
    child.stdin.end();
  });
}

async function tokenCanRead(token: string, repo: string): Promise<boolean> {
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "agora-ai-factory"
      },
      signal: AbortSignal.timeout(10_000)
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

/** Token del entorno, de `gh auth` o de la credencial de git. Nunca se loguea. */
async function githubToken(repo: string): Promise<string | null> {
  const fromEnv = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  const candidates = [fromEnv, await capture("gh", ["auth", "token"], process.cwd()), await gitCredential()];
  for (const candidate of candidates) {
    if (candidate && await tokenCanRead(candidate, repo)) return candidate;
  }
  return null;
}

async function checkout(): Promise<{ localRoot: string | null; repo: string | null }> {
  const guess = resolve(serverRoot, "..");
  const top = await capture("git", ["rev-parse", "--show-toplevel"], guess);
  const localRoot = top && existsSync(top) ? top : (existsSync(guess) ? guess : null);
  if (!localRoot) return { localRoot: null, repo: null };
  const remote = await capture("git", ["remote", "get-url", "origin"], localRoot);
  return { localRoot, repo: remote ? parseGithubRepo(remote) : null };
}

/**
 * En desarrollo, deja el checkout local en sólo lectura y, si hay token, el remoto
 * de GitHub en vivo. El pin (allowedRepos / localRoot) es de la sala AI Factory:
 * otras salas no heredan el remoto aunque el secreto exista.
 */
export async function ensureFactoryRepoAccess(db: Db): Promise<{ summary: string; live: boolean } | null> {
  const rooms = await db.query<{ id: string; org_id: string }>(
    "SELECT id, org_id FROM room WHERE archived_at IS NULL AND name = 'AI Factory'"
  );
  if (!rooms.length) return null;
  const { localRoot, repo } = await checkout();
  const config = loadConfig();
  const vault = new Vault(loadRuntimeEnv(config));
  let liveOrgs = 0;

  for (const room of rooms) {
    const [owner] = await db.query<{ principal_id: string }>(
      `SELECT principal_id FROM room_membership
        WHERE room_id = $1 AND principal_type = 'human' AND role = 'owner'
        ORDER BY created_at LIMIT 1`,
      [room.id]
    );
    if (!owner) continue;
    const actor: Actor = { orgId: room.org_id, principal: { type: "human", id: owner.principal_id } };
    if (localRoot) {
      for (const toolId of LOCAL_TOOLS) {
        await updateRoomTool(db, actor, room.id, toolId, { enabled: true, config: { localRoot, ...(repo ? { repo } : {}) } });
      }
    }

    let live = false;
    if (repo) {
      const [admin] = await db.query<{ id: string }>(
        "SELECT id FROM app_user WHERE org_id = $1 AND org_role = 'admin' AND disabled_at IS NULL ORDER BY created_at LIMIT 1",
        [room.org_id]
      );
      if (admin) {
        const adminActor: Actor = { orgId: room.org_id, principal: { type: "human", id: admin.id } };
        try {
          await vault.reveal(db, room.org_id, "github.token");
          live = true;
        } catch {
          const token = await githubToken(repo);
          if (token) {
            await vault.put(db, adminActor, "github.token", token, "Token de GitHub para la sala AI Factory.");
            live = true;
          }
        }
      }
    }
    if (repo) {
      if (live) liveOrgs += 1;
      const githubConfig = live
        ? { mode: "live", allowedRepos: [repo], repo }
        : { mode: "mock", allowedRepos: [repo], repo, needsConnection: true };
      for (const toolId of GITHUB_TOOLS) {
        await updateRoomTool(db, actor, room.id, toolId, { enabled: true, config: githubConfig });
      }
    }
  }

  const remote = repo
    ? (liveOrgs ? `${repo} en vivo` : `${repo} sin token; un agente puede iniciar github.connect`)
    : "sin remoto de GitHub";
  const local = localRoot ? "lectura local habilitada" : "sin checkout local";
  return { summary: `Sala AI Factory: ${local}. Remoto: ${remote}.`, live: liveOrgs > 0 };
}

/** Guarda un token ya autorizado y deja la sala AI Factory en vivo. El valor no se loguea. */
export async function adoptFactoryGitHubToken(db: Db, token: string): Promise<void> {
  const trimmed = token.trim();
  if (trimmed.length < 20) return;
  const config = loadConfig();
  const vault = new Vault(loadRuntimeEnv(config));
  const rooms = await db.query<{ org_id: string }>(
    "SELECT DISTINCT org_id FROM room WHERE archived_at IS NULL AND name = 'AI Factory'"
  );
  for (const room of rooms) {
    const [admin] = await db.query<{ id: string }>(
      "SELECT id FROM app_user WHERE org_id = $1 AND org_role = 'admin' AND disabled_at IS NULL ORDER BY created_at LIMIT 1",
      [room.org_id]
    );
    if (!admin) continue;
    await vault.put(db, { orgId: room.org_id, principal: { type: "human", id: admin.id } }, "github.token", trimmed, "Token de GitHub autorizado en el navegador.");
  }
  await ensureFactoryRepoAccess(db);
}
