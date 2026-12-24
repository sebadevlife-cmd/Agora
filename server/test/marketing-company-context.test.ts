import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadAgentConfig } from "../src/modules/agents/config.ts";
import type { ModelRequest } from "../src/modules/agents/models/types.ts";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { ensureMarketingSpecialists } from "../src/packs/marketing/seed.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let rt: Runtime;
const cookies: Record<string, string> = {};
let keySeq = 0;

const put = (who: string, url: string, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/v1${url}`, payload: payload as object, headers: { cookie: cookies[who]! } });
const post = (who: string, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({
    method: "POST", url: `/api/v1${url}`, payload: payload as object,
    headers: { cookie: cookies[who]!, ...headers }
  });
const say = (who: string, roomId: string, text: string) =>
  post(who, `/rooms/${roomId}/messages`, { text }, { "idempotency-key": `mkt-icp-${++keySeq}` });

const PROFILE_NAME = "Agora Rooms";
const PROFILE_SUMMARY = "Ágora es una oficina agéntica. Es un espacio virtual con salas por temas o departamentos donde personas y agentes de IA especializados hablan y desarrollan proyectos en una mesa de trabajo conjunta.";

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  cookies.seba = await t.login("seba");
});
afterAll(() => t.close());

describe("Marketing y el perfil de la empresa", () => {
  it("el pedido del ICP llega al prompt real con el nombre y el «Qué hace» de Administración, y knowledge.search los devuelve", async () => {
    // La sala Marketing de producción tiene al Growth Squad del pack; lo sembramos igual que server.ts.
    const marketing = t.seed.rooms.marketing!;
    await ensureMarketingSpecialists(t.db);
    const [agustina] = await t.db.query<{ id: string }>(
      "SELECT id FROM agent WHERE org_id = $1 AND slug = 'agustina' AND archived_at IS NULL",
      [t.seed.orgId]
    );
    if (!agustina) throw new Error("No se sembró Agustina en Marketing.");

    // Perfil cargado desde Administración → Empresa.
    const saved = await put("seba", "/organization", { name: PROFILE_NAME, summary: PROFILE_SUMMARY });
    expect(saved.statusCode).toBe(200);

    // Base de conocimiento de la sala vacía: la agente no tiene documentos propios cargados.
    const cleared = await put("seba", `/rooms/${marketing}/agents/${agustina.id}/config`, { knowledge: [] });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().knowledge).toEqual([]);

    // Consumir lo sembrado antes de escribir el pedido.
    await triggerOf(rt).pollOnce();

    const prompts: string[] = [];
    const toolResults: string[] = [];
    registerModelProvider({
      id: "marketing-icp",
      external: false,
      available: () => true,
      defaultModel: () => "marketing-icp",
      async generate(request: ModelRequest) {
        const last = request.messages.at(-1);
        if (last?.role === "tool") {
          toolResults.push(String(last.content ?? ""));
          return { text: "El ICP se apoya en el perfil de Agora Rooms.", toolCalls: [], provider: "marketing-icp", model: "marketing-icp" };
        }
        prompts.push(request.system ?? "");
        return {
          text: "",
          toolCalls: [{ id: "call-icp", name: "knowledge.search", args: { query: "Agora Rooms" } }],
          provider: "marketing-icp",
          model: "marketing-icp"
        };
      }
    });
    const routing = await put("seba", "/model-routing", { defaultModel: "marketing-icp" });
    expect(routing.statusCode).toBe(200);
    try {
      const posted = await say("seba", marketing, "@Agustina Definí el ICP de Agora Rooms y dejalo como pieza en la mesa.");
      expect(posted.statusCode).toBe(201);
      await triggerOf(rt).pollOnce();
      await rt.queue.drain();

      expect(prompts.length).toBeGreaterThan(0);
      const prompt = prompts[0]!;
      expect(prompt).toContain("## Empresa");
      expect(prompt).toContain(PROFILE_NAME);
      expect(prompt).toContain(PROFILE_SUMMARY);

      expect(toolResults.length).toBeGreaterThan(0);
      const parsed = JSON.parse(toolResults[0]!) as { ok: boolean; data: { results: Array<{ title: string; snippet: string }> } };
      expect(parsed.ok).toBe(true);
      const hits = parsed.data.results;
      expect(hits.some((hit) => hit.title === "Empresa: Agora Rooms" && hit.snippet.includes("oficina agéntica"))).toBe(true);

      // Ahora la sala suma documentos propios: la búsqueda mezcla perfil, documentos de la empresa y del agente.
      const withOwn = await put("seba", `/rooms/${marketing}/agents/${agustina.id}/config`, {
        knowledge: [{
          title: "Ofertas y catálogo",
          kind: "text",
          content: "Agora Rooms vende licencias por equipo: plan Equipo a 49 USD por persona al mes y plan Empresa a medida."
        }]
      });
      expect(withOwn.statusCode).toBe(200);
      const doc = await post("seba", "/org-documents", {
        title: "Precios de Agora Rooms",
        body: "Agora Rooms cobra por persona y por sala; las salas adicionales tienen descuento anual."
      });
      expect(doc.statusCode).toBe(201);

      const loaded = await loadAgentConfig(t.db, t.seed.orgId, marketing, agustina.id, "marketing-icp");
      if (!loaded) throw new Error("No cargó la configuración de Agustina.");
      const search = await executeTool(rt, {
        toolId: "knowledge.search", args: { query: "Agora Rooms" }, actor: t.actor("seba"),
        roomId: marketing, agentConfig: loaded.config as unknown as Record<string, unknown> & { toolIds: string[] }
      });
      if (!search.ok) throw new Error(search.error.message);
      const titles = (search.data as { results: Array<{ title: string }> }).results.map((hit) => hit.title);
      expect(titles).toContain("Empresa: Agora Rooms");
      expect(titles).toContain("Precios de Agora Rooms");
      expect(titles).toContain("Ofertas y catálogo");
    } finally {
      await put("seba", "/model-routing", {});
    }
  });
});
