import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "../src/lib/errors.ts";
import * as artifacts from "../src/modules/artifacts/service.ts";
import * as rooms from "../src/modules/rooms/service.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";

let t: TestContext;
let seba: ApiClient;
let julia: ApiClient;
let base: string;

beforeAll(async () => {
  t = await createTestContext();
  seba = t.as(await t.login("seba"));
  julia = t.as(await t.login("julia"));
  base = `/rooms/${t.seed.rooms.forma}/artifacts/${t.seed.artifacts.forma}`;
});
afterAll(() => t.close());

describe("piezas y revisiones", () => {
  it("el cartel de Forma llega con tres revisiones (v1.0 a v1.2)", async () => {
    const { artifact } = (await seba.get(base)).json();
    expect(artifact).toMatchObject({ type: "poster", title: "Cartel de campaña", revisionCount: 3 });
    expect(artifact.currentRevision).toMatchObject({
      label: "v1.2",
      note: "Cartel en azul cobalto",
      author: { type: "agent", id: t.seed.agents.clara },
      content: { headline: "forma.", subtitle: "Objetos para habitar.", color: "#304CCA" }
    });
    const { revisions } = (await seba.get(`${base}/revisions`)).json();
    expect(revisions.map((r: { label: string }) => r.label)).toEqual(["v1.2", "v1.1", "v1.0"]);
  });

  it("dos ediciones sobre la misma base: la segunda recibe 409 con la versión vigente", async () => {
    const current = (await seba.get(base)).json().artifact;
    const content = { ...current.currentRevision.content };
    const first = await seba.post(`${base}/revisions`, {
      baseRevisionId: current.currentRevisionId, content: { ...content, color: "#166753" }, note: "Cartel en verde"
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().revision).toMatchObject({ label: "v1.3", parentRevisionId: current.currentRevisionId });

    const second = await julia.post(`${base}/revisions`, {
      baseRevisionId: current.currentRevisionId, content: { ...content, headline: "Forma" }
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toMatchObject({
      code: "revision_conflict",
      details: { currentRevision: { id: first.json().revision.id, label: "v1.3" } }
    });

    const retried = await julia.post(`${base}/revisions`, {
      baseRevisionId: first.json().revision.id, content: { ...first.json().revision.content, headline: "Forma" }
    });
    expect(retried.statusCode).toBe(201);
    expect(retried.json().revision.label).toBe("v1.4");
  });

  it("restaurar crea una revisión nueva y conserva las intermedias", async () => {
    const { revisions } = (await seba.get(`${base}/revisions`)).json();
    const v10 = revisions.find((r: { label: string }) => r.label === "v1.0");
    const head = revisions[0];

    const stale = await seba.post(`${base}/revisions/${v10.id}/restore`, { baseRevisionId: v10.id });
    expect(stale.statusCode).toBe(409);

    const restored = await seba.post(`${base}/revisions/${v10.id}/restore`, { baseRevisionId: head.id });
    expect(restored.statusCode).toBe(201);
    expect(restored.json().revision).toMatchObject({
      label: "v1.5",
      note: "Restauración de v1.0",
      content: v10.content,
      restoredFromRevisionId: v10.id,
      parentRevisionId: head.id,
      author: { type: "human", id: t.seed.users.seba }
    });

    const after = (await seba.get(`${base}/revisions`)).json().revisions;
    expect(after.map((r: { label: string }) => r.label)).toEqual(["v1.5", "v1.4", "v1.3", "v1.2", "v1.1", "v1.0"]);
    expect((await seba.get(base)).json().artifact.currentRevision.id).toBe(restored.json().revision.id);
  });

  it("pagina el historial de revisiones", async () => {
    const page1 = (await seba.get(`${base}/revisions?limit=4`)).json();
    expect(page1.revisions).toHaveLength(4);
    const page2 = (await seba.get(`${base}/revisions?limit=4&before=${page1.nextCursor}`)).json();
    expect(page2.revisions.map((r: { label: string }) => r.label)).toEqual(["v1.1", "v1.0"]);
    expect(page2.nextCursor).toBeNull();
  });

  it("crea piezas nuevas y valida tipo y contenido", async () => {
    const room = `/rooms/${t.seed.rooms.marca}/artifacts`;
    const created = await seba.post(room, { type: "deck", title: "Presentación de marca", content: { slides: [] } });
    expect(created.statusCode).toBe(201);
    expect(created.json().artifact).toMatchObject({ type: "deck", revisionCount: 1, currentRevision: { label: "v1.0" } });

    const badType = await seba.post(room, { type: "holograma", title: "X", content: {} });
    expect(badType.statusCode).toBe(400);
    const badColor = await seba.post(room, { type: "poster", title: "Cartel", content: { color: "azul" } });
    expect(badColor.statusCode).toBe(400);
  });

  it("un agente con rol de lectura no puede editar la pieza", async () => {
    await rooms.addMembers(t.db, t.actor("seba"), t.seed.rooms.forma!, [{ type: "agent", id: t.seed.agents.leo!, role: "viewer" }]);
    const artifact = await artifacts.getArtifact(t.db, t.actor("leo"), t.seed.rooms.forma!, t.seed.artifacts.forma!);
    const attempt = artifacts.createRevision(t.db, t.actor("leo"), t.seed.rooms.forma!, artifact.id, {
      baseRevisionId: artifact.currentRevisionId, content: { headline: "Leo estuvo acá" }
    });
    await expect(attempt).rejects.toBeInstanceOf(AppError);
    await expect(attempt).rejects.toMatchObject({ statusCode: 403 });
  });
});
