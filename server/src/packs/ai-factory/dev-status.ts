import type { FastifyInstance } from "fastify";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import type { Db } from "../../lib/db.ts";

type CiStatus = "passing" | "failing" | "pending" | "none";

interface GhBranch {
  name: string;
  commit: { sha: string; url: string };
  protected: boolean;
}

interface GhCheckRuns {
  total_count: number;
  check_runs: Array<{ status: string; conclusion: string | null }>;
}

interface GhPull {
  number: number;
  title: string;
  user?: { login: string };
  head: { ref: string; sha: string };
  base: { ref: string };
  html_url: string;
  draft?: boolean;
}

async function ghJson<T>(token: string, path: string): Promise<T | null> {
  try {
    const res = await fetch(`https://api.github.com${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function summarizeChecks(checks: GhCheckRuns | null): CiStatus {
  if (!checks || checks.total_count === 0) return "none";
  const runs = checks.check_runs ?? [];
  if (runs.some((r) => r.conclusion === "failure" || r.conclusion === "timed_out" || r.conclusion === "cancelled")) return "failing";
  if (runs.some((r) => r.status !== "completed")) return "pending";
  return "passing";
}

export function registerDevStatusRoutes(scope: FastifyInstance, runtime: { db: Db }): void {
  scope.get<{ Params: { roomId: string } }>("/rooms/:roomId/dev-status", async (request) => {
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(runtime.db, actor, request.params.roomId);
    const [extraRow] = await runtime.db.query<{ extra: Record<string, unknown> | null }>("SELECT extra FROM room WHERE id = $1", [room.id]);
    const cfg = (extraRow?.extra ?? {}) as Record<string, unknown>;
    const repos = Array.isArray(cfg.githubRepos) ? cfg.githubRepos.map(String) : [];
    const repo = typeof cfg.githubRepo === "string" && cfg.githubRepo ? cfg.githubRepo : repos[0] ?? null;

    const deploys = await runtime.db.query<{ created_at: string; status: string; error_code: string | null }>(
      `SELECT created_at, status, error_code
         FROM tool_audit
        WHERE room_id = $1 AND tool_id = 'deploy.trigger'
        ORDER BY created_at DESC
        LIMIT 10`,
      [room.id]
    );

    const token = process.env.GITHUB_TOKEN || null;

    if (!repo || !token) {
      return { configured: false, repo, branches: [], pulls: [], deploys };
    }

    const [rawBranches, rawPulls] = await Promise.all([
      ghJson<GhBranch[]>(token, `/repos/${repo}/branches?per_page=15`),
      ghJson<GhPull[]>(token, `/repos/${repo}/pulls?state=open&per_page=10`)
    ]);

    const branches = await Promise.all(
      (rawBranches ?? []).slice(0, 8).map(async (b) => {
        const checks = await ghJson<GhCheckRuns>(token, `/repos/${repo}/commits/${b.commit.sha}/check-runs?per_page=20`);
        return {
          name: b.name,
          sha: b.commit.sha.slice(0, 7),
          protected: b.protected,
          ci: summarizeChecks(checks)
        };
      })
    );

    const pulls = (rawPulls ?? []).map((p) => ({
      number: p.number,
      title: p.title,
      author: p.user?.login ?? "—",
      head: p.head.ref,
      base: p.base.ref,
      draft: Boolean(p.draft),
      url: p.html_url
    }));

    return { configured: true, repo, branches, pulls, deploys };
  });
}
