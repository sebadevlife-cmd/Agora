import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { delegateMention } from "../src/modules/agents/trigger.ts";
import { postMessage } from "../src/modules/messages/service.ts";
import { resolveStale } from "../src/modules/alerts/service.ts";
import type { MessageDto } from "../src/modules/messages/service.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { newId } from "../src/lib/ids.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let rt: Runtime;
let orgId: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  orgId = t.seed.orgId;
}, 60_000);

afterAll(async () => {
  await t.close();
});

async function makeAgent(roomId: string, name: string): Promise<{ id: string; name: string }> {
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
  return { id, name };
}

const human = () => ({ type: "human" as const, id: t.seed.users.seba! });

async function sayHuman(roomId: string, text: string) {
  return postMessage(t.db, { orgId, principal: human() }, roomId, { text, idempotencyKey: `hh-${++seq}` });
}

async function sayAgent(roomId: string, agentId: string, text: string) {
  return postMessage(t.db, { orgId, principal: { type: "agent", id: agentId } }, roomId, { text, idempotencyKey: `ha-${++seq}` });
}

function mention(roomId: string, authorId: string, text: string, id = `msg-${++seq}`): MessageDto {
  return {
    id, seq: String(seq), roomId, author: { type: "agent", id: authorId }, text,
    replyTo: null, attachments: [], artifactRevisionId: null, createdAt: new Date().toISOString()
  };
}

async function roomMessages(roomId: string) {
  return t.db.query<{ text: string; author_type: string }>(
    "SELECT text, author_type FROM message WHERE room_id = $1 ORDER BY seq",
    [roomId]
  );
}

describe("rastro de un handoff descartado", () => {
  it("ráfaga: deja una sola línea con el motivo y no encola", async () => {
    const roomId = t.seed.rooms.tecnologia!;
    const who = await makeAgent(roomId, "Fede Prueba");
    const other = await makeAgent(roomId, "Tomás Prueba");

    await sayHuman(roomId, "Arranquemos con el relevamiento.");
    await sayAgent(roomId, who.id, "Primera respuesta del agente.");
    await sayAgent(roomId, other.id, "Segunda respuesta del agente.");

    const message = mention(roomId, other.id, "@Fede Prueba, revisá esto");
    expect(await delegateMention(t.db, rt.queue, orgId, roomId, message)).toBe(0);

    const lines = (await roomMessages(roomId)).filter((row) => row.text.includes("No le pasé el pedido"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toContain("No le pasé el pedido a Fede Prueba");
    expect(lines[0]!.text).toContain("mensajes seguidos de agentes");
    expect(lines[0]!.text).toContain("pedíselo a");
    expect(lines[0]!.text).not.toContain("pedíselo a Fede Prueba");

    // Reintentar el mismo pedido no repite la línea.
    expect(await delegateMention(t.db, rt.queue, orgId, roomId, message)).toBe(0);
    expect((await roomMessages(roomId)).filter((row) => row.text.includes("No le pasé el pedido"))).toHaveLength(1);
  });

  it("tope por hora: dice que la sala ya usó los pedidos de la hora", async () => {
    const roomId = t.seed.rooms.marketing!;
    const who = await makeAgent(roomId, "Fede Tope");
    const other = await makeAgent(roomId, "Tomás Tope");

    await sayAgent(roomId, other.id, "Mensaje viejo de agente.");
    await sayHuman(roomId, "¿Cómo viene la campaña?");
    for (let i = 0; i < 6; i += 1) {
      await t.db.query(
        `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, payload)
         VALUES ($1, $2, $3, $4, 'agent.reply', $5, '{}'::jsonb)`,
        [newId(), orgId, roomId, other.id, `mention:seed-${roomId}-${i}:${other.id}`]
      );
    }

    const message = mention(roomId, who.id, "@Tomás Tope, sumate");
    expect(await delegateMention(t.db, rt.queue, orgId, roomId, message)).toBe(0);

    const [line] = (await roomMessages(roomId)).filter((row) => row.text.includes("No le pasé el pedido"));
    expect(line?.text).toContain("No le pasé el pedido a Tomás Tope");
    expect(line?.text).toContain("pedidos entre agentes de esta hora");
  });

  it("ocupado: deja aviso con dueño y motivo, y el barrido lo cierra cuando el agente termina", async () => {
    const roomId = t.seed.rooms.producto!;
    const who = await makeAgent(roomId, "Fede Ocupado");
    const busy = await makeAgent(roomId, "Tomás Ocupado");

    await sayHuman(roomId, "Necesito el resumen del ciclo.");
    const jobId = newId();
    await t.db.query(
      `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, payload, status)
       VALUES ($1, $2, $3, $4, 'agent.reply', $5, '{}'::jsonb, 'running')`,
      [jobId, orgId, roomId, busy.id, `reply:busy-${roomId}`]
    );

    const message = mention(roomId, who.id, "@Tomás Ocupado, necesito una mano");
    expect(await delegateMention(t.db, rt.queue, orgId, roomId, message)).toBe(0);

    const [line] = (await roomMessages(roomId)).filter((row) => row.text.includes("No le pasé el pedido"));
    expect(line?.text).toContain("No le pasé el pedido a Tomás Ocupado");
    expect(line?.text).toContain("está ocupado con otro trabajo");

    const [alert] = await t.db.query<{ id: string; status: string; agent_id: string; reason: string }>(
      "SELECT id, status, agent_id, reason FROM alert WHERE dedupe_key = $1",
      [`handoff_busy:${roomId}:${busy.id}`]
    );
    expect(alert?.status).toBe("open");
    expect(alert?.agent_id).toBe(busy.id);
    expect(alert?.reason).toContain("está ocupado");

    await t.db.query("UPDATE job SET status = 'succeeded', finished_at = now() WHERE id = $1", [jobId]);
    await resolveStale(t.db);

    const [after] = await t.db.query<{ status: string }>("SELECT status FROM alert WHERE id = $1", [alert!.id]);
    expect(after?.status).toBe("resolved");
  });
});
