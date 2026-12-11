import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pruneOutbox } from "../src/lib/outbox.ts";
import { createTestContext, openSse, type ApiClient, type TestContext } from "./helpers.ts";

const MAX_REPLAY = 5;

let t: TestContext;
let baseUrl: string;
let sebaCookie: string;
let seba: ApiClient;
let forma: string;

beforeAll(async () => {
  t = await createTestContext({ sseMaxReplay: MAX_REPLAY });
  baseUrl = await t.app.listen({ host: "127.0.0.1", port: 0 });
  sebaCookie = await t.login("seba");
  seba = t.as(sebaCookie);
  forma = t.seed.rooms.forma!;
});
afterAll(() => t.close());

let keySeq = 0;
const say = (roomId: string, text: string) =>
  seba.post(`/rooms/${roomId}/messages`, { text }, { "idempotency-key": `ev-${++keySeq}` });

describe("SSE de sala", () => {
  it("sin cursor arranca con una instantánea consistente y sigue en vivo", async () => {
    const stream = await openSse(baseUrl, `/rooms/${forma}/events`, sebaCookie);
    try {
      expect(stream.status).toBe(200);
      const snapshot = await stream.next();
      expect(snapshot.event).toBe("snapshot");
      expect(snapshot.id).toBe(snapshot.data.cursor);
      expect(snapshot.data).toMatchObject({
        reason: "initial",
        room: { id: forma, name: "Lanzamiento Forma", myRole: "owner" },
        artifacts: [{ id: t.seed.artifacts.forma, currentRevision: { label: "v1.2" } }]
      });
      expect(snapshot.data.members).toHaveLength(4);
      expect(snapshot.data.messages).toHaveLength(3);

      const posted = (await say(forma, "¿Llega en vivo?")).json().message;
      const live = await stream.next();
      expect(live.event).toBe("message.created");
      expect(BigInt(live.id!)).toBeGreaterThan(BigInt(snapshot.id!));
      expect(live.data).toMatchObject({ type: "message.created", roomId: forma, payload: { message: { id: posted.id } } });

      await say(t.seed.rooms.marketing!, "Esto es de otra sala");
      await stream.expectSilence(300);
    } finally {
      stream.close();
    }
  });

  it("reanuda desde Last-Event-ID sin instantánea y en orden", async () => {
    const cursor = (await seba.get(`/rooms/${forma}/snapshot`)).json().snapshot.cursor as string;
    await say(forma, "Perdido 1");
    await say(t.seed.rooms.web!, "Ruido de otra sala");
    await say(forma, "Perdido 2");
    const artifact = (await seba.get(`/rooms/${forma}/artifacts/${t.seed.artifacts.forma}`)).json().artifact;
    await seba.post(`/rooms/${forma}/artifacts/${artifact.id}/revisions`, {
      baseRevisionId: artifact.currentRevisionId, content: { ...artifact.currentRevision.content, color: "#166753" }
    });

    const stream = await openSse(baseUrl, `/rooms/${forma}/events`, sebaCookie, cursor);
    try {
      const events = [await stream.next(), await stream.next(), await stream.next()];
      expect(events.map((e) => e.event)).toEqual(["message.created", "message.created", "artifact.revision_created"]);
      expect(events.map((e) => e.data.payload.message?.text ?? e.data.payload.revision.label)).toEqual([
        "Perdido 1", "Perdido 2", "v1.3"
      ]);
      const ids = events.map((e) => BigInt(e.id!));
      expect([...ids].sort((a, b) => (a < b ? -1 : 1))).toEqual(ids);
      await stream.expectSilence(200);
    } finally {
      stream.close();
    }
  });

  it("dos sesiones de la misma sala reciben el mismo evento en vivo", async () => {
    const first = await openSse(baseUrl, `/rooms/${forma}/events`, sebaCookie);
    const second = await openSse(baseUrl, `/rooms/${forma}/events`, sebaCookie);
    try {
      expect((await first.next()).event).toBe("snapshot");
      expect((await second.next()).event).toBe("snapshot");
      const posted = (await say(forma, "¿Llega a las dos sesiones?")).json().message;
      const a = await first.next();
      const b = await second.next();
      expect(a.event).toBe("message.created");
      expect(b.event).toBe("message.created");
      expect(a.id).toBe(b.id);
      expect(a.data.payload.message.id).toBe(posted.id);
      expect(b.data.payload.message.id).toBe(posted.id);
    } finally {
      first.close();
      second.close();
    }
  });

  it("con el cursor podado manda una instantánea y continúa desde ella", async () => {
    const old = (await seba.get(`/rooms/${forma}/snapshot`)).json().snapshot.cursor as string;
    await say(forma, "Antes de la poda");
    const pruned = await pruneOutbox(t.db, new Date(Date.now() + 60_000));
    expect(pruned.deleted).toBeGreaterThan(0);

    const stream = await openSse(baseUrl, `/rooms/${forma}/events`, sebaCookie, old);
    try {
      const snapshot = await stream.next();
      expect(snapshot.event).toBe("snapshot");
      expect(snapshot.data.reason).toBe("expired_cursor");
      expect(snapshot.data.messages.at(-1).text).toBe("Antes de la poda");
      expect(BigInt(snapshot.data.cursor)).toBeGreaterThanOrEqual(BigInt(pruned.prunedThrough!));

      await say(forma, "Después de la poda");
      const live = await stream.next();
      expect(live.data.payload.message.text).toBe("Después de la poda");
    } finally {
      stream.close();
    }
  });

  it("con demasiados eventos pendientes, un cursor futuro o inválido también manda instantánea", async () => {
    const cursor = (await seba.get(`/rooms/${forma}/snapshot`)).json().snapshot.cursor as string;
    for (let i = 0; i <= MAX_REPLAY; i += 1) await say(forma, `Ráfaga ${i}`);

    const cases: Array<[string, string]> = [
      [cursor, "too_far_behind"],
      ["999999999999", "future_cursor"],
      ["abc", "invalid_cursor"]
    ];
    for (const [lastEventId, reason] of cases) {
      const stream = await openSse(baseUrl, `/rooms/${forma}/events`, sebaCookie, lastEventId);
      try {
        const first = await stream.next();
        expect(first.event).toBe("snapshot");
        expect(first.data.reason).toBe(reason);
        expect(first.data.messages.at(-1).text).toBe(`Ráfaga ${MAX_REPLAY}`);
        await stream.expectSilence(150);
      } finally {
        stream.close();
      }
    }
  });

  it("quien deja de ser miembro recibe la baja y el stream se cierra", async () => {
    await seba.post(`/rooms/${forma}/members`, { members: [{ type: "human", id: t.seed.users.vale }] });
    const valeCookie = await t.login("vale");
    const stream = await openSse(baseUrl, `/rooms/${forma}/events`, valeCookie);
    try {
      expect((await stream.next()).event).toBe("snapshot");
      await seba.delete(`/rooms/${forma}/members/human/${t.seed.users.vale}`);
      const removed = await stream.next();
      expect(removed.event).toBe("room.member_removed");
      expect(removed.data.payload.principal).toEqual({ type: "human", id: t.seed.users.vale });
      await stream.ended;
      const again = await openSse(baseUrl, `/rooms/${forma}/events`, valeCookie);
      expect(again.status).toBe(404);
    } finally {
      stream.close();
    }
  });

  it("el despachador no deja suscripciones colgadas al cerrar streams", async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(t.app.agora.dispatcher.subscriptionCount).toBe(0);
  });
});
