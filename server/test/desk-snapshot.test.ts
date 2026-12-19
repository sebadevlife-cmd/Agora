import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deskSnapshot, syncDeskMessage } from "../src/modules/desk/ownership.ts";
import { newId } from "../src/lib/ids.ts";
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

async function count(table: string): Promise<number> {
  const rows = await t.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0]!.n;
}

describe("la mesa no escribe al leer", () => {
  it("el snapshot no crea proyectos ni tareas desde mensajes viejos", async () => {
    const projectsBefore = await count("desk_project");
    const tasksBefore = await count("desk_task");
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text)
       VALUES ($1, $2, 'human', $3, 'Tarea: Hacer el informe del mes')`,
      [newId(), roomId, newId()]
    );
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text)
       VALUES ($1, $2, 'human', $3, 'borramos este proyecto')`,
      [newId(), roomId, newId()]
    );
    await deskSnapshot(t.db, roomId);
    expect(await count("desk_project")).toBe(projectsBefore);
    expect(await count("desk_task")).toBe(tasksBefore);
  });

  it("un mensaje «borramos este proyecto» saca los proyectos activos", async () => {
    const projectId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
       VALUES ($1, $2, $3, 'Proyecto a quitar', 'human', $4)`,
      [projectId, orgId, roomId, newId()]
    );
    await syncDeskMessage(t.db, {
      orgId,
      roomId,
      author: { type: "human", id: newId() },
      text: "borramos este proyecto"
    });
    const row = await t.db.query<{ status: string }>("SELECT status FROM desk_project WHERE id = $1", [projectId]);
    expect(row[0]!.status).toBe("archivado");
  });
});

describe("cierre de proyecto por ruta", () => {
  it("cierra un proyecto cuyas tareas están listas", async () => {
    const seba = t.actor("seba");
    await t.db.query(
      `INSERT INTO room_membership (room_id, principal_type, principal_id, role)
       VALUES ($1, 'human', $2, 'owner') ON CONFLICT DO NOTHING`,
      [roomId, seba.principal.id]
    );
    const client = t.as(await t.login("seba"));
    const projectId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
       VALUES ($1, $2, $3, 'Proyecto de cierre', 'human', $4)`,
      [projectId, orgId, roomId, newId()]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status)
       VALUES ($1, $2, $3, 'Tarea de cierre', 'tarea de cierre', 'listo')`,
      [newId(), projectId, roomId]
    );
    const res = await client.post(`/rooms/${roomId}/desk/projects/${projectId}/complete`);
    expect(res.statusCode).toBe(200);
    const row = await t.db.query<{ status: string }>("SELECT status FROM desk_project WHERE id = $1", [projectId]);
    expect(row[0]!.status).toBe("listo");
  });

  it("al cerrar el proyecto activo sube el siguiente en espera", async () => {
    const seba = t.actor("seba");
    await t.db.query(
      `INSERT INTO room_membership (room_id, principal_type, principal_id, role)
       VALUES ($1, 'human', $2, 'owner') ON CONFLICT DO NOTHING`,
      [roomId, seba.principal.id]
    );
    await t.db.query("UPDATE desk_project SET status = 'archivado' WHERE room_id = $1 AND status IN ('activo', 'espera')", [roomId]);
    const client = t.as(await t.login("seba"));
    const activeId = newId();
    const waitingId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
       VALUES ($1, $2, $3, 'Activo ahora', 'human', $4)`,
      [activeId, orgId, roomId, newId()]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status)
       VALUES ($1, $2, $3, 'Tarea del activo', 'tarea del activo', 'listo')`,
      [newId(), activeId, roomId]
    );
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, 'En espera', 'human', $4, 'espera')`,
      [waitingId, orgId, roomId, newId()]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status)
       VALUES ($1, $2, $3, 'Tarea en espera', 'tarea en espera', 'pendiente')`,
      [newId(), waitingId, roomId]
    );
    const res = await client.post(`/rooms/${roomId}/desk/projects/${activeId}/complete`);
    expect(res.statusCode).toBe(200);
    const rows = await t.db.query<{ id: string; status: string }>(
      "SELECT id, status FROM desk_project WHERE id = ANY($1::uuid[])", [[activeId, waitingId]]
    );
    expect(rows.find((row) => row.id === activeId)?.status).toBe("listo");
    expect(rows.find((row) => row.id === waitingId)?.status).toBe("activo");
  });

  it("rechaza cerrar un proyecto con tareas abiertas", async () => {
    const seba = t.actor("seba");
    await t.db.query(
      `INSERT INTO room_membership (room_id, principal_type, principal_id, role)
       VALUES ($1, 'human', $2, 'owner') ON CONFLICT DO NOTHING`,
      [roomId, seba.principal.id]
    );
    const client = t.as(await t.login("seba"));
    const projectId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
       VALUES ($1, $2, $3, 'Proyecto incompleto', 'human', $4)`,
      [projectId, orgId, roomId, newId()]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status)
       VALUES ($1, $2, $3, 'Tarea pendiente', 'tarea pendiente', 'pendiente')`,
      [newId(), projectId, roomId]
    );
    const res = await client.post(`/rooms/${roomId}/desk/projects/${projectId}/complete`);
    expect(res.statusCode).toBe(400);
    const row = await t.db.query<{ status: string }>("SELECT status FROM desk_project WHERE id = $1", [projectId]);
    expect(row[0]!.status).toBe("activo");
  });
});
