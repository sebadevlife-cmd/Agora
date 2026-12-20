import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { fallbackReply } from "../src/modules/agents/runtime.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let keySeq = 0;

async function process() {
  await triggerOf(rt).pollOnce();
  await rt.queue.drain();
}

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  await triggerOf(rt).pollOnce();
});
afterAll(() => t.close());

describe("respuesta de respaldo", () => {
  it("un objetivo que cierra sin evidencia pide contexto y no apila frases fijas", async () => {
    const roomId = t.seed.rooms.producto!;
    registerModelProvider({
      id: "done-without-work",
      external: false,
      available: () => true,
      defaultModel: () => "done",
      async generate() {
        return { text: "El plan quedó listo.", toolCalls: [], provider: "done-without-work", model: "done" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "done-without-work" })).statusCode).toBe(200);
    try {
      const posted = (await seba.post(
        `/rooms/${roomId}/messages`,
        { text: "@Teo el objetivo es dejar el plan de GTM listo" },
        { "idempotency-key": `ef-${++keySeq}` }
      )).json().message;
      await process();
      const messages = (await seba.get(`/rooms/${roomId}/messages?limit=100`)).json().messages as Array<{
        id: string; text: string; author: { type: string }; replyTo: string | null;
      }>;
      const reply = messages.findLast((message) => message.replyTo === posted.id && message.author.type === "agent");
      expect(reply).toBeDefined();
      expect(reply!.text).toContain("No tengo evidencia para confirmar que quedó listo");
      expect(reply!.text).toContain("no hubo un avance registrado en la mesa");
      expect(reply!.text).toContain("Queda pendiente: el objetivo es dejar el plan de GTM listo.");
      expect(reply!.text).toContain("Dejé un seguimiento en un minuto para retomar el pedido y hacer el primer avance.");
      expect(reply!.text).not.toContain("Pasame el dato o el archivo");
      expect(reply!.text).not.toContain("Todavía no quedó en la mesa");
      const timers = await t.db.query<{ instruction: string }>(
        "SELECT instruction FROM agent_timer WHERE room_id = $1 AND name = 'Seguir el pedido'",
        [roomId]
      );
      expect(timers.some((row) => row.instruction.startsWith("[seguimiento 1]"))).toBe(true);
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("sin herramientas usa el pedido pendiente y los fallos reales", () => {
    const instruction = "Objetivo abierto en esta sala.\nPedido original: armá el plan de lanzamiento\nLeé memory objetivos/vigente.";
    expect(fallbackReply([], instruction, { askedClose: false, objective: true })).toBe(
      "No llegué a armar una respuesta concreta: en este turno no hubo un avance registrado en la mesa.\nQueda pendiente: armá el plan de lanzamiento."
    );
    const failed = fallbackReply(
      [{ name: "knowledge.search", ok: false, code: "bad_request", detail: "consulta inválida" }],
      instruction,
      { askedClose: true, objective: true }
    );
    expect(failed).toContain("No pude completar knowledge.search");
    expect(failed).toContain("Queda pendiente: armá el plan de lanzamiento.");
    expect(failed).not.toContain("Pasame el dato o el archivo");
  });
});
