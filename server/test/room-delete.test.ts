import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
const cookies: Record<string, string> = {};

const get = (who: string, url: string) => t.app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie: cookies[who]! } });
const post = (who: string, url: string, payload: unknown) =>
  t.app.inject({ method: "POST", url: `/api/v1${url}`, payload: payload as object, headers: { cookie: cookies[who]! } });
const del = (who: string, url: string) => t.app.inject({ method: "DELETE", url: `/api/v1${url}`, headers: { cookie: cookies[who]! } });

beforeAll(async () => {
  t = await createTestContext();
  for (const who of ["seba", "julia"]) cookies[who] = await t.login(who);
});
afterAll(() => t.close());

describe("eliminar salas desde administración", () => {
  it("sólo la administración lista y borra una sala", async () => {
    const created = await post("seba", "/rooms", { name: "Sala para borrar", kind: "project" });
    expect(created.statusCode).toBe(201);
    const id = created.json().room.id as string;

    expect((await get("julia", "/org/rooms")).statusCode).toBe(403);
    expect((await del("julia", `/rooms/${id}`)).statusCode).toBe(403);

    const listed = await get("seba", "/org/rooms");
    expect(listed.statusCode).toBe(200);
    expect(listed.json().rooms.some((room: { id: string }) => room.id === id)).toBe(true);

    expect((await del("seba", `/rooms/${id}`)).statusCode).toBe(204);
    expect((await get("seba", `/rooms/${id}`)).statusCode).toBe(404);
    expect((await get("seba", "/org/rooms")).json().rooms.some((room: { id: string }) => room.id === id)).toBe(false);
  });
});
