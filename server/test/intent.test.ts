import { describe, expect, it } from "vitest";
import { followUpMinutes, isAffirmation, isCorrection, proposedRule, readObjective } from "../src/modules/agents/intent.ts";

describe("intención de la conversación", () => {
  it("reconoce un objetivo autónomo y no una pregunta suelta", () => {
    expect(readObjective("APORTEN SUS IDEAS Y LLENENLO UDS")).toMatch(/LLENENLO/);
    expect(readObjective("El objetivo es cerrar el plan editorial hoy")).toMatch(/objetivo/);
    expect(readObjective("¿Qué te parece el plan?")).toBeNull();
    expect(readObjective("cuál es el objetivo de la campaña?")).toBeNull();
  });

  it("acerca el seguimiento cuando hay un plazo", () => {
    expect(followUpMinutes("llenenlo ustedes")).toBe(25);
    expect(followUpMinutes("cierrenlo hoy")).toBe(40);
    expect(followUpMinutes("en 10 minutos")).toBe(10);
    expect(followUpMinutes("en 2 horas")).toBe(60);
  });

  it("separa una corrección de un sí para guardar la regla", () => {
    expect(isCorrection("no estoy de acuerdo, es mejor un tono más exótico")).toBe(true);
    expect(isCorrection("APORTEN SUS IDEAS Y LLENENLO UDS")).toBe(false);
    expect(isAffirmation("Sí.")).toBe(true);
    expect(isAffirmation("sí, pero cambialo")).toBe(false);
    expect(proposedRule("no")).toBeNull();
    expect(proposedRule("no estoy de acuerdo, es mejor un tono más exótico")?.length).toBeGreaterThan(12);
  });
});
