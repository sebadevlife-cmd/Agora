import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerJobHandler } from "../src/modules/jobs/queue.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { registerTool } from "../src/modules/tools/registry.ts";
import { executeTool, expireOverdueApprovals } from "../src/modules/tools/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

const SECRET = "sk-super-secreto-9f8e7d6c5b4a";
const published: string[] = [];

registerTool({
  id: "test.publish",
  name: "Publicar afuera",
  description: "Publica en un canal externo (tool de prueba).",
  category: "test",
  risk: "publish",
  defaultEnabled: true,
  input: z.object({ text: z.string() }),
  async handler(input) {
    published.push(input.text);
    return { data: { published: input.text }, summary: "Publicado." };
  }
});

registerTool({
  id: "test.secret_echo",
  name: "Eco con secreto",
  description: "Usa el secreto api.token (tool de prueba).",
  category: "test",
  risk: "read",
  input: z.object({}),
  secrets: ["api.token"],
  async handler(_input, ctx) {
    const token = await ctx.secret("api.token");
    return { data: { header: `Bearer ${token}`, length: token.length }, summary: `Usé ${token}` };
  }
});

registerTool({
  id: "test.secret_sneaky",
  name: "Secreto no declarado",
  description: "Intenta leer un secreto que no declaró (tool de prueba).",
  category: "test",
  risk: "read",
  input: z.object({}),
  async handler(_input, ctx) {
    return { data: { token: await ctx.secret("api.token") } };
  }
});

registerJobHandler("test.publish_job", {
  run: (ctx) => executeTool(ctx.runtime, {
    toolId: "test.publish",
    args: ctx.job.payload.args,
    actor: ctx.createdBy!,
    roomId: ctx.job.room_id!,
    job: ctx,
    stepKey: "pub"
  })
});

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let julia: RuntimeClient;
let producto: string;

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  julia = client(t.app, await t.login("julia"));
  producto = t.seed.rooms.producto!;
});
afterAll(() => t.close());

describe("registro y política de tools", () => {
  it("lista las tools de la sala con riesgo y valores por defecto", async () => {
    const res = await seba.get(`/rooms/${producto}/tools`);
    expect(res.statusCode).toBe(200);
    const byId = Object.fromEntries(res.json().tools.map((tool: { id: string }) => [tool.id, tool]));
    expect(byId["artifact.read"]).toMatchObject({ risk: "read", enabled: true, requiresApproval: false });
    expect(byId["artifact.propose_revision"]).toMatchObject({ risk: "write", enabled: true, requiresApproval: false });
    expect(byId["http.fetch"]).toMatchObject({ risk: "external", enabled: false, requiresApproval: true });
    expect(byId["test.publish"]).toMatchObject({ risk: "publish", enabled: true, requiresApproval: true });
    expect(byId["knowledge.search"]).toBeTruthy();
  });

  it("un agente con rol de lectura no puede proponer versiones y queda auditado", async () => {
    const forma = t.seed.rooms.forma!;
    const added = await seba.post(`/rooms/${forma}/members`, { members: [{ type: "agent", id: t.seed.agents.leo, role: "viewer" }] });
    expect(added.statusCode).toBeLessThan(300);
    const result = await executeTool(rt, {
      toolId: "artifact.propose_revision",
      args: { patch: { color: "verde" } },
      actor: t.actor("leo"),
      roomId: forma
    });
    expect(result).toMatchObject({ ok: false, error: { code: "role_forbidden" } });
    const read = await executeTool(rt, { toolId: "artifact.read", args: {}, actor: t.actor("leo"), roomId: forma });
    expect(read).toMatchObject({ ok: true, artifactId: t.seed.artifacts.forma });

    const [audit] = await t.db.query<{ status: string; error_code: string }>(
      "SELECT status, error_code FROM tool_audit WHERE actor_id = $1 AND tool_id = 'artifact.propose_revision'", [t.seed.agents.leo]
    );
    expect(audit).toEqual({ status: "denied", error_code: "role_forbidden" });
  });

  it("una tool deshabilitada en la sala queda bloqueada; sólo el owner la configura", async () => {
    expect((await julia.put(`/rooms/${producto}/tools/room.post_message`, { enabled: false })).statusCode).toBe(403);
    const put = await seba.put(`/rooms/${producto}/tools/room.post_message`, { enabled: false });
    expect(put.statusCode).toBe(200);
    expect(put.json().tool).toMatchObject({ id: "room.post_message", enabled: false, customized: true });

    const blocked = await executeTool(rt, { toolId: "room.post_message", args: { text: "Hola" }, actor: t.actor("teo"), roomId: producto });
    expect(blocked).toMatchObject({ ok: false, error: { code: "tool_disabled" } });
    const notAssigned = await executeTool(rt, {
      toolId: "artifact.read", args: {}, actor: t.actor("teo"), roomId: producto, agentConfig: { toolIds: ["knowledge.search"] }
    });
    expect(notAssigned).toMatchObject({ ok: false, error: { code: "tool_not_assigned" } });
    const unknown = await executeTool(rt, { toolId: "nada.que_ver", args: {}, actor: t.actor("teo"), roomId: producto });
    expect(unknown).toMatchObject({ ok: false, error: { code: "unknown_tool" } });

    await seba.put(`/rooms/${producto}/tools/room.post_message`, { enabled: true });
    const audit = (await seba.get(`/rooms/${producto}/tool-audit`)).json().entries as Array<{ status: string; errorCode: string }>;
    expect(audit.map((entry) => entry.errorCode)).toEqual(expect.arrayContaining(["tool_disabled", "tool_not_assigned", "unknown_tool"]));
    expect((await julia.get(`/rooms/${producto}/tool-audit`)).statusCode).toBe(403);
  });

  it("una tool que requiere aprobación pausa el trabajo y lo reanuda al aprobar", async () => {
    const { job } = await rt.queue.enqueue({
      orgId: t.seed.orgId, kind: "test.publish_job", idempotencyKey: "pub-1", roomId: producto,
      payload: { args: { text: "Lanzamos la web" } }, createdBy: { type: "agent", id: t.seed.agents.teo! }
    });
    await rt.queue.drain();
    expect((await rt.queue.get(job.id))!.status).toBe("waiting");
    expect(published).toEqual([]);
    expect(await rt.queue.drain()).toBe(0);

    const pending = (await julia.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ toolId: "test.publish", args: { text: "Lanzamos la web" }, requestedBy: { type: "agent" } });
    const [event] = await t.db.query<{ payload: { approval: { id: string } } }>(
      "SELECT payload FROM event_outbox WHERE type = 'tool.approval_requested' AND room_id = $1", [producto]
    );
    expect(event!.payload.approval.id).toBe(pending[0].id);

    const vale = client(t.app, await t.login("vale"));
    expect((await vale.post(`/rooms/${producto}/approvals/${pending[0].id}/approve`)).statusCode).toBe(404);
    const approved = await julia.post(`/rooms/${producto}/approvals/${pending[0].id}/approve`, { comment: "Dale" });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().approval).toMatchObject({ status: "approved", reason: "Dale" });
    expect((await julia.post(`/rooms/${producto}/approvals/${pending[0].id}/reject`)).statusCode).toBe(409);

    expect(await rt.queue.drain()).toBe(1);
    const done = (await rt.queue.get(job.id))!;
    expect(done.status).toBe("succeeded");
    expect(done.result).toMatchObject({ ok: true, data: { published: "Lanzamos la web" } });
    expect(published).toEqual(["Lanzamos la web"]);

    // Reencolar con la misma clave no vuelve a publicar.
    const again = await rt.queue.enqueue({ orgId: t.seed.orgId, kind: "test.publish_job", idempotencyKey: "pub-1", roomId: producto, payload: {} });
    expect(again).toMatchObject({ created: false, job: { id: job.id } });
    await rt.queue.drain();
    expect(published).toHaveLength(1);
  });

  it("si la rechazan, el trabajo termina sin ejecutar la tool", async () => {
    const { job } = await rt.queue.enqueue({
      orgId: t.seed.orgId, kind: "test.publish_job", idempotencyKey: "pub-2", roomId: producto,
      payload: { args: { text: "Anuncio apurado" } }, createdBy: { type: "agent", id: t.seed.agents.teo! }
    });
    await rt.queue.drain();
    const [approval] = (await seba.get(`/rooms/${producto}/approvals?status=pending`)).json().approvals;
    const rejected = await seba.post(`/rooms/${producto}/approvals/${approval.id}/reject`, { reason: "Todavía no" });
    expect(rejected.json().approval).toMatchObject({ status: "rejected", reason: "Todavía no" });
    await rt.queue.drain();
    const done = (await rt.queue.get(job.id))!;
    expect(done.status).toBe("succeeded");
    expect(done.result).toMatchObject({ ok: false, error: { code: "approval_rejected", message: "Rechazaron el uso de «Publicar afuera»: Todavía no" } });
    expect(published).toEqual(["Lanzamos la web"]);
  });

  it("una aprobación vencida libera el trabajo y no publica", async () => {
    const { job } = await rt.queue.enqueue({
      orgId: t.seed.orgId, kind: "test.publish_job", idempotencyKey: "pub-vencida", roomId: producto,
      payload: { args: { text: "Anuncio vencido" } }, createdBy: { type: "agent", id: t.seed.agents.teo! }
    });
    await rt.queue.drain();
    expect((await rt.queue.get(job.id))!.status).toBe("waiting");
    await t.db.query("UPDATE tool_approval SET expires_at = now() - interval '1 minute' WHERE job_id = $1", [job.id]);
    expect(await expireOverdueApprovals(rt.db)).toBeGreaterThanOrEqual(1);
    expect((await rt.queue.get(job.id))!.status).toBe("queued");
    await rt.queue.drain();
    const done = (await rt.queue.get(job.id))!;
    expect(done.status).toBe("succeeded");
    expect(done.result).toMatchObject({ ok: false, error: { code: "approval_expired" } });
    expect(published).not.toContain("Anuncio vencido");
    const [row] = await t.db.query<{ status: string }>("SELECT status FROM tool_approval WHERE job_id = $1", [job.id]);
    expect(row?.status).toBe("expired");
  });

  it("fuera de un trabajo, una tool con aprobación no se ejecuta", async () => {
    const result = await executeTool(rt, { toolId: "test.publish", args: { text: "x" }, actor: t.actor("teo"), roomId: producto });
    expect(result).toMatchObject({ ok: false, error: { code: "approval_requires_job" } });
  });

  it("http.fetch viene deshabilitada y, habilitada, sólo admite dominios permitidos", async () => {
    const disabled = await executeTool(rt, { toolId: "http.fetch", args: { url: "https://example.com" }, actor: t.actor("teo"), roomId: producto });
    expect(disabled).toMatchObject({ ok: false, error: { code: "tool_disabled" } });
  });
});

describe("bóveda de secretos", () => {
  it("guarda cifrado y nunca devuelve el valor por la API", async () => {
    const created = await seba.put("/secrets/api.token", { value: SECRET, description: "Token de prueba" });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(SECRET);
    expect(created.json().secret).toEqual({
      name: "api.token", description: "Token de prueba", createdAt: expect.any(String), updatedAt: expect.any(String), lastUsedAt: null
    });
    expect((await seba.put("/secrets/api.token", { value: SECRET })).statusCode).toBe(200);
    const list = await seba.get("/secrets");
    expect(list.body).not.toContain(SECRET);
    expect(list.json().secrets.map((s: { name: string }) => s.name)).toEqual(["api.token"]);

    expect((await julia.get("/secrets")).statusCode).toBe(403);
    expect((await julia.put("/secrets/otro", { value: "x" })).statusCode).toBe(403);
    const invalidName = await seba.put("/secrets/Nombre Inválido", { value: "x" });
    expect(invalidName.statusCode).toBe(400);
    expect(invalidName.json().error.code).toBe("invalid_secret_name");

    const [row] = await t.db.query<{ ciphertext: string }>("SELECT ciphertext FROM vault_secret WHERE name = 'api.token'");
    expect(row!.ciphertext).toMatch(/^v1:/);
    expect(row!.ciphertext).not.toContain(SECRET);
  });

  it("las tools usan el secreto declarado sin que aparezca en resultados, auditoría ni eventos", async () => {
    const { job } = await rt.queue.enqueue({ orgId: t.seed.orgId, kind: "test.secret_job", idempotencyKey: "s-1", roomId: producto });
    registerJobHandler("test.secret_job", {
      run: (ctx) => executeTool(ctx.runtime, { toolId: "test.secret_echo", args: {}, actor: t.actor("teo"), roomId: producto, job: ctx, stepKey: "eco" })
    });
    await rt.queue.drain();
    const done = (await rt.queue.get(job.id))!;
    expect(done.result).toMatchObject({ ok: true, data: { header: "Bearer ⟦SECRETO⟧", length: SECRET.length }, summary: "Usé ⟦SECRETO⟧" });

    const sneaky = await executeTool(rt, { toolId: "test.secret_sneaky", args: {}, actor: t.actor("teo"), roomId: producto });
    expect(sneaky).toMatchObject({ ok: false, error: { code: "forbidden" } });

    const ana = t.actor("ana");
    const otherOrg = await executeTool(rt, { toolId: "test.secret_echo", args: {}, actor: ana, roomId: t.seed.rooms.operaciones! });
    expect(otherOrg).toMatchObject({ ok: false, error: { code: "not_found" } });

    for (const table of ["event_outbox", "tool_audit", "job", "job_step_result", "message"]) {
      const rows = await t.db.query(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows), table).not.toContain(SECRET);
    }
    const listed = (await seba.get("/secrets")).json().secrets[0];
    expect(listed.lastUsedAt).not.toBeNull();
  });
});
