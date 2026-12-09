import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeetProvider, liveKitProvider } from "../src/modules/meet/providers.ts";
import * as meet from "../src/modules/meet/service.ts";
import * as rooms from "../src/modules/rooms/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
const cookies: Record<string, string> = {};

const call = (who: string, method: "GET" | "POST", url: string) =>
  t.app.inject({ method, url: `/api/v1${url}`, headers: { cookie: cookies[who]! }, ...(method === "POST" ? { payload: {} } : {}) });

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());

beforeAll(async () => {
  t = await createTestContext();
  for (const who of ["seba", "julia", "vale", "ana"]) cookies[who] = await t.login(who);
});
afterAll(() => t.close());

describe("Meet", () => {
  const base = () => `/rooms/${t.seed.rooms.forma}/meet`;

  it("sin LiveKit devuelve una sala de Jitsi permanente por sala", async () => {
    const res = await call("julia", "GET", base());
    expect(res.statusCode).toBe(200);
    const { meet: dto } = res.json();
    expect(dto).toMatchObject({ provider: "jitsi", roomName: "agora-estudio-norte-forma", participants: [], participantsSource: "presence" });
    expect(dto.joinUrl).toMatch(/^https:\/\/meet\.jit\.si\/agora-estudio-norte-forma#userInfo\.displayName=/);
    expect(decodeURIComponent(dto.joinUrl)).toContain('"Julia"');
    expect((await call("seba", "GET", base())).json().meet.roomName).toBe(dto.roomName);
  });

  it("registra quién entra y sale, con un solo evento por entrada", async () => {
    const joined = await call("seba", "POST", `${base()}/join`);
    expect(joined.statusCode).toBe(200);
    expect(joined.json().meet.participants).toEqual([
      expect.objectContaining({ name: "Seba", person: expect.objectContaining({ id: t.seed.users.seba }) })
    ]);
    await call("seba", "POST", `${base()}/join`);
    const events = await t.db.query("SELECT 1 FROM event_outbox WHERE room_id = $1 AND type = 'meet.participant_joined'", [t.seed.rooms.forma]);
    expect(events).toHaveLength(1);

    const snapshot = (await call("julia", "GET", `/rooms/${t.seed.rooms.forma}/snapshot`)).json().snapshot;
    expect(snapshot.meet.participants).toHaveLength(1);

    expect((await call("seba", "POST", `${base()}/leave`)).statusCode).toBe(204);
    expect((await call("julia", "GET", base())).json().meet.participants).toEqual([]);
    const left = await t.db.query("SELECT 1 FROM event_outbox WHERE room_id = $1 AND type = 'meet.participant_left'", [t.seed.rooms.forma]);
    expect(left).toHaveLength(1);
  });

  it("otra organización o sin membresía: 404", async () => {
    expect((await call("ana", "GET", base())).statusCode).toBe(404);
    expect((await call("ana", "POST", `${base()}/join`)).statusCode).toBe(404);
    expect((await call("vale", "GET", base())).statusCode).toBe(404);
    expect((await call("seba", "GET", `/rooms/${t.seed.rooms.operaciones}/meet`)).statusCode).toBe(404);
  });

  it("con LiveKit firma un token de acceso a la sala, sin publicar para rol de lectura", async () => {
    const provider = liveKitProvider({ url: "ws://127.0.0.1:1", apiKey: "clave", apiSecret: "secreto-de-prueba", ttlSeconds: 600 });
    const dto = await meet.getMeet(t.db, provider, t.actor("clara"), t.seed.rooms.forma!);
    // Sin servidor de LiveKit alcanzable, la lista sale de lo que informaron los webhooks.
    expect(dto).toMatchObject({ provider: "livekit", serverUrl: "ws://127.0.0.1:1", participantsSource: "webhook" });
    const [header, payload, signature] = dto.token!.split(".");
    expect(createHmac("sha256", "secreto-de-prueba").update(`${header}.${payload}`).digest("base64url")).toBe(signature);
    const claims = decode(payload!);
    expect(claims).toMatchObject({
      iss: "clave", sub: `agent:${t.seed.agents.clara}`, name: "Clara",
      video: { room: "agora-estudio-norte-forma", roomJoin: true, canPublish: true, canSubscribe: true }
    });
    expect(claims.exp - claims.nbf).toBe(600);
    expect(dto.joinUrl).toContain(encodeURIComponent(dto.token!));

    await rooms.addMembers(t.db, t.actor("seba"), t.seed.rooms.forma!, [{ type: "human", id: t.seed.users.vale!, role: "viewer" }]);
    const viewer = await meet.getMeet(t.db, provider, t.actor("vale"), t.seed.rooms.forma!);
    expect(decode(viewer.token!.split(".")[1]!).video).toMatchObject({ roomJoin: true, canPublish: false });
  });

  it("elige LiveKit sólo con URL, clave y secreto", () => {
    expect(createMeetProvider({}).kind).toBe("jitsi");
    expect(createMeetProvider({ LIVEKIT_URL: "wss://lk.example.com", LIVEKIT_API_KEY: "k" }).kind).toBe("jitsi");
    expect(createMeetProvider({ LIVEKIT_URL: "wss://lk.example.com", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s" }).kind).toBe("livekit");
  });
});
