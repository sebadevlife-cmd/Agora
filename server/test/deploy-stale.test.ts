import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/lib/ids.ts";
import { getTool } from "../src/modules/tools/registry.ts";
import type { ToolContext } from "../src/modules/tools/registry.ts";
import { drainInbox } from "../src/modules/always-on/service.ts";
import { setDeployTransportForTests, type DeployTransport } from "../src/packs/ai-factory/connectors/agora-deploy.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let roomId: string;
let agentId: string;

const sha = (label: string) => createHash("sha1").update(label).digest("hex");

beforeAll(async () => {
  t = await createTestContext();
  roomId = t.seed.rooms.tecnologia!;
  agentId = t.seed.agents.teo!;
}, 60_000);

afterAll(async () => {
  setDeployTransportForTests(null);
  await t.close();
});

async function insertRun(target: string, minutesAgo: number, status = "running"): Promise<string> {
  const id = newId();
  await t.db.query(
    `INSERT INTO deploy_run (id, org_id, room_id, requested_by_type, requested_by_id, host, code_path,
                             target_commit, status, created_at)
     VALUES ($1, $2, $3, 'agent', $4, '116.203.134.115', '/data/agora', $5, $6, now() - make_interval(mins => $7))`,
    [id, t.seed.orgId, roomId, agentId, target, status, minutesAgo]
  );
  return id;
}

async function runRow(id: string) {
  const [row] = await t.db.query<{ status: string; health: string | null; detail: string }>(
    "SELECT status, health, detail FROM deploy_run WHERE id = $1", [id]);
  return row;
}

async function approvedContext(): Promise<ToolContext> {
  const jobId = newId();
  await t.db.query(
    `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, status, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, 'agent.task', $5, 'running', 'agent', $4)`,
    [jobId, t.seed.orgId, roomId, agentId, `deploy-stale:${jobId}`]
  );
  const stepKey = newId();
  await t.db.query(
    `INSERT INTO tool_approval (id, org_id, room_id, tool_id, requested_by_type, requested_by_id, args, args_hash,
                                job_id, step_key, status, decided_by_type, decided_by_id, decided_at)
     VALUES ($1, $2, $3, 'ops.deploy', 'agent', $4, '{}'::jsonb, 'hash', $5, $6, 'approved', 'human', $7, now())`,
    [newId(), t.seed.orgId, roomId, agentId, jobId, stepKey, t.seed.users.seba!]
  );
  return {
    db: t.db, actor: t.actor("teo"), roomId, role: "agent",
    job: { id: jobId, stepKey }, idempotencyKey: `tool:${jobId}:${stepKey}`,
    config: { knownHosts: "116.203.134.115 ssh-ed25519 AAAAC3test" },
    agentConfig: null, env: {} as never,
    secret: async () => "private-key-deploy-stale"
  } as unknown as ToolContext;
}

const ok = (output: string) => ({ exitCode: 0, output });

describe("intentos de deploy cortados", () => {
  it("el barrido libera el intento viejo y no toca el reciente", async () => {
    const viejo = await insertRun(sha("stale-old"), 25);
    const reciente = await insertRun(sha("stale-new"), 5);

    await drainInbox(runtimeOf(t.app.agora), new Date());

    const oldRow = await runRow(viejo);
    expect(oldRow?.status).toBe("failed");
    expect(oldRow?.health).toBe("failed");
    expect(oldRow?.detail).toContain("20 minutos");
    expect((await runRow(reciente))?.status).toBe("running");
  });

  it("dice cuánto lleva el deploy en curso y deja reintentar el mismo commit cuando se libera", async () => {
    const target = sha("stale-retry");
    const runId = await insertRun(target, 3);

    let deploys = 0;
    const transport: DeployTransport = async (_options, script) => {
      if (script.includes("::PHASE=preflight")) {
        return ok(`::PHASE=preflight\n::BRANCH=main\n::HEAD=${sha("start-retry")}\n::TARGET=${target}\n`);
      }
      deploys += 1;
      return ok(`::START=${sha("start-retry")}\n::BACKUP=/data/agora-backups/deploy-retry\n::MIGRATIONS=\n::DEPLOYED=${target}\n::HEALTH=ok`);
    };
    setDeployTransportForTests(transport);

    const tool = getTool("ops.deploy")!;
    await expect(tool.handler({}, await approvedContext())).rejects.toMatchObject({
      code: "deploy_in_progress",
      message: expect.stringContaining("en curso desde hace 3 minutos")
    });
    expect(deploys).toBe(0);

    // Pasa el plazo: el mismo pedido ahora libera el intento viejo y despliega.
    await t.db.query("UPDATE deploy_run SET created_at = now() - interval '25 minutes' WHERE id = $1", [runId]);

    const result = await tool.handler({}, await approvedContext());
    expect(result.data).toMatchObject({ status: "succeeded", deployedCommit: target });
    expect(result.summary).toContain("Se liberó un intento anterior cortado");

    expect((await runRow(runId))?.status).toBe("failed");
    const rows = await t.db.query<{ status: string }>("SELECT status FROM deploy_run WHERE target_commit = $1", [target]);
    expect(rows.map((row) => row.status)).toEqual(["failed", "succeeded"]);
  });
});
