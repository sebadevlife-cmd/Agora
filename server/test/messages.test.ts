import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";

let t: TestContext;
let seba: ApiClient;
let julia: ApiClient;
let room: string;

beforeAll(async () => {
  t = await createTestContext();
  seba = t.as(await t.login("seba"));
  julia = t.as(await t.login("julia"));
  room = t.seed.rooms.web!;
});
afterAll(() => t.close());

async function eventsOfType(type: string, roomId: string) {
  return t.db.query<{ payload: { message: { id: string } } }>(
    "SELECT payload FROM event_outbox WHERE type = $1 AND room_id = $2",
    [type, roomId]
  );
}

describe("mensajes", () => {
  it("devuelve la conversación del prototipo en orden cronológico", async () => {
    const res = await seba.get(`/rooms/${t.seed.rooms.forma}/messages`);
    expect(res.statusCode).toBe(200);
    const { messages } = res.json();
    expect(messages.map((m: { text: string }) => m.text.slice(0, 20))).toEqual([
      "Equipo, arranquemos ", "Me quedaría con una ", "Probé la composición"
    ]);
    expect(messages[2].author).toEqual({ type: "agent", id: t.seed.agents.clara });
    expect(messages[2].artifactRevisionId).toBeTruthy();
  });

  it("un reintento con la misma clave no duplica el mensaje ni el evento", async () => {
    const first = await seba.post(`/rooms/${room}/messages`, { text: "Revisemos la portada." }, { "idempotency-key": "k-portada" });
    expect(first.statusCode).toBe(201);
    const retry = await seba.post(`/rooms/${room}/messages`, { text: "Revisemos la portada." }, { "idempotency-key": "k-portada" });
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.json().message.id).toBe(first.json().message.id);

    const viaBody = await seba.post(`/rooms/${room}/messages`, { text: "Revisemos la portada.", idempotencyKey: "k-portada" });
    expect(viaBody.json().message.id).toBe(first.json().message.id);

    const list = (await seba.get(`/rooms/${room}/messages`)).json().messages;
    expect(list.filter((m: { text: string }) => m.text === "Revisemos la portada.")).toHaveLength(1);
    const events = await eventsOfType("message.created", room);
    expect(events.filter((e) => e.payload.message.id === first.json().message.id)).toHaveLength(1);
  });

  it("los reintentos simultáneos producen un solo mensaje", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => seba.post(`/rooms/${room}/messages`, { text: "Al mismo tiempo" }, { "idempotency-key": "k-race" }))
    );
    const ids = new Set(results.map((r) => r.json().message.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
  });

  it("la clave es por sala y no se puede reutilizar con otro autor", async () => {
    const reused = await julia.post(`/rooms/${room}/messages`, { text: "Otro texto" }, { "idempotency-key": "k-portada" });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe("idempotency_key_reused");

    const otherRoom = await seba.post(`/rooms/${t.seed.rooms.marketing}/messages`, { text: "Misma clave, otra sala" }, { "idempotency-key": "k-portada" });
    expect(otherRoom.statusCode).toBe(201);
  });

  it("exige clave de idempotencia y contenido", async () => {
    const noKey = await seba.post(`/rooms/${room}/messages`, { text: "Sin clave" });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json().error.code).toBe("idempotency_key_required");
    const empty = await seba.post(`/rooms/${room}/messages`, { text: "   " }, { "idempotency-key": "k-vacio" });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error.message).toBe("Escribí un mensaje o adjuntá un archivo.");
  });

  it("valida respuestas y versiones dentro de la sala", async () => {
    const foreign = (await seba.get(`/rooms/${t.seed.rooms.forma}/messages`)).json().messages[0].id;
    const res = await seba.post(`/rooms/${room}/messages`, { text: "Respuesta", replyTo: foreign }, { "idempotency-key": "k-reply" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_reply");
  });

  it("una persona con escritura cierra la tarea desde el chat y no duplica tareas equivalentes", async () => {
    const deskRoom = t.seed.rooms.web!;
    await seba.post(`/rooms/${deskRoom}/messages`, {
      text: "Proyecto: Cierre desde el chat\nTarea: Ajustar la portada para el lanzamiento — en curso"
    }, { "idempotency-key": "k-desk-open" });
    await seba.post(`/rooms/${deskRoom}/messages`, {
      text: "Tarea: Ajustar la portada del sitio para el lanzamiento — en curso"
    }, { "idempotency-key": "k-desk-dup" });
    const tasksOf = () => t.db.query<{ id: string; status: string; title: string }>(
      `SELECT t.id, t.status, t.title FROM desk_task t JOIN desk_project p ON p.id = t.project_id
        WHERE p.room_id = $1 AND p.title = 'Cierre desde el chat'`,
      [deskRoom]
    );
    expect(await tasksOf()).toHaveLength(1);
    expect((await tasksOf())[0]?.status).toBe("en curso");

    const closed = await seba.post(`/rooms/${deskRoom}/messages`, {
      text: "marcá la tarea como lista"
    }, { "idempotency-key": "k-desk-close" });
    expect(closed.statusCode).toBe(201);
    expect((await tasksOf())[0]?.status).toBe("listo");
  });

  it("pagina hacia atrás con cursor sin repetir ni saltear mensajes", async () => {
    const pageRoom = t.seed.rooms.finanzas!;
    for (let i = 1; i <= 7; i += 1) {
      await seba.post(`/rooms/${pageRoom}/messages`, { text: `Punto ${i}` }, { "idempotency-key": `page-${i}` });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/rooms/${pageRoom}/messages?limit=3${cursor ? `&before=${cursor}` : ""}`;
      const page = (await seba.get(url)).json();
      seen.unshift(...page.messages.map((m: { text: string }) => m.text));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([
      "Preparé los puntos para revisar el presupuesto de este mes.",
      ...Array.from({ length: 7 }, (_, i) => `Punto ${i + 1}`)
    ]);
  });
});
