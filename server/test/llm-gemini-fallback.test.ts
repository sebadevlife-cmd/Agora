import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { classifyHttpError } from "../src/modules/llm/errors.ts";
import { complete, fallsBackToGemini } from "../src/modules/llm/gateway.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { json, mockServer, type MockServer } from "./llm-mock.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let primary: MockServer;
let gemini: MockServer;
let primaryReply: (res: ServerResponse) => void = (res) => json(res, 503, { error: { message: "down" } });
let geminiReplies: Array<(res: ServerResponse) => void> = [];

const geminiOk = (res: ServerResponse) => json(res, 200, {
  candidates: [{ content: { role: "model", parts: [{ text: "Respuesta desde Gemini." }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 }
});

const ask = () => complete(rt, {
  orgId: t.seed.orgId, refs: ["Primaria/m1"],
  request: { messages: [{ role: "user", content: "Hola, ¿me armás un espacio personal?" }] }
});

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  primary = await mockServer((_req, res) => primaryReply(res));
  gemini = await mockServer((_req, res) => (geminiReplies.shift() ?? geminiOk)(res));
  expect((await seba.post("/model-providers", { kind: "openai_compatible", name: "Primaria", baseUrl: `${primary.url}/v1`, locality: "cloud", apiKey: "sk-p" })).statusCode).toBe(201);
  expect((await seba.post("/model-providers", { kind: "gemini", name: "Gemini", baseUrl: gemini.url, apiKey: "g-key" })).statusCode).toBe(201);
});

afterAll(async () => {
  await Promise.all([primary?.close(), gemini?.close()]);
  await t?.close?.();
});

describe("fallback a Gemini", () => {
  it("el piloto conserva la imagen y pasa de SubQ a Flash Lite si Flash agota la cuota diaria", async () => {
    const previous = rt.env.providerEnv;
    rt.env.providerEnv = { ...previous, SUBQ_ENABLED: "true", SUBQ_API_KEY: "subq-fixture", GOOGLE_API_KEY: "gemini-fixture" };
    const calls: string[] = [];
    const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const { hostname, pathname } = new URL(String(url));
      calls.push(hostname === "api.subq.ai" ? "subq" : pathname);
      if (hostname === "api.subq.ai") return Response.json({ error: { message: "no credits" } }, { status: 402 });
      expect(String(init?.body)).toContain("aW1hZ2Vu");
      if (pathname.includes("gemini-flash-latest:")) return Response.json({ error: {
        message: "You exceeded your current quota", details: [{ retryDelay: "40908s", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }]
      } }, { status: 429 });
      return Response.json({ candidates: [{ content: { parts: [{ text: "Respuesta desde Flash Lite." }] }, finishReason: "STOP" }] });
    });
    try {
      const result = await complete(rt, { orgId: t.seed.orgId, refs: [],
        request: { messages: [{ role: "user", content: [
          { type: "text", text: "¿Qué se ve en la captura?" }, { type: "image", mediaType: "image/png", data: "aW1hZ2Vu" }
        ] }] }
      });
      expect(result.ref).toBe("gemini/gemini-flash-lite-latest");
      expect(result.fallbackFrom).toBe("subq/subq-savant-1.4");
      expect(result.attempts.map(a => a.errorKind ?? "ok")).toEqual(["provider_quota", "provider_quota", "ok"]);
      expect(calls).toEqual(["subq", expect.stringContaining("gemini-flash-latest:"), expect.stringContaining("gemini-flash-lite-latest:")]);
    } finally {
      mock.mockRestore();
      rt.env.providerEnv = previous;
    }
  });
  it.each([
    ["5xx", (res: ServerResponse) => json(res, 503, { error: { message: "down" } })],
    ["cuota agotada", (res: ServerResponse) => json(res, 402, { error: { message: "insufficient_quota" } })],
    ["rate limit", (res: ServerResponse) => json(res, 429, { error: { message: "slow down" } }, { "retry-after": "60" })]
  ])("si la primaria falla por %s, responde Gemini", async (_label, reply) => {
    primaryReply = reply;
    const result = await ask();
    expect(result.provider.kind).toBe("gemini");
    expect(result.response.text).toBe("Respuesta desde Gemini.");
    expect(result.fallbackFrom).toBe("Primaria/m1");
  });

  it("un 429 de Gemini con espera corta se reintenta una vez", async () => {
    primaryReply = (res) => json(res, 503, { error: { message: "down" } });
    geminiReplies = [(res) => json(res, 429, { error: { code: 429, message: "You exceeded your current quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" }] } })];
    const before = gemini.requests.length;
    const result = await ask();
    expect(result.provider.kind).toBe("gemini");
    expect(gemini.requests.length).toBe(before + 2);
  });
});

describe("clasificación de errores que disparan el fallback", () => {
  const scrub = (text: string) => text;
  it("el límite por minuto de Gemini no se informa como cuota agotada", () => {
    const perMinute = classifyHttpError(429, { error: { message: "You exceeded your current quota", details: [{ retryDelay: "20s", violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel" }] }] } }, null, scrub);
    expect(perMinute.kind).toBe("rate_limit");
    const perDay = classifyHttpError(429, { error: { message: "You exceeded your current quota", details: [{ retryDelay: "20s", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }] } }, null, scrub);
    expect(perDay.kind).toBe("provider_quota");
  });

  it("cuota, rate limit, 5xx y timeout caen a Gemini; auth y pedidos inválidos no", () => {
    for (const kind of ["provider_quota", "rate_limit", "unavailable", "timeout"]) expect(fallsBackToGemini(kind)).toBe(true);
    for (const kind of ["auth", "bad_request", "content_filter", undefined]) expect(fallsBackToGemini(kind)).toBe(false);
  });
});
