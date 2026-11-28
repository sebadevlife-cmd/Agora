import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
const cookies: Record<string, string> = {};

const call = (who: string, method: "GET" | "POST", url: string) =>
  t.app.inject({ method, url: `/api/v1${url}`, headers: { cookie: cookies[who]! }, ...(method === "POST" ? { payload: {} } : {}) });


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

});
