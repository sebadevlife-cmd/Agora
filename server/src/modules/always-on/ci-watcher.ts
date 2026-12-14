import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Actor } from "../../lib/principal.ts";
import { LiveGitHub } from "../../packs/ai-factory/connectors/github.ts";
import { raiseAlert } from "../alerts/service.ts";
import { vaultOf } from "../vault/module.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { enqueueInbox } from "./service.ts";

const execFileAsync = promisify(execFile);
const REPO = "sebadevlife-cmd/Agora";
const INTERVAL_MS = 180_000;
const SUPERVISOR_MS = 900_000;
const STALL_ESCALATE_CYCLES = 3;

let lastRunAt = 0;
let lastSupervisorAt = 0;
const lastPrState = new Map<number, string>();
const stallCounts = new Map<string, number>();
let lastPendingDeploySha = "";

async function findAgentId(runtime: Runtime, roomId: string, name: string): Promise<string | null> {
  const [row] = await runtime.db.query<{ id: string }>(
    `SELECT a.id FROM agent a
       JOIN room_membership m ON m.principal_id = a.id AND m.principal_type = 'agent'
      WHERE m.room_id = $1 AND a.archived_at IS NULL AND lower(a.name) = lower($2)
      LIMIT 1`,
    [roomId, name]
  );
  return row?.id ?? null;
}

async function pauseAndEscalate(
  runtime: Runtime,
  room: { id: string; org_id: string },
  title: string,
  reason: string,
  needed: string,
  dedupeKey: string
) {
  await runtime.db.query("UPDATE room SET always_on_paused = true WHERE id = $1", [room.id]);
  await runtime.db.query("UPDATE agent_timer SET status = 'cancelled' WHERE room_id = $1 AND status = 'pending'", [room.id]);
  await runtime.db.query("UPDATE agent_inbox SET status = 'cancelled' WHERE room_id = $1 AND status = 'pending'", [room.id]);
  await raiseAlert(runtime.db, {
    orgId: room.org_id,
    roomId: room.id,
    kind: "stuck",
    title,
    reason,
    needed,
    dedupeKey
  });
}

async function cancelNoisyTimers(runtime: Runtime, roomId: string) {
  const noisy = await runtime.db.query<{ author_id: string }>(
    `SELECT author_id FROM message
      WHERE room_id = $1 AND author_type = 'agent'
        AND created_at >= now() - interval '90 minutes'
        AND text ~* 'sin novedad|sin cambios|sigue sin fusionar|mismo sha'
      GROUP BY author_id
      HAVING count(*) >= 2`,
    [roomId]
  );
  for (const row of noisy) {
    await runtime.db.query(
      "UPDATE agent_timer SET status = 'cancelled' WHERE room_id = $1 AND agent_id = $2 AND status = 'pending'",
      [roomId, row.author_id]
    );
  }
}

async function checkServerSync(runtime: Runtime, room: { id: string; org_id: string }, daniId: string | null): Promise<boolean> {
  if (!daniId) return false;
  try {
    const { stdout: headOut } = await execFileAsync("git", ["-C", "/data/agora", "rev-parse", "HEAD"], { timeout: 5000 });
    const { stdout: remoteOut } = await execFileAsync("git", ["-C", "/data/agora", "ls-remote", "origin", "main"], { timeout: 8000 });
    const headSha = headOut.trim();
    const remoteSha = remoteOut.trim().split(/\s+/)[0] ?? "";
    if (!headSha || !remoteSha || headSha === remoteSha) return false;
    if (lastPendingDeploySha === remoteSha) return true;
    lastPendingDeploySha = remoteSha;
    const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: daniId } };
    await enqueueInbox(runtime.db, actor, room.id, daniId, {
      source: "schedule",
      summary: "Deploy pendiente en main",
      detail: `origin/main avanzó a ${remoteSha.slice(0, 7)} (producción sigue en ${headSha.slice(0, 7)}). Ejecutá deploy.trigger y verificá /health con ops.server_read.`,
      idempotencyKey: `ci-watcher:deploy:${remoteSha}`
    });
    return true;
  } catch {
    return false;
  }
}

export async function watchCiAndServer(runtime: Runtime): Promise<void> {
  const now = Date.now();
  if (now - lastRunAt < INTERVAL_MS) return;
  lastRunAt = now;

  try {
    const [room] = await runtime.db.query<{ id: string; org_id: string; always_on_paused: boolean }>(
      "SELECT id, org_id, always_on_paused FROM room WHERE slug = 'ai-factory' LIMIT 1"
    );
    if (!room || room.always_on_paused) return;

    const daniId = await findAgentId(runtime, room.id, "Dani");
    const quiqueId = await findAgentId(runtime, room.id, "Quique");

    await cancelNoisyTimers(runtime, room.id);

    const token = await vaultOf(runtime).reveal(runtime.db, room.org_id, "github.token").catch(() => null);
    if (token) {
      const res = await fetch(`https://api.github.com/repos/${REPO}/pulls?state=open&per_page=10`, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "user-agent": "agora-ci-watcher"
        },
        signal: AbortSignal.timeout(10_000)
      });
      if (res.ok) {
        const pulls = (await res.json()) as Array<{ number: number; title: string; head: { ref: string; sha: string } }>;
        const gh = new LiveGitHub(token, "https://api.github.com");

        // Plan ordenado: primero resolver cualquier PR en rojo (solo Quique), luego mergear PRs en verde (solo Dani).
        const evaluated: Array<{ pr: typeof pulls[number]; status: string; failed: string }> = [];
        for (const pr of pulls) {
          const summary = await gh.checks(REPO, pr.head.sha).catch(() => null);
          if (!summary) continue;
          const failed = summary.checks
            .flatMap((c) => c.failedSteps?.length ? c.failedSteps : [`${c.name} (${c.conclusion ?? "failure"})`])
            .slice(0, 5)
            .join("; ");
          evaluated.push({ pr, status: summary.status, failed });
        }

        const failing = evaluated.find((e) => e.status === "failure");
        if (failing) {
          const key = `fail:${failing.pr.number}:${failing.pr.head.sha}`;
          if (lastPrState.get(failing.pr.number) !== `${failing.pr.head.sha}:failure`) {
            lastPrState.set(failing.pr.number, `${failing.pr.head.sha}:failure`);
            stallCounts.set(key, 1);
            if (quiqueId) {
              const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: quiqueId } };
              await enqueueInbox(runtime.db, actor, room.id, quiqueId, {
                source: "schedule",
                summary: `Plan paso 1 · CI en rojo PR #${failing.pr.number}`,
                detail: `Siguiente paso único del plan: el PR #${failing.pr.number} (${failing.pr.head.ref}, ${failing.pr.head.sha.slice(0, 7)}) falló en CI (${failing.failed}). Corregilo directo en esa rama sin preguntar.`,
                idempotencyKey: `ci-watcher:${key}`
              });
            }
          } else if (now - lastSupervisorAt >= SUPERVISOR_MS) {
            const count = (stallCounts.get(key) ?? 1) + 1;
            stallCounts.set(key, count);
            if (count >= STALL_ESCALATE_CYCLES) {
              await pauseAndEscalate(
                runtime,
                room,
                `Sala pausada: PR #${failing.pr.number} sigue en rojo`,
                `El PR #${failing.pr.number} (${failing.pr.head.ref}, ${failing.pr.head.sha.slice(0, 7)}) lleva ${count} ciclos fallando en CI (${failing.failed}) sin avance.`,
                "Se pausaron las iteraciones automáticas de la sala para evitar bucles. Revisá el PR manualmente y reanudá la sala desde el indicador inferior.",
                `ci-watcher:escalate:${key}`
              );
              return;
            }
          }
          if (now - lastSupervisorAt >= SUPERVISOR_MS) lastSupervisorAt = now;
          return;
        }

        const passing = evaluated.find((e) => e.status === "success");
        if (passing && daniId) {
          const stateKey = `${passing.pr.head.sha}:success`;
          if (lastPrState.get(passing.pr.number) !== stateKey) {
            lastPrState.set(passing.pr.number, stateKey);
            const actor: Actor = { orgId: room.org_id, principal: { type: "agent", id: daniId } };
            await enqueueInbox(runtime.db, actor, room.id, daniId, {
              source: "schedule",
              summary: `Plan paso 2 · Merge PR #${passing.pr.number}`,
              detail: `Siguiente paso único del plan: el PR #${passing.pr.number} (${passing.pr.head.ref}) pasó CI en verde. Fusionalo con github.merge_pr y dispará deploy.trigger.`,
              idempotencyKey: `ci-watcher:ok:${passing.pr.number}:${passing.pr.head.sha}`
            });
            return;
          }
        }
      }
    }

    await checkServerSync(runtime, room, daniId);
    if (now - lastSupervisorAt >= SUPERVISOR_MS) lastSupervisorAt = now;
  } catch {
    // Nunca romper el pulso de always-on.
  }
}
