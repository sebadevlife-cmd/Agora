import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { one } from "../src/lib/db.ts";
import { migrate } from "../src/lib/migrate.ts";
import { logGovernance } from "../src/modules/workflows/star-flows.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

const migration = "1640_a2ui_governance_log.sql";

describe("A2UI governance ledger migration", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx?.close();
  });

  async function addAuditEntry(summary: string) {
    const { id: roomId } = await one(ctx.db.query<{ id: string }>(
      "SELECT id FROM room WHERE org_id = $1 ORDER BY id LIMIT 1", [ctx.seed.orgId]
    ));
    await logGovernance(ctx.db, {
      orgId: ctx.seed.orgId,
      roomId,
      kind: "a2ui_proposed",
      workflowKey: "migration-test",
      actor: { type: "system", id: null },
      summary
    });
    return one(ctx.db.query<{ id: string; status: string; masked_kinds: unknown }>(
      "SELECT id, status, masked_kinds FROM a2ui_governance_log WHERE room_id = $1 AND summary = $2",
      [roomId, summary]
    ));
  }

  it("creates the ledger, foreign keys and room index on a fresh install", async () => {
    const { name } = await one(ctx.db.query<{ name: string }>(
      "SELECT name FROM schema_migrations WHERE name = $1", [migration]
    ));
    expect(name).toBe(migration);
    expect(await addAuditEntry("fresh database")).toMatchObject({ status: "ok", masked_kinds: {} });
    const indexes = await ctx.db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'a2ui_governance_log'"
    );
    expect(indexes.map(({ indexname }) => indexname)).toContain("a2ui_gov_room_idx");
    const keys = await ctx.db.query<{ constraint_name: string; delete_rule: string }>(
      `SELECT constraint_name, delete_rule FROM information_schema.referential_constraints
       WHERE constraint_schema = 'public' AND constraint_name IN
         ('a2ui_governance_log_org_id_fkey', 'a2ui_governance_log_room_id_fkey')`
    );
    expect(keys).toHaveLength(2);
    expect(keys.every(({ delete_rule }) => delete_rule === "CASCADE")).toBe(true);
  });

  it("adopts an already populated ledger without replacing the table or losing rows", async () => {
    const entry = await addAuditEntry("existing production-style ledger");
    const oid = () => one(ctx.db.query<{ oid: string }>(
      "SELECT 'public.a2ui_governance_log'::regclass::oid::text AS oid"
    ));
    const originalTable = await oid();

    // Simulate the legacy state in this synthetic database: the ledger exists,
    // but no migration has recorded it. Never alter any other migration entry.
    await ctx.db.query("DELETE FROM schema_migrations WHERE name = $1", [migration]);

    expect((await migrate(ctx.db)).applied).toEqual([migration]);
    expect(await oid()).toEqual(originalTable);
    expect(await one(ctx.db.query<{ id: string }>(
      "SELECT id FROM a2ui_governance_log WHERE id = $1", [entry.id]
    ))).toEqual({ id: entry.id });
    expect((await migrate(ctx.db)).applied).toEqual([]);
  });
});
