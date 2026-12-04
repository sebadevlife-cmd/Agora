import { expect, it } from "vitest";
import { createPgliteDb } from "../src/lib/db.ts";
import { migrate } from "../src/lib/migrate.ts";
import { seedDemo } from "../src/seed/demo.ts";

it("una instancia nueva incluye sus salas y agentes con la mesa vacía", async () => {
  const db = await createPgliteDb("memory://");
  try {
    await migrate(db);
    const seed = await seedDemo(db, { password: "clave-sintetica", packs: true });
    expect(seed.created).toBe(true);
    expect(await db.query("SELECT 1 FROM room WHERE slug='marketing'")).toHaveLength(1);
    expect(await db.query("SELECT 1 FROM agent_profile WHERE template_key='aifactory.devops'")).toHaveLength(1);
    expect(await db.query("SELECT id FROM artifact")).toEqual([]);
    expect(await db.query("SELECT id FROM desk_project")).toEqual([]);
    expect(await db.query("SELECT id FROM workflow_run")).toEqual([]);
  } finally { await db.close(); }
});
