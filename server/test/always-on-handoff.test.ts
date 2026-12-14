import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool } from "../src/modules/tools/service.ts";
import { watchProjects, watchTasks } from "../src/modules/always-on/service.ts";
import { saveRoomOverrides } from "../src/modules/agents/config.ts";
import { newId } from "../src/lib/ids.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let roomId: string;
let orgId: string;

beforeAll(async () => {
  t = await createTestContext();
  roomId = t.seed.rooms.tecnologia!;
  orgId = t.seed.orgId;
}, 60_000);
afterAll(async () => {
  await t.close();
});

async function makeAgent(name: string, tools: string[] = []): Promise<string> {
  const id = newId();
  await t.db.query(
    `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color)
     VALUES ($1, $2, $3, $4, 'Especialista', 'Tecnología', $5, '#3b82f6')`,
    [id, orgId, name.toLowerCase().replace(/\W+/g, "-"), name, name.charAt(0)]
  );
  await t.db.query(
    "INSERT INTO room_membership (room_id, principal_type, principal_id, role) VALUES ($1, 'agent', $2, 'agent')",
    [roomId, id]
  );
  if (tools.length) {
    await saveRoomOverrides(t.db, roomId, id, { toolIds: tools }, { type: "human", id: t.seed.users.seba! });
  }
  return id;
}

async function makeProject(title: string, coordinatorId: string): Promise<string> {
  const id = newId();
  await t.db.query(
    "INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id) VALUES ($1, $2, $3, $4, 'agent', $5)",
    [id, orgId, roomId, title, coordinatorId]
  );
  return id;
}

async function makeTask(
  projectId: string, title: string, status: string, ownerId: string, ageMinutes = 0
): Promise<string> {
  const id = newId();
  await t.db.query(
    `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'agent', $7, now() - make_interval(mins => $8))`,
    [id, projectId, roomId, title, title.toLowerCase(), status, ownerId, ageMinutes]
  );
  return id;
}

async function inboxCount(agentId: string, summary: string): Promise<number> {
  const [row] = await t.db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM agent_inbox WHERE agent_id = $1 AND summary = $2",
    [agentId, summary]
  );
  return row?.n ?? 0;
}

describe("delegación que despierta", () => {
  it("asignar despierta una sola vez y transferir a quien ya la tiene no repite", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Delegado Uno", ["github.commit_files"]);

    const added = await executeTool(runtime, {
      toolId: "desk.add_task",
      args: { title: "Implementar el endpoint del exportador", projectId: await makeProject("Exportador", bot), owner: "Delegado Uno" },
      actor: t.actor("teo"),
      roomId
    });
    expect(added.ok).toBe(true);
    expect(added.ok && added.data).toMatchObject({ woke: true, assignedTo: "Delegado Uno" });
    expect(await inboxCount(bot, "Tarea asignada")).toBe(1);

    const taskId = added.ok ? (added.data as { taskId: string }).taskId : "";
    const moved = await executeTool(runtime, {
      toolId: "desk.update_task",
      args: { taskId, owner: "Delegado Uno" },
      actor: t.actor("teo"),
      roomId
    });
    expect(moved.ok).toBe(true);
    expect(moved.ok && moved.data).toMatchObject({ woke: false });
    expect(await inboxCount(bot, "Tarea asignada")).toBe(1);
  });

  it("asignar a un agente sin la herramienta reasigna a quien sí puede", async () => {
    const runtime = runtimeOf(t.app.agora);
    const capable = await makeAgent("Capaz Dos", ["github.commit_files"]);
    const blind = await makeAgent("Sin Herramienta");

    const projectId = await makeProject("Importador", capable);
    const added = await executeTool(runtime, {
      toolId: "desk.add_task",
      args: { title: "Implementar la API del importador", projectId, owner: "Sin Herramienta" },
      actor: t.actor("teo"),
      roomId
    });
    expect(added.ok).toBe(true);
    expect(added.ok && added.data).toMatchObject({ reassignedTo: "Capaz Dos", woke: true });
    expect(await inboxCount(blind, "Tarea asignada")).toBe(0);
    expect(await inboxCount(capable, "Tarea asignada")).toBe(1);

    const taskId = added.ok ? (added.data as { taskId: string }).taskId : "";
    const [row] = await t.db.query<{ owner_id: string }>("SELECT owner_id FROM desk_task WHERE id = $1", [taskId]);
    expect(row?.owner_id).toBe(capable);
  });
});

describe("vigilante de tareas y proyectos", () => {
  it("una tarea en curso sin actividad despierta al responsable una vez por franja", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Vigilado Tres", ["github.commit_files"]);
    const projectId = await makeProject("Vigilancia", bot);
    await makeTask(projectId, "Revisar el código del módulo", "en curso", bot, 180);
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    expect(await inboxCount(bot, "Vigilancia de tarea")).toBe(1);

    await t.db.query("UPDATE agent_inbox SET status = 'done' WHERE agent_id = $1", [bot]);
    expect(await watchTasks(runtime, now)).toBe(0);
    expect(await inboxCount(bot, "Vigilancia de tarea")).toBe(1);
  });

  it("un bloqueo sin aviso deja una entrada con dueño y próximo paso", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Bloqueado Cuatro", ["github.commit_files"]);
    const projectId = await makeProject("Bloqueo", bot);
    const taskId = await makeTask(projectId, "Revisar el código trabado", "bloqueado", bot, 5);
    await t.db.query(
      `UPDATE desk_task SET block_reason = 'Falta la credencial del repositorio',
              details = 'Revisión del repo: el clon falla.\n\nBloqueo: falta la credencial del repositorio.\nPróximo paso: cargar la credencial del repositorio en Conectores.'
        WHERE id = $1`,
      [taskId]
    );
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    const [alert] = await t.db.query<{ needed: string; agent_id: string | null }>(
      "SELECT needed, agent_id FROM alert WHERE project_id = $1 AND status = 'open'", [projectId]);
    expect(alert?.needed).toContain("credencial");
    expect(alert?.agent_id).toBe(bot);
    expect(await watchTasks(runtime, now)).toBe(0);
  });

  it("un proyecto con tareas abiertas avisa y deja de avisar cuando están listas", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Coordinador Cinco", ["github.commit_files"]);
    const projectId = await makeProject("Proyecto Abierto", bot);
    const taskId = await makeTask(projectId, "Preparar la entrega", "pendiente", bot, 20);
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchProjects(runtime, now)).toBeGreaterThanOrEqual(1);
    expect(await inboxCount(bot, "Control de proyecto")).toBe(1);

    await t.db.query("UPDATE agent_inbox SET status = 'done' WHERE agent_id = $1", [bot]);
    expect(await watchProjects(runtime, now)).toBe(0);
    expect(await inboxCount(bot, "Control de proyecto")).toBe(1);

    await t.db.query("UPDATE desk_task SET status = 'listo' WHERE id = $1", [taskId]);
    expect(await watchProjects(runtime, new Date(now.getTime() + 30 * 60_000))).toBe(0);
  });
});
