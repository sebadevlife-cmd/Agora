import { describe, expect, it } from "vitest";
import { blacklistsConnection, cascadeOrder } from "../src/modules/llm/gateway.ts";

const item = (ref: string, score: number) => ({ candidate: { ref } as never, score });

describe("cascada de modelos", () => {
  it("prueba primero un modelo de cada API y después el resto", () => {
    const ordered = cascadeOrder([
      [item("gemini/a", 9), item("gemini/b", 8), item("gemini/c", 1)],
      [item("local/qwen", 4), item("local/otro", 3)],
      [item("openai/gpt", 7)]
    ]);
    expect(ordered.map((candidate) => candidate.ref)).toEqual([
      "gemini/a", "local/qwen", "openai/gpt", "gemini/b", "gemini/c", "local/otro"
    ]);
  });

  it("la cuota de un modelo no descarta el resto de la conexión", () => {
    expect(blacklistsConnection("provider_quota")).toBe(false);
    expect(blacklistsConnection("rate_limit")).toBe(false);
    expect(blacklistsConnection("auth")).toBe(true);
  });
});
