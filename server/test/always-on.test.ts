import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool } from "../src/modules/tools/service.ts";
import { drainInbox, inferOutcome, isStall, planNeedsWatch, planUpdates, rescueStalls, splitBuildTasks } from "../src/modules/always-on/service.ts";
import { newId } from "../src/lib/ids.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;

beforeAll(async () => {
  t = await createTestContext();
}, 60_000);
afterAll(async () => {
  await t.close();
});

describe("always-on", () => {
  it("un cierre vacío no entra a la sala", () => {
    expect(inferOutcome("")).toBe("silent");
    expect(inferOutcome("Listo.")).toBe("silent");
    expect(inferOutcome("Hay un PR para revisar.")).toBe("message");
  });

  it("guarda memoria, encola un evento una sola vez y despierta de a una sesión", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.tecnologia!;
    const agentId = t.seed.agents.teo!;
    const seba = t.as(await t.login("seba"));

    const note = await executeTool(runtime, {
      toolId: "memory.write",
      args: { path: "notas/piloto", content: "La API todavía no tiene el corte de meet." },
      actor: t.actor("teo"),
      roomId
    });
    expect(note).toMatchObject({ ok: true });
    const listed = await executeTool(runtime, { toolId: "memory.list", args: {}, actor: t.actor("teo"), roomId });
    expect(listed.ok && listed.data).toMatchObject({ notes: [{ path: "notas/piloto" }] });

    const first = await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Revisar el plan técnico",
      idempotencyKey: "wake-1"
    });
    const again = await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Revisar el plan técnico",
      idempotencyKey: "wake-1"
    });
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json().event.id).toBe(first.json().event.id);

    await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Segundo evento",
      idempotencyKey: "wake-2"
    });

    const firstDrain = await drainInbox(runtime);
    expect(firstDrain.claimed).toBe(1);
    const pending = await t.db.query<{ status: string }>(
      "SELECT status FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 ORDER BY created_at",
      [roomId, agentId]
    );
    expect(pending.map((row) => row.status)).toEqual(["claimed", "pending"]);

    await runtime.queue.drain();
    const after = await t.db.query<{ status: string }>("SELECT status FROM agent_inbox WHERE idempotency_key = 'wake-1'");
    expect(after[0]?.status).toBe("done");
    const messages = await t.db.query<{ text: string }>(
      "SELECT text FROM message WHERE room_id = $1 AND author_id = $2 ORDER BY seq DESC LIMIT 1",
      [roomId, agentId]
    );
    expect(messages[0]?.text.length).toBeGreaterThan(0);

    const timer = await seba.post(`/rooms/${roomId}/agents/${agentId}/timers`, {
      name: "Seguimiento",
      instruction: "Preguntar si el plan técnico quedó cerrado.",
      fireAt: new Date(Date.now() - 1000).toISOString(),
      idempotencyKey: "timer-1"
    });
    expect(timer.statusCode).toBe(201);

    for (let i = 0; i < 4; i += 1) {
      await drainInbox(runtime);
      await runtime.queue.drain();
    }
    const left = await t.db.query<{ status: string }>(
      "SELECT status FROM agent_inbox WHERE room_id = $1 AND status <> 'done'",
      [roomId]
    );
    expect(left).toEqual([]);
    const fired = await t.db.query<{ status: string }>("SELECT status FROM agent_timer WHERE idempotency_key = 'timer-1'");
    expect(fired[0]?.status).toBe("fired");
  });

  it("el centinela retoma un cierre cortado y no lo duplica", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    expect(isStall("Usé 3 herramientas y no dejé una conclusión.")).toBe(true);
    expect(isStall("En un momento te comparto el resultado en la mesa.")).toBe(true);
    expect(isStall("Dejé el plan en la mesa.")).toBe(false);
    const tasks = splitBuildTasks("Tarea: Implementar el opacador en el backend.\nTarea: Armar las tarjetas A2UI de la interfaz.\n1. Auditoría y diseño: dejar la spec.");
    expect(tasks.backend.some((line) => line.includes("opacador"))).toBe(true);
    expect(tasks.frontend.some((line) => line.includes("A2UI"))).toBe(true);
    expect(tasks.backend.some((line) => line.includes("Auditoría"))).toBe(true);
    expect(planNeedsWatch(["Tarea: Implementar el opacador — en curso", "Avance: sigue en el backend"])).toBe(true);
    expect(planNeedsWatch(["Tarea: Implementar el opacador — listo"])).toBe(false);
    const updates = planUpdates(
      ["Tarea: Implementar el opacador y el dispatcher en el servidor."],
      [{ slug: "fullstack", text: "Quedó implementado el opacador y el dispatcher." }]
    );
    expect(updates[0]).toContain("— listo");
    expect(updates[1]).toContain("fullstack");
    const stallId = newId();
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text, created_at)
       VALUES ($1, $2, 'agent', $3, 'Usé 3 herramientas y no dejé una conclusión.', now())`,
      [stallId, roomId, agentId]
    );
    const later = new Date(Date.now() + 60_000);
    expect(await rescueStalls(runtime, later)).toBe(1);
    expect(await rescueStalls(runtime, later)).toBe(0);
    const inbox = await t.db.query<{ summary: string; status: string }>(
      "SELECT summary, status FROM agent_inbox WHERE idempotency_key = $1",
      [`sentinel:${stallId}`]
    );
    expect(inbox[0]).toMatchObject({ summary: "Centinela", status: "pending" });
    await drainInbox(runtime, later);
    const claimed = await t.db.query<{ status: string }>(
      "SELECT status FROM agent_inbox WHERE idempotency_key = $1",
      [`sentinel:${stallId}`]
    );
    expect(claimed[0]?.status).toBe("claimed");
  });
});
