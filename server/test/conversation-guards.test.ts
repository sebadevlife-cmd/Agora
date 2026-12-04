import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import { hasWorkEvidence, holdUnverifiedDone, isDuplicateDraft, outcomeReply, readableReply, repeatsRecentMessages, stripToolEcho } from "../src/modules/agents/runtime.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { AGENT_REPLY_JOB } from "../src/modules/agents/trigger.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { updateRoomTool } from "../src/modules/tools/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let keySeq = 0;

const say = (client: RuntimeClient, roomId: string, text: string, attachments?: unknown[]) =>
  client.post(`/rooms/${roomId}/messages`, { text, attachments }, { "idempotency-key": `cg-${++keySeq}` });

async function messagesOf(roomId: string) {
  return (await seba.get(`/rooms/${roomId}/messages?limit=200`)).json().messages as Array<{
    id: string; text: string; author: { type: string; id: string }; replyTo: string | null;
  }>;
}

async function jobsForRoom(roomId: string) {
  return await t.db.query<{ id: string; kind: string; agent_id: string; idempotency_key: string; status: string }>(
    "SELECT id, kind, agent_id, idempotency_key, status FROM job WHERE room_id = $1 AND kind = $2 ORDER BY created_at",
    [roomId, AGENT_REPLY_JOB]
  );
}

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

describe("desenvuelve outcome JSON", () => {
  it("readableReply sigue funcionando", () => {
    expect(readableReply("session.deliver{confirm:false,message:Hola,silent:false}")).toBe("Hola");
  });

  it("outcomeReply extrae solo el texto del JSON de outcome", () => {
    expect(outcomeReply('{ "outcome": "message", "text": "Listo, quedó cargado." }')).toBe("Listo, quedó cargado.");
    expect(outcomeReply('  { "outcome": "message", "text": "Solo esto." }  ')).toBe("Solo esto.");
    expect(outcomeReply('{"outcome": "error"}')).toBeNull();
    expect(outcomeReply("Hola, todo bien.")).toBeNull();
  });
});

describe("guardas de menciones y ráfagas", () => {
  it("entrega a Savant el pedido, la captura y la conversación de la sala", async () => {
    const room = t.seed.rooms.forma!;
    // Esta prueba cubre la ruta multimodal de Savant. Las herramientas de la sala enrutan a Gemini.
    await updateRoomTool(t.db, t.actor("seba"), room, "web.read_docs", { enabled: false });
    await updateRoomTool(t.db, t.actor("seba"), room, "code.graph_query", { enabled: false });
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r1sAAAAASUVORK5CYII=";
    const upload = await t.app.inject({
      method: "POST", url: `/api/v1/rooms/${room}/drive/files`,
      headers: { cookie: await t.login("seba"), "content-type": "multipart/form-data; boundary=snap-test" },
      payload: Buffer.concat([
        Buffer.from("--snap-test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"captura.png\"\r\nContent-Type: image/png\r\n\r\n"),
        Buffer.from(image, "base64"), Buffer.from("\r\n--snap-test--\r\n")
      ])
    });
    expect(upload.statusCode, upload.body).toBe(201);
    const previousEnv = rt.env.providerEnv;
    rt.env.providerEnv = { ...previousEnv, SUBQ_ENABLED: "true", SUBQ_API_KEY: "synthetic-test" };
    const seen: unknown[] = [];
    const answer = "Podés mencionar al otro agente y pedirle que retome desde el último acuerdo.";
    const remote = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.subq.ai/v1/chat/completions");
      seen.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }] });
    });
    try {
      const question = "@Clara, ¿cómo puedo copiar esta conversación y continuarla en otro agente?";
      const posted = await say(seba, room, question, [{ fileId: upload.json().file.id, name: "captura.png" }]);
      expect(posted.statusCode, posted.body).toBe(201);
      await process();
      expect(seen).toContainEqual(expect.objectContaining({ model: "subq-savant-1.4", messages: [
        expect.objectContaining({ role: "system", content: expect.stringContaining("1 imagen(es) adjuntas como entrada visual") }),
        { role: "user", content: [
          { type: "text", text: question },
          { type: "image_url", image_url: { url: `data:image/png;base64,${image}` } }
        ] }
      ] }));
      expect(JSON.stringify(seen)).toContain("Conversación reciente");
      expect(await messagesOf(room)).toContainEqual(expect.objectContaining({ text: answer, replyTo: posted.json().message.id }));
    } finally {
      remote.mockRestore();
      rt.env.providerEnv = previousEnv;
    }
  });

  it("una mención a sí mismo no encola un trabajo", async () => {
    const marketing = t.seed.rooms.marketing!;
    const jobsBefore = await jobsForRoom(marketing);
    // Forzamos a Nico a responder con una auto-mención.
    registerModelProvider({
      id: "self-mention",
      external: false,
      available: () => true,
      defaultModel: () => "self",
      async generate() {
        return { text: "@Nico, ¿me das una mano con esto?", toolCalls: [], provider: "self-mention", model: "self" };
      }
    });
    const put = await seba.put("/model-routing", { defaultModel: "self-mention" });
    expect(put.statusCode).toBe(200);
    try {
      await say(seba, marketing, "@Nico, revisá el brief");
      await process();
      const agentMsgs = (await messagesOf(marketing)).filter((m) => m.author.type === "agent");
      const selfMsg = agentMsgs.at(-1);
      expect(selfMsg).toBeDefined();
      expect(selfMsg!.text).toContain("@Nico");
      // El disparador procesa el mensaje de agente: no debe crear ningún trabajo para Nico.
      await triggerOf(rt).pollOnce();
      const jobs = await jobsForRoom(marketing);
      const newMentionJobs = jobs.filter((j) =>
        !jobsBefore.some((b) => b.id === j.id) &&
        j.idempotency_key.startsWith("mention:") &&
        j.agent_id === t.seed.agents.nico
      );
      expect(newMentionJobs).toHaveLength(0);
      // Tampoco debe haber un segundo reply:<mensaje> para el mismo mensaje.
      expect(jobs.filter((j) => j.idempotency_key === `reply:${selfMsg!.id}`)).toHaveLength(0);
    } finally {
      await seba.put("/model-routing", {});
    }
  });

  it("se frena después de una sola vuelta agente-a-agente", async () => {
    const marketing = t.seed.rooms.marketing!;
    const agentMsgsBefore = (await messagesOf(marketing)).filter((m) => m.author.type === "agent").length;
    let turn = 0;
    registerModelProvider({
      id: "ping-pong",
      external: false,
      available: () => true,
      defaultModel: () => "ping",
      async generate() {
        turn += 1;
        // El primer agente menciona a otro; el segundo agente también menciona para forzar la ráfaga.
        const text = turn === 1 ? "@Inés, ¿qué te parece?" : "@Nico, acá estoy.";
        return { text, toolCalls: [], provider: "ping-pong", model: "ping" };
      }
    });
    const put = await seba.put("/model-routing", { defaultModel: "ping-pong" });
    expect(put.statusCode).toBe(200);
    try {
      await say(seba, marketing, "@Nico, ¿cómo va la campaña?");
      await process();
      // Procesamos varias veces; después de la primera vuelta agente-a-agente no debe encolar más.
      for (let i = 0; i < 4; i += 1) {
        await triggerOf(rt).pollOnce();
        await rt.queue.drain({ ignoreDelay: true });
      }
      const agentMsgs = (await messagesOf(marketing)).filter((m) => m.author.type === "agent");
      // humano + agente1 + agente2 (la segunda vuelta no se permite).
      expect(agentMsgs.length - agentMsgsBefore).toBeLessThanOrEqual(2);
    } finally {
      await seba.put("/model-routing", {});
    }
  });
});

describe("guarda de borrador duplicado", () => {
  it("detecta borradores iguales normalizando acentos, puntuación y mayúsculas", () => {
    expect(isDuplicateDraft("Confirmo el plan y sigo con el próximo paso.", "confirmo el plan y sigo con el proximo paso")).toBe(true);
    expect(isDuplicateDraft("¡Listo, quedó cargado!", "listo quedo cargado")).toBe(true);
    expect(isDuplicateDraft("Avance: ya leí el archivo.", "avance ya lei el archivo")).toBe(true);
    expect(isDuplicateDraft("Seguimos con el próximo paso.", "confirmo el plan y sigo con el proximo paso")).toBe(false);
  });
});

describe("guarda de ronda repetida entre agentes", () => {
  const fede = [
    "El servicio de Ágora en el servidor de Hetzner está activo y respondiendo sin inconvenientes (`active`, código 0). El bloqueo reportado sobre la salida del servidor estaba resuelto por el chequeo previo, pero faltaba dejarlo asentado formalmente en la mesa.",
    "",
    "Proyecto: Automatización y conector de GHL",
    "Tarea: Verificar el estado del servicio en el servidor de Hetzner y asegurar la conectividad — listo",
    "Avance: comprobado por SSH con `ops.server_read` que el servicio de Ágora en el servidor está activo y funcionando."
  ].join("\n");
  const plan = [
    "Proyecto: Automatización y conector de GHL",
    "Responsable: Fede",
    "Tarea: Verificar el estado de las automatizaciones y las capacidades permitidas de la subcuenta GHL vinculada — listo",
    "Avance: confirmada la subcuenta activa con gestión de contactos y tareas, sin funciones masivas ni WhatsApp de GHL.",
    "",
    "Proyecto: Crear spec para el sistema de cola de preguntas con GitHub Issues y Claude Code",
    "Responsable: Dani",
    "Tarea: Configurar el secreto del repositorio de GitHub con la clave de API de Anthropic y restringir los permisos del token — en curso",
    "Avance: evaluando la configuración de los secretos y credenciales para conectar los issues del repositorio."
  ].join("\n");

  it("calla a un agente que reescribe lo que otro acaba de publicar", () => {
    const dani = [
      "El servicio de Ágora en el servidor de Hetzner está activo y respondiendo sin inconvenientes (`active`, código de salida 0).",
      "",
      "Proyecto: Automatización y conector de GHL y GitHub",
      "Tarea: Verificar el estado del servicio en el servidor de Hetzner y asegurar la conectividad — listo",
      "Avance: comprobado por SSH que el servicio de Ágora en el servidor está activo y funcionando con código 0."
    ].join("\n");
    expect(repeatsRecentMessages(dani, [fede])).toBe(true);
  });

  it("calla el mismo bloque de estado aunque agregue un «Próximo paso»", () => {
    const again = plan.replace(
      "WhatsApp de GHL.",
      "WhatsApp de GHL.\nPróximo paso: Mantener monitoreada la integración con GHL y atender nuevas solicitudes de automatización si surgen."
    ).replace(
      "issues del repositorio.",
      "issues del repositorio.\nPróximo paso: Verificar la disponibilidad de la clave de API de Anthropic en las credenciales de la sala."
    );
    expect(repeatsRecentMessages(again, [plan])).toBe(true);
  });

  it("deja pasar un cambio de estado de la tarea", () => {
    const done = [
      "Tarea: Configurar el secreto del repositorio de GitHub con la clave de API de Anthropic y restringir los permisos del token — listo",
      "Avance: el secreto ANTHROPIC_API_KEY quedó cargado y el token sólo puede leer issues y abrir pull requests."
    ].join("\n");
    expect(repeatsRecentMessages(done, [plan])).toBe(false);
  });

  it("deja pasar un avance nuevo sobre la misma tarea", () => {
    const progress = "Avance: configuré los secretos y las credenciales; falta probar la conexión de los issues con un caso real.";
    expect(repeatsRecentMessages(progress, [plan])).toBe(false);
  });

  it("no toca respuestas cortas ni salas sin mensajes de agentes", () => {
    expect(repeatsRecentMessages("Listo, quedó.", [plan])).toBe(false);
    expect(repeatsRecentMessages(fede, [])).toBe(false);
  });
});

describe("eco de herramientas y listo sin evidencia", () => {
  it("saca de la sala el «session.deliver silent» escrito como texto", () => {
    expect(stripToolEcho("session.deliver silent")).toBe("");
    expect(stripToolEcho("Revisé la mesa.\n\n`session.deliver` message")).toBe("Revisé la mesa.");
    expect(stripToolEcho("Revisé github.com y quedó así.")).toBe("Revisé github.com y quedó así.");
  });

  it("deja en revisión una tarea que el agente da por lista sin trabajo verificable", () => {
    const claim = "Tarea: Revisar la maquetación de las tarjetas — listo\nAvance: aplicada la solución.";
    const held = holdUnverifiedDone(claim, [{ name: "local.read_file", ok: true }], false);
    expect(held).toContain("Tarea: Revisar la maquetación de las tarjetas — en revision");
    expect(held).toContain("no hubo un cambio verificable");
    expect(holdUnverifiedDone(claim, [{ name: "ops.server_read", ok: true }], false)).toBe(claim);
    expect(holdUnverifiedDone(claim, [], true)).toBe(claim);
    expect(holdUnverifiedDone("Tarea: Revisar — en curso", [], false)).toBe("Tarea: Revisar — en curso");
    expect(hasWorkEvidence([{ name: "session.deliver", ok: true }, { name: "timer.arm", ok: true }])).toBe(false);
  });
});
