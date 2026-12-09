import { describe, expect, it } from "vitest";
import { Pseudonymizer } from "../src/modules/agents/pii.ts";

describe("seudonimización reversible", () => {
  it("reemplaza email, teléfono, IBAN, DNI, NIE y CIF por tokens estables y los restaura", () => {
    const pii = new Pseudonymizer();
    const text = "Escribile a ana.garcia@example.com o llamala al +34 612 345 678. " +
      "IBAN ES91 2100 0418 4502 0005 1332, DNI 12345678Z, NIE X1234567L, CIF B12345678. " +
      "Repito: ana.garcia@example.com.";
    const masked = pii.pseudonymize(text);
    for (const value of ["ana.garcia@example.com", "612 345 678", "ES91 2100", "12345678Z", "X1234567L", "B12345678"]) {
      expect(masked).not.toContain(value);
    }
    expect(masked).toContain("⟦EMAIL_1⟧");
    expect(masked.match(/⟦EMAIL_1⟧/g)).toHaveLength(2);
    expect(masked).toContain("⟦TELEFONO_1⟧");
    expect(masked).toContain("⟦IBAN_1⟧");
    expect(masked).toContain("⟦DNI_1⟧");
    expect(masked).toContain("⟦NIE_1⟧");
    expect(masked).toContain("⟦CIF_1⟧");
    expect(pii.restore(masked)).toBe(text);
  });

  it("seudonimiza nombres del contexto (CRM) sin tocar palabras parecidas", () => {
    const pii = new Pseudonymizer({ names: ["María López", "Bruno"] });
    const masked = pii.pseudonymize("María López habló con Bruno sobre Brunolandia.");
    expect(masked).toBe("⟦NOMBRE_1⟧ habló con ⟦NOMBRE_2⟧ sobre Brunolandia.");
    expect(pii.restore(masked)).toBe("María López habló con Bruno sobre Brunolandia.");
  });

  it("recorre objetos (argumentos de tools) en ambos sentidos y deja intactos los tokens desconocidos", () => {
    const pii = new Pseudonymizer();
    const args = { to: "cliente@empresa.es", body: ["Hola", "Tu teléfono 699112233"], n: 3 };
    const masked = pii.pseudonymizeDeep(args);
    expect(JSON.stringify(masked)).not.toContain("cliente@empresa.es");
    expect(JSON.stringify(masked)).not.toContain("699112233");
    expect(masked.n).toBe(3);
    const fromModel = { ...masked, extra: "⟦EMAIL_9⟧" };
    expect(pii.restoreDeep(fromModel)).toEqual({ ...args, extra: "⟦EMAIL_9⟧" });
    expect(pii.size).toBe(2);
  });

  it("no confunde números cortos (fechas, importes) con teléfonos", () => {
    const pii = new Pseudonymizer();
    const text = "El 2026-11-28 pagamos 1.250 euros, pedido 4521.";
    expect(pii.pseudonymize(text)).toBe(text);
  });
});
