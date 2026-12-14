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

const firstAgent = () => Object.keys(t.seed.agents)[0]!;

describe("tools de bloques de UI", () => {
  it("chat.card publica una tarjeta con botones", async () => {
    const room = t.seed.rooms.forma!;
    const result = await executeTool(rt, {
      toolId: "chat.card",
      args: { title: "Aprobar", text: "¿Continuar?", buttons: [{ id: "approve:abc", label: "Aprobar" }] },
      actor: t.actor("nico"),
      roomId: room
    });
    expect(result).toMatchObject({ ok: true });
    const rows = await t.db.query<{ text: string }>(
      "SELECT text FROM message WHERE room_id = $1 ORDER BY seq DESC LIMIT 1", [room]);
    expect(rows[0]?.text).toContain("⟦card⟧");
    expect(rows[0]?.text).toContain("approve:abc");
  });

  it("chat.suggestions publica chips", async () => {
    const room = t.seed.rooms.forma!;
    const result = await executeTool(rt, {
      toolId: "chat.suggestions",
      args: { options: ["Sí", "No"] },
      actor: t.actor("nico"),
      roomId: room
    });
    expect(result).toMatchObject({ ok: true });
    const rows = await t.db.query<{ text: string }>(
      "SELECT text FROM message WHERE room_id = $1 ORDER BY seq DESC LIMIT 1", [room]);
    expect(rows[0]?.text).toContain("⟦suggestions⟧");
    expect(rows[0]?.text).toContain('"Sí"');
  });

  it("vault.request_secret publica el campo del secreto", async () => {
    const room = t.seed.rooms.forma!;
    const result = await executeTool(rt, {
      toolId: "vault.request_secret",
      args: { name: "ssh.ised_agent", label: "Clave SSH de ISED" },
      actor: t.actor("nico"),
      roomId: room
    });
    expect(result).toMatchObject({ ok: true });
    const rows = await t.db.query<{ text: string }>(
      "SELECT text FROM message WHERE room_id = $1 ORDER BY seq DESC LIMIT 1", [room]);
    expect(rows[0]?.text).toContain("⟦secret⟧");
    expect(rows[0]?.text).toContain("ssh.ised_agent");
  });

  it("vault.request_secret rechaza nombres inválidos", async () => {
    const room = t.seed.rooms.forma!;
    const result = await executeTool(rt, {
      toolId: "vault.request_secret",
      args: { name: "NO válido" },
      actor: t.actor("nico"),
      roomId: room
    });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_secret_name" } });
  });
});
