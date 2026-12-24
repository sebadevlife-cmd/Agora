import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RoomRow } from "../src/lib/access.ts";
import { defaultConfig } from "../src/modules/agents/config.ts";
import { buildContext } from "../src/modules/agents/context.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
const cookies: Record<string, string> = {};
const get = (who: string, url: string) => t.app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie: cookies[who]! } });
const put = (who: string, url: string, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie: cookies[who]! } });
const post = (who: string, url: string, payload: unknown) =>
  t.app.inject({ method: "POST", url: `/api/v1${url}`, payload: payload as object, headers: { cookie: cookies[who]! } });

beforeAll(async () => {
  t = await createTestContext();
  cookies.seba = await t.login("seba");
  cookies.julia = await t.login("julia");
});
afterAll(() => t.close());

describe("Empresa", () => {
  it("la administración guarda el nombre y un texto que el agente encuentra", async () => {
    expect((await put("julia", "/organization", { name: "Otra", summary: "" })).statusCode).toBe(403);

    const saved = await put("seba", "/organization", { name: "Estudio Norte", summary: "Estudio de diseño." });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().organization).toMatchObject({ name: "Estudio Norte", summary: "Estudio de diseño." });

    const created = await post("seba", "/org-documents", {
      title: "Política de marca",
      body: "El verde de marca es el color que no se reemplaza en las piezas."
    });
    expect(created.statusCode).toBe(201);

    const [room] = await t.db.query<RoomRow>("SELECT * FROM room WHERE id = $1", [t.seed.rooms.tecnologia]);
    if (!room) throw new Error("La semilla no tiene la sala de Tecnología.");
    const [agent] = await t.db.query<{ id: string; org_id: string; name: string; role: string; slug: string; department: string | null }>(
      "SELECT id, org_id, name, role, slug, department FROM agent WHERE org_id = $1 LIMIT 1",
      [t.actor("seba").orgId]
    );
    if (!agent) throw new Error("La organización de prueba no tiene agentes.");
    const sections = await buildContext({
      db: t.db,
      actor: t.actor("seba"),
      room,
      role: "owner",
      agent,
      config: defaultConfig(agent, "test"),
      instruction: "qué verde de marca usamos",
      sourceMessage: null
    });
    const knowledge = sections.find((section) => section.key === "org-knowledge");
    expect(knowledge?.content).toContain("Política de marca");
    expect(knowledge?.content).toContain("verde de marca");

    const profile = sections.find((section) => section.key === "org-profile");
    expect(profile?.content).toContain("Estudio Norte");
    expect(profile?.content).toContain("Estudio de diseño.");

    const other = await buildContext({
      db: t.db,
      actor: t.actor("seba"),
      room,
      role: "owner",
      agent,
      config: defaultConfig(agent, "test"),
      instruction: "Definí el ICP de Estudio Norte",
      sourceMessage: null
    });
    expect(other.find((section) => section.key === "org-profile")?.content).toContain("Estudio Norte");

    const search = await executeTool(runtimeOf(t.app.agora), {
      toolId: "knowledge.search", args: { query: "Estudio Norte" }, actor: t.actor("seba"),
      roomId: t.seed.rooms.tecnologia!, agentConfig: { toolIds: ["knowledge.search"] }
    });
    if (!search.ok) throw new Error(search.error.message);
    expect((search.data as { results: Array<{ title: string }> }).results.map((hit) => hit.title)).toContain("Empresa: Estudio Norte");
  });
});
