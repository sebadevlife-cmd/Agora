import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readableReply, turnReport } from "../src/modules/agents/runtime.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { trackRoomReader } from "../src/modules/events/presence.ts";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import type { ModelRequest } from "../src/modules/agents/models/types.ts";
import { SimulatedCrash } from "../src/modules/jobs/queue.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let forma: string;
let poster: string;
let keySeq = 0;

const say = (client: ApiClient, roomId: string, text: string) =>
  client.post(`/rooms/${roomId}/messages`, { text }, { "idempotency-key": `ag-${++keySeq}` });

async function messagesOf(roomId: string) {
  return (await seba.get(`/rooms/${roomId}/messages?limit=200`)).json().messages as Array<{
    id: string; text: string; author: { type: string; id: string }; replyTo: string | null; artifactRevisionId: string | null;
  }>;
}

async function revisionsOf(roomId: string, artifactId: string) {
  return (await seba.get(`/rooms/${roomId}/artifacts/${artifactId}/revisions?limit=200`)).json().revisions as Array<{
    id: string; label: string; content: Record<string, unknown>; author: { type: string; id: string };
  }>;
}

/** Lo que haría el worker en producción: disparador + cola hasta vaciar. */
async function process() {
  await triggerOf(rt).pollOnce();
  await rt.queue.drain();
}

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  forma = t.seed.rooms.forma!;
  poster = t.seed.artifacts.forma!;
  await triggerOf(rt).pollOnce(); // fija el piso: lo sembrado no dispara respuestas
});
afterAll(() => t.close());

describe("turnos conversacionales", () => {
  it("no publica la tool de cierre como texto", () => {
    expect(readableReply("session.deliver{confirm:false,message:Las verificaciones siguen pendientes.,silent:false}")).toBe("Las verificaciones siguen pendientes.");
    expect(readableReply("session.deliver: message: Sigo el control. silent: false confirm: false")).toBe("Sigo el control.");
  });

  it("un cierre de tarea empieza con la novedad y sigue con Proyecto, Responsable y Tarea", () => {
    const text = turnReport(
      [{ name: "desk.update_task", ok: true, data: { taskTitle: "Agregar el botón Work", projectTitle: "Botón Work", ownerName: "Tomás", status: "en curso" } }],
      "Agregar el botón Work a cada tarea"
    );
    expect(text.split("\n")[0]).toBe("La tarea «Agregar el botón Work» quedó en curso.");
    expect(text).toContain("Proyecto: Botón Work");
    expect(text).toContain("Responsable: Tomás");
    expect(text).toContain("Tarea: Agregar el botón Work — en curso");
    expect(text).toContain("Queda pendiente: Agregar el botón Work a cada tarea");
    expect(text).not.toContain("Avance:");
    expect(text).not.toContain("(vos)");
  });

  it("el Director responde sin espera, incluso en grupo, y conserva los pedidos posteriores", async () => {
    const stopSeba = trackRoomReader(t.db, forma, t.seed.users.seba!);
    const stopOtherTab = trackRoomReader(t.db, forma, t.seed.users.seba!);
    const planned = async (text: string) => {
      const { message } = (await say(seba, forma, text)).json();
      await triggerOf(rt).pollOnce();
      const [job] = await t.db.query<{ run_at: Date }>("SELECT run_at FROM job WHERE idempotency_key = $1", [`reply:${message.id}`]);
      return { id: message.id, wait: job && new Date(job.run_at).getTime() - new Date(message.createdAt).getTime() };
    };
    try {
      const solo = await planned("¿Cómo va el cartel?");
      expect(solo.wait).toBeLessThan(1_000);
      const stopJulia = trackRoomReader(t.db, forma, t.seed.users.julia!);
      try {
        const group = await planned("¿Revisamos el cartel de nuevo?");
        expect(group.wait).toBeLessThan(1_000);
        expect((await messagesOf(forma)).at(-1)).toMatchObject({
          replyTo: group.id, direction: { role: "director", phase: "running" }
        });
        expect((await planned("@Nico, ¿qué opinás del cartel?")).wait).toBeLessThan(1_000);
        await rt.queue.drain({ ignoreDelay: true });
        const [result] = await t.db.query<{ result: unknown }>("SELECT result FROM job WHERE idempotency_key = $1", [`reply:${group.id}`]);
        expect(result?.result).toHaveProperty("messageId");
      } finally {
        stopJulia();
      }
    } finally {
      stopSeba();
      stopOtherTab();
    }
  });
});

describe("contexto de la mesa", () => {
  // Usamos un agente distinto de los que comprueban las ediciones del runtime.
  it("envía la versión vigente, su diff y el mensaje cuando se activa el agente", async () => {
    const roomId = t.seed.rooms.producto!;
    const artifactId = t.seed.artifacts.producto!;
    const [base] = await revisionsOf(roomId, artifactId);
    const points = base!.content.points as string[];
    const edit = await seba.post(`/rooms/${roomId}/artifacts/${artifactId}/revisions`, {
      baseRevisionId: base!.id,
      content: { ...base!.content, points: ["Definir el CPI de prueba.", ...points] }
    });
    expect(edit.statusCode).toBe(201);
    const { revision } = edit.json();
    const received: ModelRequest[] = [];
    registerModelProvider({
      id: "diff-probe",
      external: false,
      available: () => true,
      defaultModel: () => "diff",
      async generate(request) {
        received.push(request);
        return { text: "Veo el cambio en la mesa.", toolCalls: [], provider: "diff-probe", model: "diff" };
      }
    });
    const config = await seba.put("/model-routing", { defaultModel: "diff-probe" });
    expect(config.statusCode).toBe(200);
    try {
      const message = await say(seba, roomId, "@Teo hice un cambio en la mesa.");
      expect(message.statusCode).toBe(201);
      await process();
      expect(received).toHaveLength(1);
      const prompt = received[0]!.system!;
      expect(prompt).toContain(`Cambios de ${base!.label} a ${revision.label}`);
      expect(prompt).toContain('+ $["points"][0] "Definir el CPI de prueba."');
      expect(prompt).not.toContain('- $["points"]');
      expect(prompt).toContain("Seba: @Teo hice un cambio en la mesa.");
      expect(prompt).toContain(revision.id);
    } finally {
      await seba.put("/model-routing", {});
    }
  });
});

describe("runtime de agentes", () => {
  it("lo sembrado no dispara respuestas", async () => {
    expect(await triggerOf(rt).pollOnce()).toBe(0);
    expect(await rt.queue.drain()).toBe(0);
  });

  it("un pedido de color en Forma: Clara responde con una sola revisión nueva (proveedor rules)", async () => {
    const before = await revisionsOf(forma, poster);
    const posted = (await say(seba, forma, "Probemos el cartel en verde")).json().message;
    expect(await triggerOf(rt).pollOnce()).toBe(1);
    expect(await triggerOf(rt).pollOnce()).toBe(0);
    expect(await rt.queue.drain()).toBe(1);

    const after = await revisionsOf(forma, poster);
    expect(after).toHaveLength(before.length + 1);
    expect(after[0]).toMatchObject({
      label: "v1.3", author: { type: "agent", id: t.seed.agents.clara }, content: { color: "#166753", headline: "forma." }
    });
    const turn = (await messagesOf(forma)).filter(m => m.replyTo === posted.id);
    expect(turn).toHaveLength(3);
    expect(turn[2]).toMatchObject({ author: { id: t.seed.agents.nico }, direction: { role: "director", phase: "done" } });
    expect(turn[2]?.text).toContain("Siguiente paso");
    expect(turn[1]).toMatchObject({
      direction: { role: "specialist", phase: "done" },
      author: { type: "agent", id: t.seed.agents.clara },
      replyTo: posted.id,
      artifactRevisionId: after[0]!.id,
      text: "Actualicé el color. Ya podés ver la versión v1.3 en la mesa de trabajo."
    });
    const types = (await t.db.query<{ type: string }>(
      "SELECT type FROM event_outbox WHERE room_id = $1 AND type LIKE 'agent.job_%' ORDER BY id", [forma]
    )).map((row) => row.type);
    expect(types).toEqual(expect.arrayContaining(["agent.job_queued", "agent.job_started", "agent.job_progress", "agent.job_finished"]));
    const progress = await t.db.query<{ activity: string | null }>(
      `SELECT payload -> 'job' -> 'progress' ->> 'activity' AS activity FROM event_outbox
        WHERE room_id = $1 AND type = 'agent.job_progress'`, [forma]
    );
    expect(progress.some((row) => typeof row.activity === "string" && row.activity.length > 0)).toBe(true);
  });

  it("no reemplaza una respuesta escrita por Listo cuando el último paso no habla", async () => {
    const roomId = t.seed.rooms.producto!;
    registerModelProvider({
      id: "silent-tail",
      external: false,
      available: () => true,
      defaultModel: () => "silent",
      async generate(request) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") return { text: "", toolCalls: [], provider: "silent-tail", model: "silent" };
        return {
          text: "El estado está en el Soul de la empresa, no en un archivo suelto.",
          toolCalls: [{ id: "call-search", name: "knowledge.search", args: { query: "continuar" } }],
          provider: "silent-tail",
          model: "silent"
        };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "silent-tail" })).statusCode).toBe(200);
    try {
      const posted = (await say(seba, roomId, "@Teo qué dice el archivo de continuidad?")).json().message;
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.replyTo).toBe(posted.id);
      expect(reply.text).toContain("El estado está en el Soul de la empresa");
      expect(reply.text).not.toContain("resultado");
      expect(reply.text).not.toBe("Listo.");
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("la última vuelta no tiene herramientas y es la que se publica", async () => {
    const roomId = t.seed.rooms.producto!;
    const seen: number[] = [];
    registerModelProvider({
      id: "close-last",
      external: false,
      available: () => true,
      defaultModel: () => "close",
      async generate(request) {
        seen.push(request.tools?.length ?? 0);
        if (request.tools?.length) {
          return {
            text: "",
            toolCalls: [{ id: `call-${seen.length}`, name: "knowledge.search", args: { query: "continuar" } }],
            provider: "close-last",
            model: "close"
          };
        }
        return { text: "Leí el conocimiento y no hay un archivo de continuidad en la sala.", toolCalls: [], provider: "close-last", model: "close" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "close-last" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo seguí con el archivo de continuidad");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.at(-1)).toBe(0);
      expect(seen.slice(0, -1).every((count) => count > 0)).toBe(true);
      expect(reply.text).toBe("Leí el conocimiento y no hay un archivo de continuidad en la sala.");
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("un enseguida sin trabajo deja un despertar", async () => {
    const roomId = t.seed.rooms.producto!;
    registerModelProvider({
      id: "promise-later",
      external: false,
      available: () => true,
      defaultModel: () => "later",
      async generate() {
        return { text: "Enseguida te comparto el diagnóstico.", toolCalls: [], provider: "promise-later", model: "later" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "promise-later" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo auditá el repositorio y dejá el plan");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.text).toContain("Enseguida te comparto el diagnóstico.");
      expect(reply.text).toContain("despertar en un minuto");
      const timers = await t.db.query("SELECT name FROM agent_timer WHERE room_id = $1 AND name = 'Seguir el pedido'", [roomId]);
      expect(timers.length).toBeGreaterThan(0);
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("una vuelta con herramientas y sin texto informa qué revisó y deja un seguimiento", async () => {
    const roomId = t.seed.rooms.producto!;
    let turn = 0;
    registerModelProvider({
      id: "empty-tools",
      external: false,
      available: () => true,
      defaultModel: () => "empty",
      async generate() {
        turn += 1;
        if (turn === 1) {
          return {
            text: "",
            toolCalls: [{ id: "call-mem", name: "memory.list", args: {} }],
            provider: "empty-tools",
            model: "empty"
          };
        }
        return { text: "", toolCalls: [], provider: "empty-tools", model: "empty" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "empty-tools" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo dejá el diagnóstico del repositorio");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.text).toContain("Revisé la memoria de la sesión");
      expect(reply.text).toContain("No hice ningún cambio");
      expect(reply.text).toContain("Queda pendiente: dejá el diagnóstico del repositorio");
      expect(reply.text).toContain("Dejé un seguimiento en un minuto");
      expect(reply.text).not.toContain("Dame un momento");
      const timers = await t.db.query("SELECT instruction FROM agent_timer WHERE room_id = $1 AND name = 'Seguir el pedido'", [roomId]);
      expect(timers.some((row) => String(row.instruction).startsWith("[seguimiento 1]"))).toBe(true);
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("seis lecturas sin texto dicen qué revisó y qué queda pendiente", async () => {
    const roomId = t.seed.rooms.producto!;
    const queue: Array<[string, Record<string, unknown>]> = [
      ["knowledge.search", { query: "botón Work" }],
      ["memory.list", {}],
      ["knowledge.search", { query: "tareas Work" }],
      ["memory.list", {}],
      ["knowledge.search", { query: "prioridad" }],
      ["memory.list", {}]
    ];
    let seq = 0;
    registerModelProvider({
      id: "reads-only",
      external: false,
      available: () => true,
      defaultModel: () => "reads",
      async generate(request) {
        if (request.tools?.length && queue.length) {
          const batch = queue.splice(0, 2);
          return {
            text: "",
            toolCalls: batch.map(([name, args]) => ({ id: `reads-${++seq}`, name, args })),
            provider: "reads-only", model: "reads"
          };
        }
        return { text: "", toolCalls: [], provider: "reads-only", model: "reads" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "reads-only" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo agregá un botón Work con prioridad a cada tarea");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.text).toContain("Revisé el conocimiento de la sala y la memoria de la sesión");
      expect(reply.text).toContain("No hice ningún cambio en el código ni en la pieza");
      expect(reply.text).toContain("Queda pendiente: agregá un botón Work con prioridad a cada tarea");
      expect(reply.text).not.toContain("Dame un momento");
      expect(reply.text).not.toMatch(/implement[ée]|implementado/i);
      expect(reply.text).toContain("Dejé un seguimiento en un minuto");
      const timers = await t.db.query<{ instruction: string }>("SELECT instruction FROM agent_timer WHERE room_id = $1 AND name = 'Seguir el pedido'", [roomId]);
      expect(timers.some((row) => row.instruction.includes("botón Work"))).toBe(true);
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("lecturas con errores parciales explican el fallo y dejan la continuación encolada", async () => {
    const roomId = t.seed.rooms.producto!;
    const queue: Array<[string, Record<string, unknown>]> = [
      ["knowledge.search", {}],
      ["memory.list", {}],
      ["knowledge.search", { query: "botón Work" }]
    ];
    let seq = 0;
    registerModelProvider({
      id: "reads-partial",
      external: false,
      available: () => true,
      defaultModel: () => "partial",
      async generate(request) {
        if (request.tools?.length && queue.length) {
          const batch = queue.splice(0, 2);
          return {
            text: "",
            toolCalls: batch.map(([name, args]) => ({ id: `partial-${++seq}`, name, args })),
            provider: "reads-partial", model: "partial"
          };
        }
        return { text: "", toolCalls: [], provider: "reads-partial", model: "partial" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "reads-partial" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo revisá las tareas y agregá el botón Work");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.text).toContain("No pude completar knowledge.search");
      expect(reply.text).toContain("argumentos de la herramienta no son válidos");
      expect(reply.text).toContain("Revisé");
      expect(reply.text).toContain("el conocimiento de la sala");
      expect(reply.text).toContain("la memoria de la sesión");
      expect(reply.text).toContain("Dejé un seguimiento en un minuto");
      const timers = await t.db.query<{ instruction: string }>("SELECT instruction FROM agent_timer WHERE room_id = $1 AND name = 'Seguir el pedido'", [roomId]);
      expect(timers.some((row) => row.instruction.includes("botón Work"))).toBe(true);
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("un cierre del modelo se publica tal cual después de leer", async () => {
    const roomId = t.seed.rooms.producto!;
    let turn = 0;
    registerModelProvider({
      id: "valid-close",
      external: false,
      available: () => true,
      defaultModel: () => "valid",
      async generate() {
        turn += 1;
        if (turn === 1) {
          return { text: "", toolCalls: [{ id: "valid-1", name: "memory.list", args: {} }], provider: "valid-close", model: "valid" };
        }
        return { text: "La memoria no tiene tareas del botón Work. Queda pendiente implementarlo.", toolCalls: [], provider: "valid-close", model: "valid" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "valid-close" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo ¿hay algo del botón Work en la memoria?");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.text).toBe("La memoria no tiene tareas del botón Work. Queda pendiente implementarlo.");
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("una tarea pendiente no se publica como implementada", async () => {
    const roomId = t.seed.rooms.producto!;
    let turn = 0;
    registerModelProvider({
      id: "unverified-done",
      external: false,
      available: () => true,
      defaultModel: () => "unverified",
      async generate() {
        turn += 1;
        if (turn === 1) {
          return { text: "", toolCalls: [{ id: "unverified-1", name: "memory.list", args: {} }], provider: "unverified-done", model: "unverified" };
        }
        return { text: "Tarea: Agregar el botón Work a cada tarea — listo", toolCalls: [], provider: "unverified-done", model: "unverified" };
      }
    });
    expect((await seba.put("/model-routing", { defaultModel: "unverified-done" })).statusCode).toBe(200);
    try {
      await say(seba, roomId, "@Teo agregá el botón Work a cada tarea");
      await process();
      const reply = (await messagesOf(roomId)).at(-1)!;
      expect(reply.text).not.toContain("listo");
      expect(reply.text).toContain("en revision");
      expect(reply.text).toContain("La dejé en revisión");
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("respeta la mención y responde sin editar cuando no hay cambio pedido", async () => {
    await say(seba, forma, "@Nico, ¿cuál es la idea central de la campaña?");
    await process();
    const reply = (await messagesOf(forma)).at(-1)!;
    expect(reply.author).toEqual({ type: "agent", id: t.seed.agents.nico });
    expect(reply.artifactRevisionId).toBeNull();
    expect(reply.text).toContain("Podemos probar un color");
  });

  it("en un documento suma un punto y rutea por afinidad con el tipo de pieza", async () => {
    const marketing = t.seed.rooms.marketing!;
    await say(seba, marketing, "Agregá un punto: medir el alcance orgánico");
    await process();
    const replies = await messagesOf(marketing);
    expect(replies.at(-1)).toMatchObject({ direction: { role: "director" } });
    const reply = replies.at(-2)!;
    expect(reply.author).toEqual({ type: "agent", id: t.seed.agents.ines });
    const [head] = await revisionsOf(marketing, t.seed.artifacts.marketing!);
    expect((head!.content.points as string[]).at(-1)).toBe("medir el alcance orgánico");
  });

  it("ante un 409 relee la versión vigente y reaplica el parche una sola vez", async () => {
    const [stale] = (await revisionsOf(forma, poster)).slice(1);
    const result = await executeTool(rt, {
      toolId: "artifact.propose_revision",
      args: { artifactId: poster, baseRevisionId: stale!.id, patch: { headline: "Forma, en casa" }, note: "Titular" },
      actor: t.actor("clara"),
      roomId: forma
    });
    expect(result).toMatchObject({ ok: true, data: { changed: true, retriedAfterConflict: true } });
    const [head] = await revisionsOf(forma, poster);
    expect(head!.content).toMatchObject({ headline: "Forma, en casa", color: "#166753" });
  });

  it("caída antes del COMMIT: el reintento deja exactamente una revisión y un mensaje", async () => {
    const before = { revisions: (await revisionsOf(forma, poster)).length, messages: (await messagesOf(forma)).length };
    let crashed = false;
    rt.queue.faults.beforeStepCommit = (_job, key) => {
      if (key.startsWith("tool:") && !crashed) {
        crashed = true;
        throw new SimulatedCrash();
      }
    };
    try {
      await say(seba, forma, "Clara, pasalo a violeta");
      await process();
      expect(crashed).toBe(true);
      const [stuck] = await t.db.query<{ id: string; status: string }>("SELECT id, status FROM job WHERE kind = 'agent.reply' ORDER BY created_at DESC LIMIT 1");
      expect(stuck!.status).toBe("running");
      expect(await rt.queue.drain()).toBe(0); // el lease todavía vale
      await t.db.query("UPDATE job SET locked_until = now() - interval '1 second' WHERE id = $1", [stuck!.id]);
      expect(await rt.queue.drain()).toBe(1);
      expect((await rt.queue.get(stuck!.id))!.status).toBe("succeeded");
    } finally {
      rt.queue.faults = {};
    }
    expect(await revisionsOf(forma, poster)).toHaveLength(before.revisions + 1);
    // Pedido, acuse inmediato, único informe y cierre, incluso tras el reintento.
    expect((await messagesOf(forma)).slice(before.messages)).toMatchObject([
      {author:{type:"human"}}, {direction:{phase:"running"}}, {direction:{role:"specialist"}}, {direction:{role:"director",phase:"done"}}
    ]);
  });

  it("caída después del COMMIT: el reintento reutiliza lo confirmado y no duplica", async () => {
    const before = { revisions: (await revisionsOf(forma, poster)).length, messages: (await messagesOf(forma)).length };
    let crashes = 0;
    rt.queue.faults.afterStepCommit = (_job, key) => {
      if ((key === "reply" || key.startsWith("tool:")) && crashes < 2) {
        crashes += 1;
        throw new SimulatedCrash();
      }
    };
    try {
      await say(seba, forma, "Clara, probá con terracota");
      await process();
      for (let i = 0; i < 3; i += 1) {
        await t.db.query("UPDATE job SET locked_until = now() - interval '1 second' WHERE status = 'running'");
        await rt.queue.drain();
      }
      expect(crashes).toBe(2);
    } finally {
      rt.queue.faults = {};
    }
    const revisions = await revisionsOf(forma, poster);
    expect(revisions).toHaveLength(before.revisions + 1);
    expect(revisions[0]!.content.color).toBe("#A64732");
    const messages = await messagesOf(forma);
    expect(messages).toHaveLength(before.messages + 4);
    expect(messages.at(-2)!.artifactRevisionId).toBe(revisions[0]!.id);
    const [job] = await t.db.query<{ status: string; attempts: number }>("SELECT status, attempts FROM job WHERE kind = 'agent.reply' ORDER BY created_at DESC LIMIT 1");
    expect(job).toMatchObject({ status: "succeeded", attempts: 3 });
  });

  it("con un proveedor externo la PII sale seudonimizada y vuelve restaurada (texto y argumentos de tools)", async () => {
    const requests: string[] = [];
    registerModelProvider({
      id: "fake",
      external: true,
      available: () => true,
      defaultModel: () => "eco",
      async generate(request: ModelRequest) {
        requests.push(JSON.stringify(request));
        const last = request.messages.at(-1)!;
        if (last.role === "tool") return { text: "Listo, avisé en la sala.", toolCalls: [], provider: "fake", model: request.model };
        const tokens = (last.content.match(/⟦[A-Z]+_\d+⟧/g) ?? []).join(" ");
        return {
          text: "",
          toolCalls: [{ id: "c1", name: "room.post_message", args: { text: `Datos registrados: ${tokens}` } }],
          provider: "fake",
          model: request.model
        };
      }
    });
    const web = t.seed.rooms.web!;
    const put = await seba.put(`/rooms/${web}/agents/${t.seed.agents.teo}/config`, { model: "fake:eco" });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ model: "fake:eco", sources: { model: "room" } });

    await say(seba, web, "Contacto del proveedor: lucia.perez@proveedor.es, tel +34 699 112 233, IBAN ES91 2100 0418 4502 0005 1332");
    await process();

    expect(requests).toHaveLength(2);
    for (const raw of requests) {
      expect(raw).not.toContain("lucia.perez@proveedor.es");
      expect(raw).not.toContain("699 112 233");
      expect(raw).not.toContain("ES91 2100");
    }
    expect(requests[0]).toContain("⟦EMAIL_1⟧");
    const texts = (await messagesOf(web)).slice(-2).map((m) => m.text);
    expect(texts[0]).toBe("Datos registrados: lucia.perez@proveedor.es +34 699 112 233 ES91 2100 0418 4502 0005 1332");
    expect(texts[1]).toBe("Listo, avisé en la sala.");
    const [job] = await t.db.query<{ result: { provider: string; pseudonymized: number } }>(
      "SELECT result FROM job WHERE kind = 'agent.reply' ORDER BY created_at DESC LIMIT 1"
    );
    expect(job!.result).toMatchObject({ provider: "fake", pseudonymized: 3 });
  });
});

describe("configuración de agentes por sala", () => {
  it("lista los agentes de la sala con su configuración efectiva y la plantilla asociada", async () => {
    const res = await seba.get(`/rooms/${forma}/agents`);
    expect(res.statusCode).toBe(200);
    const clara = res.json().agents.find((a: { id: string }) => a.id === t.seed.agents.clara);
    expect(clara).toMatchObject({
      name: "Clara", membershipRole: "agent", hasOverrides: false,
      config: { templateKey: "direccion-de-arte", model: "rules", sources: { systemPrompt: "template", temperature: "default" } }
    });
    expect(clara.config.toolIds).toContain("artifact.propose_revision");
    expect(clara.config.methodology.steps.length).toBeGreaterThan(0);
  });

  it("los ajustes de sala se superponen al perfil sin tocarlo y null vuelve a heredar", async () => {
    const url = `/rooms/${forma}/agents/${t.seed.agents.clara}/config`;
    const julia = client(t.app, await t.login("julia"));
    const put = await julia.put(url, {
      temperature: 0.8,
      knowledge: [{ title: "Paleta de Forma", kind: "text", content: "El verde de marca es #166753 y el fondo es crema." }],
      memory: { preferences: ["Mostrar siempre el objeto en primer plano"] }
    });
    expect(put.statusCode).toBe(200);
    const body = put.json();
    expect(body).toMatchObject({ temperature: 0.8, sources: { temperature: "room", knowledge: "room" }, overrides: { temperature: 0.8 } });
    expect(body.knowledge[0].id).toBeTruthy();

    const search = await executeTool(rt, {
      toolId: "knowledge.search", args: { query: "verde de marca" }, actor: t.actor("clara"), roomId: forma, agentConfig: body
    });
    expect(search).toMatchObject({ ok: true, data: { results: [{ title: "Paleta de Forma" }] } });

    const otherRoom = (await seba.get(`/rooms/${t.seed.rooms.marca}/agents/${t.seed.agents.clara}/config`)).json();
    expect(otherRoom).toMatchObject({ temperature: 0.3, knowledge: [] });

    const cleared = (await julia.put(url, { temperature: null })).json();
    expect(cleared).toMatchObject({ temperature: 0.3, sources: { temperature: "default", knowledge: "room" } });

    const vale = t.as(await t.login("vale"));
    expect((await vale.get(url)).statusCode).toBe(404);
    const invalid = await julia.put(url, { temperature: 7 });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("Director por sala", () => {
  it("no interviene en menciones ni respuestas humanas", async () => {
    const source = (await say(seba, forma, "@Julia, revisá el cartel")).json().message;
    await seba.post(`/rooms/${forma}/messages`, { text: "Gracias, Julia", replyTo: source.id }, { "idempotency-key": "director-human" });
    expect(await triggerOf(rt).pollOnce()).toBe(0);
    expect((await messagesOf(forma)).at(-1)?.author.type).toBe("human");
  });
  it("frena antes de delegar y avisa una sola vez cuando el tope es cero", async () => {
    await t.db.query("UPDATE room SET max_cost=0 WHERE id=$1",[forma]);
    try {
      const m = (await say(seba, forma, "Clara, prepará un cartel")).json().message;
      expect(await triggerOf(rt).pollOnce()).toBe(0);
      expect(await triggerOf(rt).pollOnce()).toBe(0);
      expect((await messagesOf(forma)).filter(x=>x.replyTo===m.id)).toMatchObject([{direction:{role:"director",phase:"budget"}}]);
    } finally { await t.db.query("UPDATE room SET max_cost=NULL WHERE id=$1",[forma]); }
  });
});

it("dos especialistas y un aporte humano producen un único cierre correlacionado", async () => {
  await t.db.query("INSERT INTO room_membership(room_id, principal_type, principal_id, role) VALUES ($1,'agent',$2,'agent') ON CONFLICT DO NOTHING",[forma,t.seed.agents.ines]);
  const m = (await say(seba, forma, "@Clara @Ines, analizá el diseño y el contenido")).json().message;
  expect(await triggerOf(rt).pollOnce()).toBe(2);
  expect((await messagesOf(forma)).at(-1)).toMatchObject({replyTo:m.id,direction:{role:"director",phase:"running"}});
  await seba.post(`/rooms/${forma}/messages`, { text: "Prioridad: estudiantes", replyTo:m.id }, { "idempotency-key":"director-context" });
  expect(await triggerOf(rt).pollOnce()).toBe(0);
  await rt.queue.drain({ignoreDelay:true});
  const replies = (await messagesOf(forma)).filter(x=>x.replyTo===m.id && x.author.type==="agent");
  expect(replies).toMatchObject([
    {direction:{role:"director",phase:"running"}}, {direction:{role:"specialist"}},
    {direction:{role:"specialist"}}, {direction:{role:"director",phase:"done"}}
  ]);
  expect(replies.at(-1)?.text).toContain("Prioridad: estudiantes");
  expect(replies.at(-1)?.text).toContain("Siguiente paso");
});

it("distingue asignar a una persona de hablarle directamente", async () => {
  const request = (await say(seba, forma, "Director, asignale a @Julia revisar el calendario de lanzamiento")).json().message;
  expect(await triggerOf(rt).pollOnce()).toBe(0);
  const [task] = await t.db.query("SELECT owner_type,owner_id,status FROM desk_task WHERE room_id=$1 AND title=$2",[forma,"revisar el calendario de lanzamiento"]);
  expect(task).toMatchObject({owner_type:"human", owner_id:t.seed.users.julia, status:"pendiente"});
  expect((await messagesOf(forma)).at(-1)).toMatchObject({replyTo:request.id,direction:{role:"director",phase:"done"}});
});
