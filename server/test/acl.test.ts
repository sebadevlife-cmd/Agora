import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";

let t: TestContext;
let seba: ApiClient;
let julia: ApiClient;
let vale: ApiClient;
let ana: ApiClient;

beforeAll(async () => {
  t = await createTestContext();
  seba = t.as(await t.login("seba"));
  julia = t.as(await t.login("julia"));
  vale = t.as(await t.login("vale"));
  ana = t.as(await t.login("ana"));
});
afterAll(() => t.close());

/** Todas las lecturas que cuelgan de una sala. */
function roomReads(roomId: string, artifactId: string, revisionId: string) {
  return [
    `/rooms/${roomId}`,
    `/rooms/${roomId}/members`,
    `/rooms/${roomId}/messages`,
    `/rooms/${roomId}/artifacts`,
    `/rooms/${roomId}/artifacts/${artifactId}`,
    `/rooms/${roomId}/artifacts/${artifactId}/revisions`,
    `/rooms/${roomId}/artifacts/${artifactId}/revisions/${revisionId}`,
    `/rooms/${roomId}/snapshot`,
    `/rooms/${roomId}/events`
  ];
}

async function formaRevisionId() {
  const res = await seba.get(`/rooms/${t.seed.rooms.forma}/artifacts/${t.seed.artifacts.forma}`);
  return res.json().artifact.currentRevisionId as string;
}

describe("membresía y aislamiento entre organizaciones", () => {
  it("cada persona ve sólo las salas donde participa", async () => {
    const rooms = (await seba.get("/rooms")).json().rooms;
    const slugs = rooms.map((r: { slug: string }) => r.slug);
    // Primero los departamentos; después, las demás por uso (Seba tiene un mensaje de muestra en Forma).
    expect(slugs.slice(0, 4)).toEqual(["marketing", "producto", "finanzas", "tecnologia"]);
    expect([...slugs].sort()).toEqual(["finanzas", "forma", "marca", "marketing", "producto", "tecnologia", "web"]);
    expect(rooms.every((r: { myRole: string }) => r.myRole === "owner")).toBe(true);
    expect((await vale.get("/rooms")).json().rooms).toEqual([]);
    expect((await ana.get("/rooms")).json().rooms.map((r: { slug: string }) => r.slug)).toEqual(["operaciones"]);
  });

  it("alguien de otra organización recibe 404 aunque conozca los ids", async () => {
    const revisionId = await formaRevisionId();
    for (const url of roomReads(t.seed.rooms.forma!, t.seed.artifacts.forma!, revisionId)) {
      const res = await ana.get(url);
      expect(res.statusCode, url).toBe(404);
    }
    const post = await ana.post(`/rooms/${t.seed.rooms.forma}/messages`, { text: "hola" }, { "idempotency-key": "x1" });
    expect(post.statusCode).toBe(404);
    expect((await seba.get(`/rooms/${t.seed.rooms.operaciones}/messages`)).statusCode).toBe(404);
  });

  it("alguien de la misma organización que no es miembro recibe 404", async () => {
    const revisionId = await formaRevisionId();
    for (const url of roomReads(t.seed.rooms.forma!, t.seed.artifacts.forma!, revisionId)) {
      expect((await vale.get(url)).statusCode, url).toBe(404);
    }
    const restore = await vale.post(
      `/rooms/${t.seed.rooms.forma}/artifacts/${t.seed.artifacts.forma}/revisions/${revisionId}/restore`, {}
    );
    expect(restore.statusCode).toBe(404);
  });

  it("una pieza de otra sala no se alcanza desde una sala propia", async () => {
    const res = await seba.get(`/rooms/${t.seed.rooms.marketing}/artifacts/${t.seed.artifacts.forma}`);
    expect(res.statusCode).toBe(404);
    expect((await seba.get("/rooms/no-es-un-uuid")).statusCode).toBe(404);
  });

  it("no se puede convocar a alguien de otra organización", async () => {
    const res = await seba.post(`/rooms/${t.seed.rooms.forma}/members`, {
      members: [{ type: "human", id: t.seed.users.ana }]
    });
    expect(res.statusCode).toBe(404);
    const agent = await seba.post(`/rooms/${t.seed.rooms.forma}/members`, {
      members: [{ type: "agent", id: t.seed.agents.bruno }]
    });
    expect(agent.statusCode).toBe(404);
  });

  it("convocar y quitar cambia el acceso; el rol de lectura no publica", async () => {
    const forma = t.seed.rooms.forma!;
    const invite = await seba.post(`/rooms/${forma}/members`, {
      members: [{ type: "human", id: t.seed.users.vale, role: "viewer" }]
    });
    expect(invite.statusCode).toBe(201);
    expect(invite.json().added[0]).toMatchObject({ role: "viewer", principal: { name: "Vale" } });

    expect((await vale.get(`/rooms/${forma}/messages`)).statusCode).toBe(200);
    const post = await vale.post(`/rooms/${forma}/messages`, { text: "Hola" }, { "idempotency-key": "vale-1" });
    expect(post.statusCode).toBe(403);

    const removed = await seba.delete(`/rooms/${forma}/members/human/${t.seed.users.vale}`);
    expect(removed.statusCode).toBe(204);
    expect((await vale.get(`/rooms/${forma}/messages`)).statusCode).toBe(404);
  });

  it("los roles limitan invitar, archivar y crear departamentos", async () => {
    expect((await julia.post("/rooms", { name: "Legales", kind: "department" })).statusCode).toBe(403);
    const created = await julia.post("/rooms", {
      name: "Catálogo 2027",
      description: "Fotos y fichas del catálogo.",
      members: [{ type: "agent", id: t.seed.agents.clara }]
    });
    expect(created.statusCode).toBe(201);
    const room = created.json().room;
    expect(room).toMatchObject({ slug: "catalogo-2027", kind: "project", myRole: "owner" });
    expect(created.json().members).toHaveLength(2);

    // seba no es miembro del proyecto de julia: no lo ve ni lo puede archivar.
    expect((await seba.post(`/rooms/${room.id}/archive`)).statusCode).toBe(404);

    // julia es editora en Forma: no archiva ni se convierte en dueña.
    expect((await julia.post(`/rooms/${t.seed.rooms.forma}/archive`)).statusCode).toBe(403);

    const last = await julia.delete(`/rooms/${room.id}/members/human/${t.seed.users.julia}`);
    expect(last.statusCode).toBe(409);
    expect(last.json().error.code).toBe("last_owner");

    const archived = await julia.post(`/rooms/${room.id}/archive`);
    expect(archived.statusCode).toBe(200);
    expect(archived.json().room.archivedAt).not.toBeNull();
    const post = await julia.post(`/rooms/${room.id}/messages`, { text: "¿Sigue abierta?" }, { "idempotency-key": "k" });
    expect(post.statusCode).toBe(409);
    expect(post.json().error.code).toBe("room_archived");
    expect((await julia.get("/rooms")).json().rooms.some((r: { id: string }) => r.id === room.id)).toBe(false);
    expect((await julia.get("/rooms?includeArchived=true")).json().rooms.some((r: { id: string }) => r.id === room.id)).toBe(true);
  });
});
