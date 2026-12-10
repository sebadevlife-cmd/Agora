import { describe, expect, it } from "vitest";
import { pilotTimeout, SUBQ_PILOT_TIMEOUT_MS } from "../src/modules/llm/gateway.ts";

describe("espera de Savant antes de Gemini", () => {
  it("da 300 s a SubQ y no toca el timeout de los demás proveedores", () => {
    expect(SUBQ_PILOT_TIMEOUT_MS).toBe(300_000);
    expect(pilotTimeout({ kind: "subq" })).toBe(300_000);
    expect(pilotTimeout({ kind: "gemini" })).toBeUndefined();
    expect(pilotTimeout({ kind: "openai" })).toBeUndefined();
  });
});
