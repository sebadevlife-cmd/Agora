import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "../src/lib/errors.ts";
import { newId } from "../src/lib/ids.ts";
import { getTool } from "../src/modules/tools/registry.ts";
import type { ToolContext } from "../src/modules/tools/registry.ts";
import { setDeployTransportForTests, type DeployTransport } from "../src/packs/ai-factory/connectors/agora-deploy.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let roomId: string;
let agentId: string;
let calls: string[];

const sha = (label: string) => createHash("sha1").update(label).digest("hex");
const targetOf = (label: string) => sha(`target-${label}`);
const startOf = (label: string) => sha(`start-${label}`);

beforeAll(async () => {
  t = await createTestContext();
  roomId = t.seed.rooms.tecnologia!;
  agentId = t.seed.agents.teo!;
}, 60_000);
afterAll(async () => {
  setDeployTransportForTests(null);
  await t.close();
});

function transport(handler: DeployTransport): DeployTransport {
  return async (options, script) => {
    calls.push(script.includes("::PHASE=preflight") ? "preflight" : "deploy");
    return handler(options, script);
  };
}

function ok(output: string) {
  return { exitCode: 0, output };
}

function preflight(target: string, start: string) {
  return ok(`::PHASE=preflight\n::BRANCH=main\n::HEAD=${start}\n::TARGET=${target}\n`);
}

async function approvedContext(secret: (name: string) => Promise<string>): Promise<ToolContext> {
  const jobId = newId();
  await t.db.query(
    `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, status, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, 'agent.task', $5, 'running', 'agent', $4)`,
    [jobId, t.seed.orgId, roomId, agentId, `deploy-test:${jobId}`]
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
    agentConfig: null, env: {} as never, secret
  } as unknown as ToolContext;
}

async function withSecret(label: string): Promise<ToolContext> {
  return approvedContext(async (name) => {
    expect(name).toBe("ssh.agora_deploy");
    return `private-key-${label}`;
  });
}

async function deployTask(title: string): Promise<string> {
  const projectId = newId();
  await t.db.query(
    `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
     VALUES ($1, $2, $3, $4, 'agent', $5)`,
    [projectId, t.seed.orgId, roomId, `Deploy ${title}`, agentId]
  );
  const taskId = newId();
  await t.db.query(
    `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id)
     VALUES ($1, $2, $3, $4, $5, 'en curso', 'agent', $6)`,
    [taskId, projectId, roomId, title, title.toLowerCase(), agentId]
  );
  return taskId;
}

async function runs(target: string) {
  return t.db.query<{ status: string; backup_path: string | null; deployed_commit: string | null; migrations: string[] }>(
    "SELECT status, backup_path, deployed_commit, migrations FROM deploy_run WHERE target_commit = $1", [target]);
}

const tool = () => getTool("ops.deploy")!;

describe("ops.deploy", () => {
  it("despliega de punta a punta y registra la evidencia", async () => {
    calls = [];
    const start = startOf("happy");
    const target = targetOf("happy");
    const backup = `/data/agora-backups/deploy-20261210-${start.slice(0, 7)}`;
    const taskId = await deployTask("Desplegar la versión nueva");
    setDeployTransportForTests(transport((_options, script) => {
      if (script.includes("::PHASE=preflight")) return Promise.resolve(preflight(target, start));
      expect(script).toContain(`TARGET='${target}'`);
      return Promise.resolve(ok([
        `::PHASE=deploy`, `::START=${start}`, `::BACKUP=${backup}`,
        "::MIGRATIONS=1290_ops_deploy.sql", `::DEPLOYED=${target}`, "::HEALTH=ok"
      ].join("\n")));
    }));

    const result = await tool().handler({ taskId }, await withSecret("happy"));
    expect(result.data).toMatchObject({
      reused: false, status: "succeeded", startCommit: start, deployedCommit: target,
      migrations: ["1290_ops_deploy.sql"], backupPath: backup, health: "ok", host: "116.203.134.115"
    });
    expect(result.summary).toContain("Health OK");
    expect(result.summary).not.toContain("private-key");
    expect(calls).toEqual(["preflight", "deploy"]);

    const [row] = await runs(target);
    expect(row).toMatchObject({ status: "succeeded", backup_path: backup, deployed_commit: target });
    const [task] = await t.db.query<{ details: string }>("SELECT details FROM desk_task WHERE id = $1", [taskId]);
    expect(task?.details).toContain("health OK");
    expect(task?.details).toContain(backup);
  });

  it("si falla el typecheck no reinicia y deja el código como estaba", async () => {
    calls = [];
    const start = startOf("typecheck");
    const target = targetOf("typecheck");
    setDeployTransportForTests(transport((_options, script) => script.includes("::PHASE=preflight")
      ? Promise.resolve(preflight(target, start))
      : Promise.resolve({ exitCode: 20, output: [
        "tsc: dos errores", `::START=${start}`, "::BACKUP=/data/agora-backups/deploy-typecheck", "::FAIL=typecheck"
      ].join("\n") })));

    await expect(tool().handler({}, await withSecret("typecheck"))).rejects.toMatchObject({
      code: "deploy_typecheck_failed", message: expect.stringContaining("no se reinició")
    });
    const [row] = await runs(target);
    expect(row?.status).toBe("failed");
    expect(calls).toEqual(["preflight", "deploy"]);
  });

  it("si falla el health vuelve al commit y al respaldo anteriores", async () => {
    calls = [];
    const start = startOf("health");
    const target = targetOf("health");
    setDeployTransportForTests(transport((_options, script) => script.includes("::PHASE=preflight")
      ? Promise.resolve(preflight(target, start))
      : Promise.resolve({ exitCode: 30, output: [
        `::START=${start}`, "::BACKUP=/data/agora-backups/deploy-health", `::DEPLOYED=${target}`,
        "::HEALTH=failed", `::ROLLED_BACK=${start}`, "::FAIL=health"
      ].join("\n") })));

    await expect(tool().handler({}, await withSecret("health"))).rejects.toMatchObject({
      code: "deploy_health_failed", message: expect.stringContaining("Rollback")
    });
    const [row] = await runs(target);
    expect(row).toMatchObject({ status: "failed", deployed_commit: start });
  });

  it("aborta antes de bajar nada si hay cambios locales sin commitear", async () => {
    calls = [];
    const target = targetOf("dirty");
    setDeployTransportForTests(transport((_options, script) => script.includes("::PHASE=preflight")
      ? Promise.resolve({ exitCode: 10, output: "::PHASE=preflight\n::BRANCH=main\n::DIRTY\n M server/src/app.ts\n" })
      : Promise.reject(new Error("no debe desplegar"))));

    await expect(tool().handler({}, await withSecret("dirty"))).rejects.toMatchObject({
      code: "deploy_local_changes", message: expect.stringContaining("server/src/app.ts")
    });
    expect(calls).toEqual(["preflight"]);
    expect(await runs(target)).toHaveLength(0);
  });

  it("un segundo pedido del mismo commit no despliega otra vez", async () => {
    calls = [];
    const start = startOf("repeat");
    const target = targetOf("repeat");
    setDeployTransportForTests(transport((_options, script) => {
      if (script.includes("::PHASE=preflight")) return Promise.resolve(preflight(target, start));
      return Promise.resolve(ok(`::START=${start}\n::BACKUP=/data/agora-backups/deploy-repeat\n::MIGRATIONS=\n::DEPLOYED=${target}\n::HEALTH=ok`));
    }));

    const ctx = await withSecret("repeat");
    const first = await tool().handler({}, ctx);
    const second = await tool().handler({}, ctx);
    expect(first.data).toMatchObject({ reused: false });
    expect(second.data).toMatchObject({ reused: true, deployedCommit: target });
    expect(calls.filter((call) => call === "deploy")).toHaveLength(1);
    expect(await runs(target)).toHaveLength(1);
  });

  it("sin el secreto ssh.agora_deploy falla claro y no toca el servidor", async () => {
    calls = [];
    setDeployTransportForTests(transport(() => Promise.reject(new Error("no debe usar SSH"))));
    const ctx = await approvedContext(async () => {
      throw new AppError(404, "secret_not_found", "El secreto no existe.");
    });

    await expect(tool().handler({}, ctx)).rejects.toMatchObject({
      code: "ssh_unconfigured", message: expect.stringContaining("ssh.agora_deploy")
    });
    expect(calls).toHaveLength(0);
  });
});
