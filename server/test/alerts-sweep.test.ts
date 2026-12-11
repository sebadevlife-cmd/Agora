import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drainInbox } from "../src/modules/always-on/service.ts";
import { newId } from "../src/lib/ids.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let orgId: string;
let roomId: string;

beforeAll(async () => {
  t = await createTestContext();
  orgId = t.seed.orgId;
  roomId = t.seed.rooms.tecnologia!;
}, 60_000);

afterAll(async () => {
  await t.close();
});

async function makeAgent(name: string): Promise<string> {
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
  return id;
}

async function makeProject(title: string, agentId: string): Promise<string> {
  const id = newId();
  await t.db.query(
    "INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id) VALUES ($1, $2, $3, $4, 'agent', $5)",
    [id, orgId, roomId, title, agentId]
  );
  return id;
}

async function makeTask(projectId: string, title: string, status: string, ownerId: string, details = ""): Promise<string> {
  const id = newId();
  await t.db.query(
    `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, details, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'agent', $7, $8, now() - interval '10 minutes')`,
    [id, projectId, roomId, title, title.toLowerCase(), status, ownerId, details]
  );
  return id;
}

async function makeAlert(input: {
  taskId: string; projectId: string; agentId: string; kind: string; dedupeKey: string; title: string;
}): Promise<string> {
  const id = newId();
  await t.db.query(
    `INSERT INTO alert (id, org_id, room_id, kind, severity, task_id, project_id, agent_id, title, reason, needed, dedupe_key, status, notified_at)
     VALUES ($1, $2, $3, $4, 'action', $5, $6, $7, $8, 'Motivo de prueba.', 'Necesito algo.', $9, 'open', now())`,
    [id, orgId, roomId, input.kind, input.taskId, input.projectId, input.agentId, input.title, input.dedupeKey]
  );
  return id;
}

async function alertRow(id: string): Promise<{ status: string }> {
  const [row] = await t.db.query<{ status: string }>("SELECT status FROM alert WHERE id = $1", [id]);
  return row!;
}

describe("barrido de avisos", () => {
  it("cierra el aviso que ya no aplica, cierra el proyecto terminado y deja el vigente", async () => {
    const bot = await makeAgent("Barrido Uno");

    // 1. Aviso viejo sobre una tarea que ya volvió a «en curso»: no aplica más.
    const proyectoViejo = await makeProject("Panel de barrido", bot);
    const tareaVieja = await makeTask(proyectoViejo, "Ordenar la planilla de barrido", "en curso", bot);
    const avisoViejo = await makeAlert({
      taskId: tareaVieja, projectId: proyectoViejo, agentId: bot, kind: "stuck",
      dedupeKey: `stuck:${tareaVieja}`, title: "Tarea atascada vieja"
    });

    // 2. Proyecto con todas sus tareas listas: se cierra solo y deja su aviso.
    const proyectoListo = await makeProject("Proyecto terminado", bot);
    await makeTask(proyectoListo, "Publicar el resumen", "listo", bot);

    // 3. Aviso vigente: la tarea sigue bloqueada.
    const proyectoBloqueado = await makeProject("Bloqueo vigente", bot);
    const tareaBloqueada = await makeTask(proyectoBloqueado, "Esperar la credencial", "bloqueado", bot,
      "Bloqueo: falta la clave del proveedor.\nPróximo paso: cargarla en Conectores.");
    const avisoVigente = await makeAlert({
      taskId: tareaBloqueada, projectId: proyectoBloqueado, agentId: bot, kind: "stuck",
      dedupeKey: `blocked:${proyectoBloqueado}:1`, title: "Bloqueo vigente"
    });

    await drainInbox(runtimeOf(t.app.agora), new Date());

    expect((await alertRow(avisoViejo)).status).toBe("resolved");
    expect((await alertRow(avisoVigente)).status).toBe("open");

    const [proyecto] = await t.db.query<{ status: string }>("SELECT status FROM desk_project WHERE id = $1", [proyectoListo]);
    expect(proyecto?.status).toBe("listo");

    const [avisoCierre] = await t.db.query<{ title: string }>(
      "SELECT title FROM alert WHERE project_id = $1 AND kind = 'project_done'",
      [proyectoListo]
    );
    expect(avisoCierre?.title).toBe("Proyecto terminado");
  });
});
