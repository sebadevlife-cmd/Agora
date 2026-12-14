import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RoomRow } from "../src/lib/access.ts";
import type { AgentConfig } from "../src/modules/agents/config.ts";
import { buildContext } from "../src/modules/agents/context.ts";
import * as rooms from "../src/modules/rooms/service.ts";
import { getSoulContext } from "../src/modules/soul/module.ts";
import * as soul from "../src/modules/soul/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
const cookies: Record<string, string> = {};

const put = (who: string, url: string, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie: cookies[who]! } });
const get = (who: string, url: string) => t.app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie: cookies[who]! } });
const del = (who: string, url: string) => t.app.inject({ method: "DELETE", url: `/api/v1${url}`, headers: { cookie: cookies[who]! } });

beforeAll(async () => {
  t = await createTestContext();
  for (const who of ["seba", "julia", "vale", "ana"]) cookies[who] = await t.login(who);
});
afterAll(() => t.close());

describe("Soul de la sala", () => {
  it("cada sala sembrada tiene su manifiesto con campos estructurados", async () => {
    const res = await get("seba", `/rooms/${t.seed.rooms.tecnologia}/soul`);
    expect(res.statusCode).toBe(200);
    const { soul: dto } = res.json();
    expect(dto).toMatchObject({ source: "room", version: 1, roomId: t.seed.rooms.tecnologia });
    expect(dto.fields.principles.length).toBeGreaterThan(3);
    expect(dto.fields.rituals[0]).toHaveProperty("cadence");
    expect(dto.fields.qualityBar.length).toBeGreaterThan(0);
    expect(dto.markdown).toContain("Tecnología");
    expect(dto.orgDefault).toMatchObject({ version: 1 });
    expect(dto.updatedBy).toMatchObject({ type: "human", name: "Seba" });
  });

  it("guarda con concurrencia optimista: la segunda edición sobre la misma base recibe 409", async () => {
    const base = `/rooms/${t.seed.rooms.forma}/soul`;
    const current = (await get("seba", base)).json().soul;
    const first = await put("seba", base, { baseVersion: current.version, markdown: "Nuevo manifiesto", fields: { ...current.fields, voice: "Editorial." }, note: "Ajuste de voz" });
    expect(first.statusCode).toBe(200);
    expect(first.json().soul).toMatchObject({ version: current.version + 1, source: "room", markdown: "Nuevo manifiesto" });
    expect(first.json().soul.fields.voice).toBe("Editorial.");

    const stale = await put("julia", base, { baseVersion: current.version, markdown: "Otra cosa", fields: current.fields });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: "soul_conflict", details: { current: { version: current.version + 1 } } });

    const versions = (await get("julia", `${base}/versions`)).json().versions;
    expect(versions.map((v: { version: number }) => v.version)).toEqual([current.version + 1, current.version]);
    expect(versions[0].note).toBe("Ajuste de voz");

    const [event] = await t.db.query<{ type: string; payload: { soul: { version: number } } }>(
      "SELECT type, payload FROM event_outbox WHERE room_id = $1 AND type = 'soul.updated' ORDER BY id DESC LIMIT 1",
      [t.seed.rooms.forma]
    );
    expect(event?.payload.soul.version).toBe(current.version + 1);
  });

  it("valida los campos estructurados", async () => {
    const base = `/rooms/${t.seed.rooms.marca}/soul`;
    const { version } = (await get("seba", base)).json().soul;
    const bad = await put("seba", base, { baseVersion: version, markdown: "", fields: { principles: "uno solo" } });
    expect(bad.statusCode).toBe(400);
  });

  it("una sala nueva hereda el Soul de la organización y quitar la sobrescritura vuelve a heredar", async () => {
    const { room } = await rooms.createRoom(t.db, t.actor("seba"), { name: "Sala sin alma", members: [{ type: "human", id: t.seed.users.julia! }] });
    const inherited = (await get("julia", `/rooms/${room.id}/soul`)).json().soul;
    expect(inherited).toMatchObject({ source: "org", version: 0 });
    // La sala hereda el texto de la organización, no una copia fija del test.
    const orgPurpose = (await get("julia", "/soul/default")).json().soul.fields.purpose as string;
    expect(inherited.fields.purpose).toBe(orgPurpose);

    const own = await put("julia", `/rooms/${room.id}/soul`, { baseVersion: 0, markdown: "Propio", fields: { purpose: "Probar" } });
    expect(own.json().soul).toMatchObject({ source: "room", version: 1 });

    expect((await del("julia", `/rooms/${room.id}/soul`)).statusCode).toBe(403);
    const reset = await del("seba", `/rooms/${room.id}/soul`);
    expect(reset.statusCode).toBe(200);
    expect(reset.json().soul).toMatchObject({ source: "org", version: 0 });
  });

  it("los agentes y las personas con rol de lectura no editan el Soul", async () => {
    await expect(soul.saveSoul(t.db, t.actor("teo"), t.seed.rooms.tecnologia!, { baseVersion: 1, markdown: "x" })).rejects.toMatchObject({ statusCode: 403 });
    await rooms.addMembers(t.db, t.actor("seba"), t.seed.rooms.finanzas!, [{ type: "human", id: t.seed.users.vale!, role: "viewer" }]);
    const res = await put("vale", `/rooms/${t.seed.rooms.finanzas}/soul`, { baseVersion: 1, markdown: "x" });
    expect(res.statusCode).toBe(403);
    expect((await get("vale", `/rooms/${t.seed.rooms.finanzas}/soul`)).statusCode).toBe(200);
  });

  it("otra organización o una sala ajena responden 404", async () => {
    expect((await get("ana", `/rooms/${t.seed.rooms.forma}/soul`)).statusCode).toBe(404);
    expect((await put("ana", `/rooms/${t.seed.rooms.forma}/soul`, { baseVersion: 2, markdown: "x" })).statusCode).toBe(404);
    expect((await get("seba", `/rooms/${t.seed.rooms.operaciones}/soul`)).statusCode).toBe(404);
    expect((await get("vale", `/rooms/${t.seed.rooms.marketing}/soul/versions`)).statusCode).toBe(404);
    expect((await get("seba", "/rooms/no-es-un-uuid/soul")).statusCode).toBe(404);
  });

  it("el Soul por defecto sólo lo edita la administración", async () => {
    const current = (await get("julia", "/soul/default")).json().soul;
    expect(current).toMatchObject({ source: "org", version: 1, canEdit: false });
    expect((await put("julia", "/soul/default", { baseVersion: 1, markdown: "x" })).statusCode).toBe(403);
    const saved = await put("seba", "/soul/default", { baseVersion: 1, markdown: "Piso común", fields: current.fields });
    expect(saved.json().soul).toMatchObject({ version: 2, canEdit: true });
    expect((await get("ana", "/soul/default")).json().soul.markdown).not.toBe("Piso común");
  });

  it("aporta el Soul a la instantánea y al contexto de los agentes", async () => {
    const snapshot = (await get("seba", `/rooms/${t.seed.rooms.finanzas}/snapshot`)).json().snapshot;
    expect(snapshot.soul).toMatchObject({ source: "room" });
    const context = await getSoulContext(t.db, { orgId: t.seed.orgId, roomId: t.seed.rooms.finanzas! });
    expect(context).toContain("# Soul de la sala Finanzas");
    expect(context).toContain("## Definición de terminado");
    expect(await getSoulContext(t.db, { orgId: t.seed.otherOrgId, roomId: t.seed.rooms.finanzas! })).toBe("");

    const [room] = await t.db.query<RoomRow>("SELECT * FROM room WHERE id = $1", [t.seed.rooms.finanzas]);
    const sections = await buildContext({
      db: t.db, actor: t.actor("seba"), room: room!, role: "owner",
      agent: { id: t.seed.agents.teo!, name: "Leo", role: "Finanzas", slug: "leo" },
      config: { knowledge: [], memory: { preferences: [] } } as unknown as AgentConfig,
      instruction: "Cerrá el mes", sourceMessage: null
    });
    expect(sections.find((section) => section.key === "soul")?.content).toContain("## Definición de terminado");
  });
});

describe("interfaz web", () => {
  it("sirve la landing en la raíz y la app en /workspace.html sin romper los 404 de la API", async () => {
    // La raíz es la landing comercial; la app vive en /workspace.html (ver CONTINUAR.md).
    const index = await t.app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.body.toLowerCase()).toContain("rooms");
    expect(index.body).toContain("workspace.html");
    const workspace = await t.app.inject({ method: "GET", url: "/workspace.html" });
    expect(workspace.statusCode).toBe(200);
    expect(workspace.body.toLowerCase()).toContain("ágora");
    const script = await t.app.inject({ method: "GET", url: "/app.js" });
    expect(script.statusCode).toBe(200);
    const missing = await get("seba", "/no-existe");
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("route_not_found");
  });
});
