import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { departmentSeed } from "../src/packs/_shared/department.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import "../src/packs/ciberinteligencia/pack.ts";
import { listDecisions, saveBaseline, snapshotRoom } from "../src/packs/ciberinteligencia/service.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { updateRoomTool } from "../src/modules/tools/service.ts";

let t: TestContext;
let app: FastifyInstance;
let cookie: string;
let cti: string;
let tech: string;
let decisionId = "";

const principal = () => t.actor("seba").principal;

async function tool<T = any>(id: string, args: Record<string, unknown>): Promise<T> {
  const result = await executeTool(runtimeOf(app.agora), {
    toolId: id, args, actor: t.actor("seba"), roomId: cti
  });
  if (!result.ok) throw new Error(`${id}: ${result.error.code} ${result.error.message}`);
  return result.data as T;
}

async function approveBaseline() {
  const snapshot = await snapshotRoom(t.db, tech);
  return saveBaseline(t.db, { orgId: t.seed.orgId, roomId: tech, snapshot, by: principal() });
}

async function collect(aviso?: string) {
  return tool("cti.snapshot_permissions", { sala: tech, ...(aviso ? { aviso } : {}) });
}

async function analyze(aviso?: string) {
  const collected = await collect(aviso);
  const masked = await tool("cti.mask", { snapshot: collected.snapshot });
  const correlation = await tool("cti.correlate", {
    targetRoomId: collected.targetRoomId,
    differences: collected.differences,
    masked: masked.masked,
    externalAllowed: masked.externalAllowed,
    ...(aviso ? { aviso } : {}),
    activos: ["Servidor de mantenimiento"],
    periodoDias: 30
  });
  const finding = await tool("cti.persist_finding", {
    targetRoomId: collected.targetRoomId,
    targetRoomName: collected.targetRoomName,
    fingerprint: collected.fingerprint,
    correlation,
    differences: collected.differences
  });
  return { collected, masked, correlation, finding };
}

beforeAll(async () => {
  t = await createTestContext();
  app = t.app;
  cookie = await t.login("seba");
  tech = t.seed.rooms.tecnologia!;
  await departmentSeed("ciberinteligencia")!(t.db, t.seed);
  cti = t.seed.rooms.ciberinteligencia!;
  expect(cti).toBeTruthy();
}, 60_000);

afterAll(async () => {
  await app.close();
  await t.db.close();
});

describe("piloto de Ciberinteligencia", () => {
  it("(a) un permiso ampliado produce una sola tarjeta con la diferencia exacta", async () => {
    await approveBaseline();
    const [member] = await t.db.query<{ principal_id: string }>(
      "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' ORDER BY created_at LIMIT 1",
      [tech]
    );
    const { loadAgentConfig, saveRoomOverrides } = await import("../src/modules/agents/config.ts");
    const config = await loadAgentConfig(t.db, t.seed.orgId, tech, member!.principal_id, "auto");
    await saveRoomOverrides(t.db, tech, member!.principal_id, { toolIds: [...config!.config.toolIds, "ops.server_command"] }, principal());
    await updateRoomTool(t.db, t.actor("seba"), tech, "ops.server_command", { enabled: true, requiresApproval: false });

    const { collected, masked, correlation, finding } = await analyze();
    expect(collected.differences).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId: "ops.server_command", field: "requiresApproval", before: true, after: false, direction: "expanded" })
    ]));
    expect(masked.aliases.length).toBeGreaterThan(0);
    expect(correlation.applicable).toBe(true);
    expect(correlation.affectedAgents.length).toBeGreaterThan(0);
    expect(correlation.control).toMatch(/aprobación|control/i);
    expect(finding.status).toBe("nuevo");

    const proposal = await tool("cti.propose_decision", {
      targetRoomId: collected.targetRoomId,
      targetRoomName: collected.targetRoomName,
      findingArtifactId: finding.artifactId,
      findingKey: finding.findingKey,
      fingerprint: collected.fingerprint,
      correlation,
      differences: collected.differences
    });
    expect(proposal.created).toBe(true);
    decisionId = proposal.decisionId;

    const again = await tool("cti.propose_decision", {
      targetRoomId: collected.targetRoomId,
      targetRoomName: collected.targetRoomName,
      findingArtifactId: finding.artifactId,
      findingKey: finding.findingKey,
      fingerprint: collected.fingerprint,
      correlation,
      differences: collected.differences
    });
    expect(again.created).toBe(false);

    const pending = await listDecisions(t.db, cti, "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.evidence[0]!.label).toContain("ops.server_command");
    const [message] = await t.db.query<{ attachments: any[] }>("SELECT attachments FROM message WHERE id = $1", [proposal.cardMessageId]);
    const card = message!.attachments[0];
    expect(card).toMatchObject({ type: "a2ui.card", surface: "room", kind: "decision" });
    expect(card.difference[0]).toContain("requiresApproval true → false");
    expect(card.actions.map((action: { label: string }) => action.label)).toEqual(["Aprobar revisión", "Ver evidencia", "Descartar con motivo"]);
    expect(card.body).toContain("Agente afectado");
  });

  it("(b) un aviso que no coincide con ningún activo deja constancia sin interrumpir", async () => {
    await approveBaseline();
    const { correlation, finding } = await analyze("Actualización de seguridad de AWS S3 en la región eu-west-1");
    expect(correlation.applicable).toBe(false);
    expect(correlation.advisory).toMatchObject({ provided: true, matched: false });
    expect(correlation.reason).toContain("no coincide");
    expect(finding.status).toBe("sin_aplicabilidad");
    const proposal = await tool("cti.propose_decision", {
      targetRoomId: tech,
      targetRoomName: "Tecnología",
      findingArtifactId: finding.artifactId,
      findingKey: finding.findingKey,
      fingerprint: (await collect()).fingerprint,
      correlation,
      differences: []
    });
    expect(proposal.created).toBe(false);
    expect(await listDecisions(t.db, cti, "pending")).toHaveLength(1);
  });

  it("(d) el workflow completo deja una sola decisión y termina sin ejecutar la mitigación", async () => {
    await approveBaseline();
    await updateRoomTool(t.db, t.actor("seba"), tech, "deploy.trigger", { requiresApproval: false });
    const started = await t.as(cookie).post(`/rooms/${cti}/workflows/cti_permission_watch/runs`, { inputs: { sala: tech } });
    expect(started.statusCode, started.body).toBe(201);
    const runId = started.json().run.id as string;
    await runtimeOf(app.agora).queue.drain();
    const run = (await t.as(cookie).get(`/rooms/${cti}/runs/${runId}`)).json().run;
    expect(run.status).toBe("succeeded");
    for (const id of ["collect_signals", "mask_and_normalize", "correlate_and_anticipate", "persist_intelligence", "propose_actions"]) {
      expect(run.steps.find((step: { id: string }) => step.id === id)?.status, id).toBe("succeeded");
    }
    const pending = await listDecisions(t.db, cti, "pending");
    expect(pending.map((item) => ({ title: item.title, status: item.status }))).toHaveLength(2);
    decisionId = pending[0]!.id;
  }, 60_000);

  it("(c) una aprobación sobre una configuración que cambió se detiene", async () => {
    await updateRoomTool(t.db, t.actor("seba"), tech, "deploy.trigger", { enabled: false });
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/rooms/${cti}/cti/decisions/${decisionId}/decide`,
      headers: { cookie },
      payload: { decision: "approve" }
    });
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain("evidence_changed");
    const decisions = await listDecisions(t.db, cti);
    expect(decisions.find((item) => item.id === decisionId)?.status).toBe("stale");
  });
});
