import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { triggerOf } from "../src/modules/agents/module.ts";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { layerFor, routingSchema, selectChain, taskTypeFor } from "../src/modules/llm/routing.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const base = { envDefault: "rules", taskType: "general" as const };

describe("capas de modelo (rápida/frontera)", () => {
  it("sin capas configuradas el ruteo queda igual que antes", () => {
    const routing = routingSchema.parse({});
    expect(selectChain(routing, base)).toMatchObject({ refs: ["rules"], source: "env" });
    expect(selectChain(routing, { ...base, layer: "fast" })).toMatchObject({ refs: ["rules"], source: "env" });
  });

  it("elige la capa según la tarea y expande perfiles", () => {
    expect(layerFor("technical")).toBe("frontier");
    expect(layerFor("analysis")).toBe("frontier");
    expect(layerFor("creative")).toBe("frontier");
    expect(layerFor("general")).toBe("fast");
    expect(layerFor("summarization")).toBe("fast");
    expect(layerFor("voice")).toBe("fast");
    expect(layerFor("technical", { closing: true })).toBe("fast");
    expect(layerFor("general", { vision: true })).toBe("frontier");

    const routing = routingSchema.parse({
      layers: { fast: "rapida-ligera", frontier: "capa-frontera" },
      profiles: { "rapida-ligera": { primary: "fast-1", fallbacks: ["fast-2"] } }
    });
    const fast = selectChain(routing, { ...base, layer: layerFor("general") });
    expect(fast).toMatchObject({ source: "layer", refs: ["fast-1", "fast-2"], profile: { primary: "fast-1" } });
    const frontier = selectChain(routing, { ...base, taskType: "technical", layer: layerFor("technical") });
    expect(frontier).toMatchObject({ source: "layer", refs: ["capa-frontera"] });
    const closing = selectChain(routing, { ...base, taskType: "technical", layer: layerFor("technical", { closing: true }) });
    expect(closing.refs).toEqual(["fast-1", "fast-2"]);
  });

  it("respeta la precedencia: paso > agente > configuración > capa", () => {
    const routing = routingSchema.parse({
      layers: { fast: "fast-1", frontier: "frontier-1" },
      agents: { [AGENT_ID]: { technical: "agent-model" } }
    });
    expect(selectChain(routing, { ...base, layer: "fast", stepModel: "step-model" })).toMatchObject({ source: "step", refs: ["step-model"] });
    expect(selectChain(routing, { ...base, layer: "fast", agentId: AGENT_ID, taskType: "technical" }))
      .toMatchObject({ source: "agent", refs: ["agent-model"] });
    expect(selectChain(routing, { ...base, layer: "fast", configModel: "config-model", configModelInherited: false }))
      .toMatchObject({ source: "config", refs: ["config-model"] });
    expect(selectChain(routing, { ...base, layer: "fast", configModel: "config-model", configModelInherited: true }))
      .toMatchObject({ source: "layer", refs: ["fast-1"] });
    expect(routing.layers).toEqual({ fast: "fast-1", frontier: "frontier-1" });
  });

  it("rechaza capas inválidas al guardar el ruteo", () => {
    expect(routingSchema.safeParse({ layers: { medium: "x" } }).success).toBe(false);
    expect(routingSchema.safeParse({ layers: { fast: "" } }).success).toBe(false);
  });

  it("clasifica los pedidos de Transfer en la capa esperada", () => {
    const technical = { role: "Tecnología", department: "Tecnología" };
    const creative = { role: "Dirección de arte", department: "Marketing" };
    expect(layerFor(taskTypeFor(technical))).toBe("frontier");
    expect(layerFor(taskTypeFor(creative))).toBe("frontier");
  });
});

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let web: string;
let teo: string;
let seq = 0;

async function say(text: string) {
  const res = await seba.post(`/rooms/${web}/messages`, { text }, { "idempotency-key": `layers-${++seq}` });
  expect(res.statusCode).toBe(201);
  await triggerOf(rt).pollOnce();
  await rt.queue.drain();
}

async function lastJob() {
  const [job] = await t.db.query<{ status: string; result: any }>(
    "SELECT status, result FROM job WHERE kind = 'agent.reply' ORDER BY created_at DESC LIMIT 1"
  );
  return job!;
}

describe("capas en el runtime", () => {
  beforeAll(async () => {
    t = await createTestContext();
    rt = runtimeOf(t.app.agora);
    seba = client(t.app, await t.login("seba"));
    web = t.seed.rooms.web!;
    teo = t.seed.agents.teo!;
    await triggerOf(rt).pollOnce();
    for (const [id, model] of [["capa-rapida", "rapida-1"], ["capa-frontera", "frontera-1"]] as const) {
      registerModelProvider({
        id, external: false, available: () => true, defaultModel: () => model,
        async generate() {
          return {
            provider: id, model, usage: { inputTokens: 5, outputTokens: 2 },
            text: `Respuesta de ${id}.`, toolCalls: []
          };
        }
      });
    }
  });

  afterAll(() => t.close());

  it("guarda las capas por API y las aplica según la tarea del agente", async () => {
    const saved = await seba.put("/model-routing", { layers: { fast: "capa-rapida", frontier: "capa-frontera" } });
    expect(saved.statusCode).toBe(200);
    expect((await seba.get("/model-routing")).json().config.layers).toEqual({ fast: "capa-rapida", frontier: "capa-frontera" });

    await say("Teo, ¿cómo organizarías el código?");
    expect(await lastJob()).toMatchObject({
      status: "succeeded",
      result: { provider: "capa-frontera", model: "frontera-1", text: "Respuesta de capa-frontera." }
    });

    await t.db.query("UPDATE agent SET role='Escriba', department='' WHERE id=$1", [teo]);
    await say("Teo, resumí lo charlado");
    expect(await lastJob()).toMatchObject({
      status: "succeeded",
      result: { provider: "capa-rapida", model: "rapida-1", text: "Respuesta de capa-rapida." }
    });
  });
});
