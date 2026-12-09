import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerJobHandler } from "../src/modules/jobs/queue.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { capabilitiesFor, capabilityMatch, registerToolCapabilities } from "../src/modules/permissions/capabilities.ts";
import { auditCsv, evaluateGrants, type SubjectContext } from "../src/modules/permissions/service.ts";
import * as rooms from "../src/modules/rooms/service.ts";
import { registerTool } from "../src/modules/tools/registry.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

const launched: string[] = [];

registerTool({
  id: "permtest.note",
  name: "Anotar en el CRM de prueba",
  description: "Escribe una nota (tool de prueba).",
  category: "test",
  risk: "write",
  defaultEnabled: true,
  input: z.object({ text: z.string() }),
  async handler(input) {
    return { data: { noted: input.text }, summary: "Anotado." };
  }
});

registerTool({
  id: "permtest.launch",
  name: "Lanzar campaña de prueba",
  description: "Publica una campaña (tool de prueba).",
  category: "test",
  risk: "publish",
  defaultEnabled: true,
  input: z.object({ text: z.string() }),
  async handler(input) {
    launched.push(input.text);
    return { data: { launched: input.text }, summary: "Lanzada." };
  }
});
registerToolCapabilities("permtest.launch", ["ads.publish"]);

registerJobHandler("permtest.launch_job", {
  run: (ctx) => executeTool(ctx.runtime, {
    toolId: "permtest.launch", args: ctx.job.payload.args, actor: ctx.createdBy!, roomId: ctx.job.room_id!, job: ctx, stepKey: "launch"
  })
});

const row = (subject_type: string, subject_id: string, capability: string, effect: "allow" | "deny", room_id: string | null = null) =>
  ({ id: `${subject_type}:${subject_id}:${capability}:${effect}`, room_id, subject_type, subject_id, capability, effect, created_at: new Date() }) as never;

describe("matriz de capacidades (unidad)", () => {
  const ctx: SubjectContext = {
    orgId: "o", roomId: "r1", principal: { type: "agent", id: "teo" }, roomRole: "agent", orgRole: null, approverRoles: []
  };

  it("sin reglas permite; gana la regla más específica; a igual especificidad, deny", () => {
    expect(evaluateGrants([], ctx, "crm.write").allowed).toBe(true);
    expect(evaluateGrants([row("any", "*", "*", "deny")], ctx, "crm.write").allowed).toBe(false);
    expect(evaluateGrants([row("any", "*", "*", "deny"), row("agent", "teo", "crm.write", "allow")], ctx, "crm.write").allowed).toBe(true);
    expect(evaluateGrants([row("room_role", "agent", "crm.*", "allow"), row("room_role", "agent", "crm.*", "deny")], ctx, "crm.write").allowed).toBe(false);
    expect(evaluateGrants([row("room_role", "agent", "crm.*", "deny"), row("room_role", "agent", "crm.write", "allow")], ctx, "crm.write").allowed).toBe(true);
    // La regla de la sala pisa a la de toda la organización para el mismo sujeto.
    expect(evaluateGrants([row("agent", "teo", "crm.write", "allow"), row("agent", "teo", "crm.write", "deny", "r1")], ctx, "crm.write").allowed).toBe(false);
    expect(evaluateGrants([row("user", "teo", "crm.write", "deny")], ctx, "crm.write").allowed).toBe(true);
  });

  it("deriva capacidades por dominio, riesgo, patrones sensibles y declaración del pack", () => {
    expect(capabilitiesFor({ id: "permtest.note", risk: "write" })).toEqual(["permtest.write"]);
    expect(capabilitiesFor({ id: "permtest.launch", risk: "publish" })).toEqual(["permtest.publish", "ads.publish"]);
    expect(capabilitiesFor({ id: "gmail.send", risk: "external" })).toContain("email.send");
    expect(capabilityMatch("crm.*", "crm.write")).toBe(1);
    expect(capabilityMatch("crm.*", "crmx.write")).toBe(-1);
  });

  it("el CSV de auditoría neutraliza fórmulas", () => {
    const csv = auditCsv([{
      id: "1", createdAt: "2026-11-28T00:00:00.000Z", roomId: null, roomName: "=HYPERLINK(\"x\")", actor: { type: "human", id: "u" }, actorName: "Seba, la jefa",
      toolId: "t", status: "ok", errorCode: null, argsHash: "h", artifactId: null, revisionId: null, jobId: null, stepKey: null
    }]);
    expect(csv.startsWith("\uFEFFfecha,sala,")).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain(`"Seba, la jefa"`);
  });
});

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let julia: RuntimeClient;
let vale: RuntimeClient;
let producto: string;

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  julia = client(t.app, await t.login("julia"));
  vale = client(t.app, await t.login("vale"));
  producto = t.seed.rooms.producto!;
  await rooms.addMembers(t.db, t.actor("seba"), producto, [{ type: "human", id: t.seed.users.vale!, role: "editor" }]);
});
afterAll(() => t.close());

describe("GET/PUT /permissions y la compuerta de tools", () => {
  it("sólo la administración ve o cambia la matriz", async () => {
    expect((await julia.get("/permissions")).statusCode).toBe(403);
    expect((await julia.put("/permissions", { grants: [] })).statusCode).toBe(403);
    const matrix = (await seba.get("/permissions")).json().permissions;
    expect(matrix.capabilities.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(["permtest.write", "ads.publish", "crm.write"]));
    expect(matrix.tools.find((tool: { id: string }) => tool.id === "permtest.launch").capabilities).toEqual(["permtest.publish", "ads.publish"]);
    expect((await seba.put("/permissions", { grants: [{ subjectType: "any", capability: "NO VALE", effect: "deny" }] })).statusCode).toBe(400);
  });

  it("deny bloquea la tool (auditado) y un allow más específico la habilita", async () => {
    const run = () => executeTool(rt, { toolId: "permtest.note", args: { text: "Llamar el lunes" }, actor: t.actor("teo"), roomId: producto });
    expect(await run()).toMatchObject({ ok: true });

    const denied = await seba.put("/permissions", { grants: [{ subjectType: "room_role", subjectId: "agent", capability: "permtest.*", effect: "deny" }] });
    expect(denied.statusCode).toBe(200);
    expect(denied.json().permissions.grants).toHaveLength(1);
    expect(await run()).toMatchObject({ ok: false, error: { code: "capability_denied" } });

    const check = (await seba.post("/permissions/check", { principal: { type: "agent", id: t.seed.agents.teo }, roomId: producto, toolId: "permtest.note" })).json();
    expect(check).toMatchObject({ allowed: false, results: [{ capability: "permtest.write", allowed: false, rule: { subjectType: "room_role", effect: "deny" } }] });
    const human = (await seba.post("/permissions/check", { principal: { type: "human", id: t.seed.users.julia }, roomId: producto, capability: "permtest.write" })).json();
    expect(human.allowed).toBe(true);

    await seba.put("/permissions", { grants: [
      { subjectType: "room_role", subjectId: "agent", capability: "permtest.*", effect: "deny" },
      { subjectType: "agent", subjectId: t.seed.agents.teo, capability: "permtest.write", effect: "allow" }
    ] });
    expect(await run()).toMatchObject({ ok: true });

    // Restricción de sala para la misma persona: pisa la regla de toda la organización.
    await seba.put("/permissions", { grants: [
      { subjectType: "agent", subjectId: t.seed.agents.teo, capability: "permtest.write", effect: "allow" },
      { roomId: producto, subjectType: "agent", subjectId: t.seed.agents.teo, capability: "permtest.write", effect: "deny" }
    ] });
    expect(await run()).toMatchObject({ ok: false, error: { code: "capability_denied" } });
    await seba.put("/permissions", { grants: [] });
    expect(await run()).toMatchObject({ ok: true });
  });

  it("aprobación N de M con rol requerido", async () => {
    const put = await seba.put("/permissions", {
      approverRoles: [{ userId: t.seed.users.seba, role: "lanzamientos" }, { userId: t.seed.users.julia, role: "lanzamientos" }],
      approvalPolicies: [{ target: "ads.publish", approverRole: "lanzamientos", minApprovals: 2 }]
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().permissions.approvalPolicies).toEqual([{ target: "ads.publish", requireApproval: true, approverRole: "lanzamientos", minApprovals: 2 }]);

    const { job } = await rt.queue.enqueue({
      orgId: t.seed.orgId, kind: "permtest.launch_job", idempotencyKey: "launch-1", roomId: producto,
      payload: { args: { text: "Black Friday" } }, createdBy: { type: "agent", id: t.seed.agents.teo! }
    });
    await rt.queue.drain();
    expect((await rt.queue.get(job.id))!.status).toBe("waiting");
    const [approval] = (await julia.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    expect(approval.toolId).toBe("permtest.launch");

    const byVale = await vale.post(`/rooms/${producto}/approvals/${approval.id}/approve`);
    expect(byVale.statusCode).toBe(403);

    const first = await julia.post(`/rooms/${producto}/approvals/${approval.id}/approve`, { comment: "Por mí sí" });
    expect(first.statusCode).toBe(200);
    expect(first.json().approval.status).toBe("pending");
    // Votar dos veces no cuenta doble.
    expect((await julia.post(`/rooms/${producto}/approvals/${approval.id}/approve`)).json().approval.status).toBe("pending");
    const votes = (await julia.get(`/rooms/${producto}/approvals/${approval.id}/votes`)).json();
    expect(votes.votes).toHaveLength(1);
    expect(votes.policy).toMatchObject({ minApprovals: 2, approverRole: "lanzamientos" });
    expect(await rt.queue.drain()).toBe(0);
    expect(launched).toEqual([]);

    const second = await seba.post(`/rooms/${producto}/approvals/${approval.id}/approve`);
    expect(second.json().approval.status).toBe("approved");
    expect(await rt.queue.drain()).toBe(1);
    expect((await rt.queue.get(job.id))!.status).toBe("succeeded");
    expect(launched).toEqual(["Black Friday"]);

    const [event] = await t.db.query<{ payload: { approvals: number; required: number } }>(
      "SELECT payload FROM event_outbox WHERE type = 'tool.approval_vote_recorded' AND room_id = $1", [producto]
    );
    expect(event!.payload).toMatchObject({ approvals: 1, required: 2 });
  });

  it("un rechazo de quien tiene el rol decide en el acto", async () => {
    const { job } = await rt.queue.enqueue({
      orgId: t.seed.orgId, kind: "permtest.launch_job", idempotencyKey: "launch-2", roomId: producto,
      payload: { args: { text: "Apurada" } }, createdBy: { type: "agent", id: t.seed.agents.teo! }
    });
    await rt.queue.drain();
    const [approval] = (await seba.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    expect((await julia.post(`/rooms/${producto}/approvals/${approval.id}/reject`, { reason: "No" })).json().approval.status).toBe("rejected");
    await rt.queue.drain();
    expect((await rt.queue.get(job.id))!.result).toMatchObject({ ok: false, error: { code: "approval_rejected" } });
    expect(launched).toEqual(["Black Friday"]);
  });
});

describe("GET /audit", () => {
  it("filtra y exporta CSV; sólo administración", async () => {
    expect((await julia.get("/audit")).statusCode).toBe(403);
    const all = (await seba.get("/audit?toolId=permtest&limit=500")).json();
    expect(all.entries.length).toBeGreaterThanOrEqual(5);
    expect(all.entries.every((e: { toolId: string }) => e.toolId.startsWith("permtest."))).toBe(true);
    expect(all.entries[0]).toMatchObject({ roomName: "Producto", actorName: expect.any(String) });

    const denied = (await seba.get(`/audit?status=denied&toolId=permtest.note&actorId=${t.seed.agents.teo}`)).json().entries;
    expect(denied.length).toBe(2);
    expect(denied.every((e: { errorCode: string }) => e.errorCode === "capability_denied")).toBe(true);

    const paged = (await seba.get("/audit?toolId=permtest&limit=2")).json();
    expect(paged.entries).toHaveLength(2);
    expect(paged.nextCursor).toBeTruthy();

    const csv = await seba.get("/audit?toolId=permtest.note&format=csv");
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.headers["content-disposition"]).toMatch(/auditoria-\d{4}-\d{2}-\d{2}\.csv/);
    expect(csv.body.startsWith("\uFEFF")).toBe(true);
    const lines = csv.body.trim().split("\r\n");
    expect(lines[0]).toBe("fecha,sala,sala_id,actor_tipo,actor,actor_id,herramienta,estado,codigo_error,hash_args,pieza_id,revision_id,trabajo_id,paso");
    expect(lines.slice(1).some((line) => line.includes("capability_denied"))).toBe(true);

    const otherOrg = client(t.app, await t.login("ana"));
    expect((await otherOrg.get("/audit?toolId=permtest")).json().entries).toEqual([]);
  });
});
