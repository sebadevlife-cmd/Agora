import { afterEach, expect, it, vi } from "vitest";
import { decide } from "../src/modules/agents/snap.ts";

afterEach(() => vi.unstubAllGlobals());
it("envía sólo las opciones habilitadas y rechaza una elección no ofrecida", async () => {
  const fetcher = vi.fn(async () => Response.json({
    answers: { paso: { type: "choice", choice: "inventario", confidence: 0.95 } }, usage: { input_tokens: 32 }
  }));
  vi.stubGlobal("fetch", fetcher);
  expect(await decide("test", "¿qué apps tenemos?", ["responder", "inventario"])).toMatchObject({ choice: "inventario", tokens: 32 });
  expect(await decide("test", "¿qué apps tenemos?", ["responder", "aclarar"])).toMatchObject({ choice: null });
  expect(fetcher.mock.lastCall).toMatchObject(["https://api.subq.ai/v1/systemone", { redirect: "error" }]);
});
it("mantiene disponible la conversación ante errores de capacidad", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  expect(await decide("test", "hola", ["responder", "aclarar"])).toMatchObject({ choice: null, error: "http_503" });
});
