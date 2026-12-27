import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool, type ToolResult } from "../src/modules/tools/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let seba: RuntimeClient;
let mkt: string;

const run = (toolId: string, args: Record<string, unknown>) =>
  executeTool(runtimeOf(t.app.agora), { toolId, args, actor: t.actor("seba"), roomId: mkt });

const data = (result: ToolResult): any => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

const setSecret = async (name: string, value: string) => {
  const res = await seba.put(`/secrets/${name}`, { value });
  expect(res.statusCode, res.body).toBeLessThan(300);
};

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Stubbea fetch y devuelve la lista de llamadas para inspeccionarlas después. */
const stubFetch = (reply: unknown) => {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as unknown as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body
    });
    return { ok: true, status: 200, json: async () => reply } as unknown as Response;
  });
  return calls;
};

const BASE = "https://ads.example.com/v1";

beforeAll(async () => {
  t = await createTestContext();
  seba = client(t.app, await t.login("seba"));
  mkt = t.seed.rooms.marketing!;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await t.close();
});

describe("conector openai_ads", () => {
  it("sin credencial, request y send_conversion frenan con el Error de Conectores", async () => {
    await expect(run("openai_ads.request", { path: "/ads/campaigns" })).rejects.toThrow(
      "Falta la credencial openai_ads.credentials en Conectores."
    );
    await expect(run("openai_ads.send_conversion", { payload: { event: "purchase" } })).rejects.toThrow(
      "Falta la credencial openai_ads.credentials en Conectores."
    );
  });

  it("request hace GET con Bearer a baseUrl + path y devuelve la respuesta", async () => {
    await setSecret("openai_ads.credentials", JSON.stringify({ apiKey: "sk-test", baseUrl: `${BASE}/` }));
    const calls = stubFetch({ campaigns: [{ id: "cmp_1" }] });
    const result = data(await run("openai_ads.request", { path: "ads/campaigns" }));
    expect(result).toEqual({ campaigns: [{ id: "cmp_1" }] });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/ads/campaigns`, method: "GET" });
    expect(calls[0]!.headers.Authorization).toBe("Bearer sk-test");
    vi.unstubAllGlobals();
  });

  it("send_conversion hace POST del payload a /ads/conversions por defecto", async () => {
    const calls = stubFetch({ accepted: true });
    const result = data(await run("openai_ads.send_conversion", { payload: { event: "purchase", value: 120 } }));
    expect(result).toEqual({ accepted: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: `${BASE}/ads/conversions`,
      method: "POST",
      body: { event: "purchase", value: 120 }
    });
    expect(calls[0]!.headers["Content-Type"]).toBe("application/json");
    vi.unstubAllGlobals();
  });

  it("si la API responde error, el mensaje incluye el status", async () => {
    vi.stubGlobal(
      "fetch",
      async () => ({ ok: false, status: 401, json: async () => ({ error: "invalid key" }) }) as unknown as Response
    );
    await expect(run("openai_ads.request", { path: "/ads/accounts" })).rejects.toThrow("OpenAI Ads devolvió 401");
    vi.unstubAllGlobals();
  });
});
