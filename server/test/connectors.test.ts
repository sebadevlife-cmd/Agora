import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool } from "../src/modules/tools/service.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let rt: Runtime;

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
});

afterAll(() => t.close());

describe("tools de conectores", () => {
  it("connector.list lista los conectores conocidos y sus campos", async () => {
    const room = t.seed.rooms.forma!;
    const result = await executeTool(rt, {
      toolId: "connector.list",
      args: {},
      actor: t.actor("nico"),
      roomId: room
    });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) {
      const data = result.data as {
        connectors: Array<{
          id: string;
          fields: Array<{ name: string; label: string; saved: boolean }>;
        }>;
      };
      const ids = data.connectors.map((c) => c.id);
      expect(ids).toContain("github");
      expect(ids).toContain("n8n");
      for (const connector of data.connectors) {
        expect(Array.isArray(connector.fields)).toBe(true);
        for (const field of connector.fields) {
          expect(typeof field.name).toBe("string");
          expect(typeof field.label).toBe("string");
          expect(typeof field.saved).toBe("boolean");
        }
      }
    }
  });

  it("connector.create requiere un input válido", async () => {
    const room = t.seed.rooms.forma!;
    const result = await executeTool(rt, {
      toolId: "connector.create",
      args: {},
      actor: t.actor("nico"),
      roomId: room
    });
    expect(result.ok).toBe(false);
  });
});
