import { describe, expect, it } from "vitest";
import { assertCatalog, CONNECTOR_CATALOG, connectorState } from "../src/modules/vault/connectors.ts";

describe("catálogo de conectores", () => {
  it("usa nombres de bóveda únicos y marca conectado sólo si hay una credencial", () => {
    expect(() => assertCatalog()).not.toThrow();
    expect(CONNECTOR_CATALOG.map((item) => item.id)).toContain("github");
    expect(connectorState(0)).toBe("sin-conectar");
    expect(connectorState(1)).toBe("conectado");
    const groups = CONNECTOR_CATALOG.map((item) => item.group);
    expect(new Set(groups).size).toBeGreaterThan(1);
  });
});
