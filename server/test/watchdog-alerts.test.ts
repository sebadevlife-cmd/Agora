import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { watchTasks } from "../src/modules/always-on/service.ts";
import { blockNote } from "../src/modules/always-on/blocked-alerts.ts";
import { onApprovalRejected } from "../src/modules/alerts/service.ts";
import type { ApprovalRow } from "../src/modules/tools/service.ts";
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

async function makeProject(title: string, coordinatorId: string): Promise<string> {
  const id = newId();
  await t.db.query(
    "INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id) VALUES ($1, $2, $3, $4, 'agent', $5)",
    [id, orgId, roomId, title, coordinatorId]
  );
  return id;
}

async function makeTask(
  projectId: string, title: string, status: string, ownerId: string,
  input: { details?: string; blockReason?: string } = {}
): Promise<string> {
  const id = newId();
  await t.db.query(
    `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, details, block_reason, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'agent', $7, $8, $9, now() - interval '10 minutes')`,
    [id, projectId, roomId, title, title.toLowerCase(), status, ownerId, input.details ?? "", input.blockReason ?? ""]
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

async function alertsOf(projectId: string) {
  return t.db.query<{ id: string; title: string; reason: string; needed: string; status: string }>(
    "SELECT id, title, reason, needed, status FROM alert WHERE project_id = $1 ORDER BY created_at",
    [projectId]
  );
}

describe("avisos de tareas bloqueadas", () => {
  it("usa el bloqueo y el próximo paso del último bloque del detalle", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Detallista Uno");
    const projectId = await makeProject("Canal de soporte", bot);
    await makeTask(projectId, "Conectar el aviso de Slack", "bloqueado", bot, {
      details: "Evidencia: el webhook de Slack responde 403 al publicar.\nNota: El webhook devuelve 403 porque falta el scope chat:write. Próximo paso: que un editor de la sala agregue el scope chat:write en la app de Slack."
    });
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    const [alert] = await alertsOf(projectId);
    expect(alert?.title).toContain("1 tarea bloqueada");
    expect(alert?.reason).toContain("403");
    expect(alert?.reason).toContain("chat:write");
    expect(alert?.reason).not.toContain("no tiene un próximo paso escrito");
    expect(alert?.reason).toContain("Evidencia: el webhook de Slack responde 403");
    expect(alert?.needed).toContain("agregue el scope chat:write");
  });

  it("lee el bloqueo de la Nota y cita la Evidencia en el caso del número de WhatsApp", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("WhatsApp Seis");
    const projectId = await makeProject("Alta del número de WhatsApp", bot);
    await makeTask(projectId, "Registrar el número de WhatsApp de la sala", "bloqueado", bot, {
      details: "Evidencia: tools.discover … 0 herramientas y 0 credenciales guardadas en la sala… Nota: Registrar y verificar el número requiere acceso a la cuenta de WhatsApp Business del cliente en Meta Business Suite y el código de verificación que recibe el titular…"
    });
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    const [alert] = await alertsOf(projectId);
    expect(alert?.reason).toContain("requiere acceso a la cuenta de WhatsApp Business");
    expect(alert?.reason).toContain("código de verificación que recibe el titular");
    expect(alert?.reason).toContain("Evidencia: tools.discover");
    expect(alert?.reason).toContain("0 credenciales guardadas en la sala");
    expect(alert?.needed).toContain("escribí el próximo paso");
  });

  it("toma el bloqueo de la Nota y no repite el título en el caso de Moodle", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Moodle Siete");
    const projectId = await makeProject("Relevamiento de Moodle", bot);
    await makeTask(projectId, "Relevar el entorno de Moodle", "bloqueado", bot, {
      details: "Evidencia: ops.server_read devolvió 0 hosts configurados.\nNota: Relevar el entorno de Moodle. Falta confirmar el host y las credenciales SSH del servidor de Moodle antes de relevar la versión de PHP. Además hay que pedir la clave al proveedor de hosting y esperar su respuesta."
    });
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    const [alert] = await alertsOf(projectId);
    expect(alert?.reason).toContain("Falta confirmar el host y las credenciales SSH");
    expect(alert?.reason).not.toContain("Relevar el entorno de Moodle.");
    expect(alert?.reason).toContain("Evidencia: ops.server_read devolvió 0 hosts configurados");
    expect(alert?.needed).toContain("escribí el próximo paso");
  });

  it("recorta el bloqueo largo en una frase y deja el detalle como dato", () => {
    const note = blockNote(`Nota: ${"falta el token de acceso del proveedor y la ruta del servidor ".repeat(8)}`, "Cargar archivos");
    expect(note).not.toBeNull();
    expect(note!.block.length).toBeLessThanOrEqual(281);
    expect(note!.block.endsWith("…")).toBe(true);
    expect(note!.detail.length).toBeGreaterThan(note!.block.length);
  });

  it("sin detalle, despierta al responsable y no avisa a la persona", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Sin Detalle Dos");
    const projectId = await makeProject("Migración pendiente", bot);
    await makeTask(projectId, "Migrar la tabla de clientes", "bloqueado", bot);
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    expect(await inboxCount(bot, "Próximo paso")).toBe(1);
    expect(await alertsOf(projectId)).toHaveLength(0);

    await t.db.query("UPDATE agent_inbox SET status = 'done' WHERE agent_id = $1", [bot]);
    expect(await watchTasks(runtime, now)).toBe(0);
    expect(await inboxCount(bot, "Próximo paso")).toBe(1);
  });

  it("agrupa por proyecto y no duplica dentro de la misma franja", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Agrupador Tres");
    const projectId = await makeProject("Lanzamiento de otoño", bot);
    await makeTask(projectId, "Publicar la página de precios", "bloqueado", bot, {
      details: "Bloqueo: falta la imagen final del hero.\nPróximo paso: pedirla a diseño y publicar."
    });
    await makeTask(projectId, "Conectar el formulario", "bloqueado", bot, {
      details: "Bloqueo: el formulario apunta a un endpoint que devuelve 500.\nPróximo paso: corregir la ruta del endpoint."
    });
    const now = new Date(Date.now() + 2 * 60 * 60_000);

    expect(await watchTasks(runtime, now)).toBe(1);
    const alerts = await alertsOf(projectId);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toContain("2 tareas bloqueadas");
    expect(alerts[0]!.reason).toContain("Publicar la página de precios");
    expect(alerts[0]!.reason).toContain("Conectar el formulario");
    expect(alerts[0]!.needed).toContain("corregir la ruta del endpoint");

    expect(await watchTasks(runtime, now)).toBe(0);
    expect(await alertsOf(projectId)).toHaveLength(1);
  });

  it("cierra solo el aviso cuando la tarea sale de bloqueado", async () => {
    const runtime = runtimeOf(t.app.agora);
    const bot = await makeAgent("Desbloqueado Cuatro");
    const projectId = await makeProject("Panel interno", bot);
    const taskId = await makeTask(projectId, "Conectar el panel con la API", "bloqueado", bot, {
      details: "Bloqueo: la API responde 401 porque falta el token.\nPróximo paso: cargar el token en Conectores."
    });
    const now = new Date(Date.now() + 2 * 60 * 60_000);
    expect(await watchTasks(runtime, now)).toBe(1);
    expect((await alertsOf(projectId))[0]?.status).toBe("open");

    await t.db.query("UPDATE desk_task SET status = 'en curso' WHERE id = $1", [taskId]);
    // La tarea vuelve a «en curso» con actividad reciente: el vigilante no la retoma.
    await t.db.query("UPDATE desk_task SET updated_at = $2 WHERE id = $1", [taskId, now]);
    expect(await watchTasks(runtime, now)).toBe(0);
    expect((await alertsOf(projectId))[0]?.status).toBe("resolved");
  });
});

describe("permiso denegado", () => {
  it("nombra la capacidad denegada y quién puede habilitarla", async () => {
    const bot = await makeAgent("Escalador Cinco");
    const projectId = await makeProject("Soporte de guardia", bot);
    const taskId = await makeTask(projectId, "Escalar los tickets de la guardia", "en curso", bot);
    const jobId = newId();
    await t.db.query(
      `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, status, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, 'agent.task', $5, 'running', 'agent', $4)`,
      [jobId, orgId, roomId, bot, `denied-test:${jobId}`]
    );
    const [approval] = await t.db.query<ApprovalRow>(
      `INSERT INTO tool_approval (id, org_id, room_id, tool_id, requested_by_type, requested_by_id, args, args_hash,
                                  job_id, step_key, status, reason, decided_by_type, decided_by_id, decided_at)
       VALUES ($1, $2, $3, 'helpdesk.escalate', 'agent', $4, '{}'::jsonb, 'hash', $5, $6, 'rejected',
               'La guardia no está de acuerdo.', 'human', $7, now())
       RETURNING *`,
      [newId(), orgId, roomId, bot, jobId, newId(), t.seed.users.seba!]
    );
    const [room] = await t.db.query<{ name: string }>("SELECT name FROM room WHERE id = $1", [roomId]);

    await t.db.tx((q) => onApprovalRejected(q, approval!, t.actor("seba")));

    const [alert] = await t.db.query<{ reason: string; needed: string; kind: string; task_id: string }>(
      "SELECT reason, needed, kind, task_id FROM alert WHERE dedupe_key = $1",
      [`denied:${taskId}`]
    );
    expect(alert?.kind).toBe("denied");
    expect(alert?.reason).toContain("Escalar tickets");
    expect(alert?.reason).toContain("helpdesk.external");
    expect(alert?.reason).toContain(room!.name);
    expect(alert?.needed).toContain("owner o editor");
    expect(alert?.needed).toContain("helpdesk.external");
    expect(alert?.needed).toContain(room!.name);
  });
});
