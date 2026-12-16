import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../src/lib/ids.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { drainInbox } from "../src/modules/always-on/service.ts";
import { taskStem } from "../src/modules/desk/ownership.ts";
import { acceptPlanProposal, parsePlanDraft, watchPlans } from "../src/modules/desk/plan.ts";
import { executeTool } from "../src/modules/tools/service.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";

let t: TestContext;
let roomId: string;
let orgId: string;
let teoId: string;
let sebaId: string;
let seba: ApiClient;

beforeAll(async () => {
  t = await createTestContext();
  roomId = t.seed.rooms.tecnologia!;
  orgId = t.seed.orgId;
  teoId = t.seed.agents.teo!;
  sebaId = t.seed.users.seba!;
  seba = t.as(await t.login("seba"));
}, 60_000);

afterAll(async () => {
  await t.close();
});

beforeEach(async () => {
  await t.db.query("DELETE FROM desk_plan_proposal WHERE room_id = $1", [roomId]);
  await t.db.query("UPDATE desk_project SET status = 'archivado' WHERE room_id = $1", [roomId]);
  await t.db.query("UPDATE room SET always_on_paused = false WHERE id = $1", [roomId]);
});

interface SeedTask {
  title: string;
  status: string;
  owner: { type: "human" | "agent"; id: string } | null;
  sequence: number;
  details?: string;
  blockReason?: string;
}

async function seedProject(title: string, tasks: SeedTask[]): Promise<{ projectId: string; ids: Record<string, string> }> {
  const projectId = newId();
  await t.db.query(
    "INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id) VALUES ($1, $2, $3, $4, 'agent', $5)",
    [projectId, orgId, roomId, title, teoId]
  );
  const ids: Record<string, string> = {};
  for (const task of tasks) {
    const id = newId();
    ids[task.title] = id;
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, skill, owner_type, owner_id, sequence, details, block_reason, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, $9, $10, $11, now() - interval '10 minutes')`,
      [id, projectId, roomId, task.title, taskStem(task.title), task.status,
        task.owner?.type ?? null, task.owner?.id ?? null, task.sequence, task.details ?? "", task.blockReason ?? ""]
    );
  }
  return { projectId, ids };
}

const GUION = "Preparar el guion de la campaña";
const PUBLICAR = "Publicar la pieza en redes";
const GRABAR = "Grabar el video de lanzamiento";
const REVISAR = "Revisar el copy final";
const PORTADA = "Ajustar la portada de la campaña";

function campaignTasks(): SeedTask[] {
  return [
    { title: GUION, status: "listo", owner: { type: "agent", id: teoId }, sequence: 1 },
    { title: PUBLICAR, status: "pendiente", owner: null, sequence: 1 },
    {
      title: GRABAR, status: "bloqueado", owner: { type: "agent", id: teoId }, sequence: 2,
      blockReason: "Falta la cámara del estudio",
      details: "Revisión: falta la cámara.\nBloqueo: Falta la cámara del estudio.\nPróximo paso: reservar la cámara."
    },
    { title: REVISAR, status: "en revision", owner: { type: "human", id: sebaId }, sequence: 3, details: "Evidencia: aprobado por Seba en el chat." },
    { title: PORTADA, status: "en curso", owner: { type: "agent", id: teoId }, sequence: 6 }
  ];
}

interface TaskRow {
  id: string;
  title: string;
  status: string;
  owner_type: string | null;
  owner_id: string | null;
  sequence: number;
  details: string;
  block_reason: string;
}

function taskRows(projectId: string): Promise<TaskRow[]> {
  return t.db.query<TaskRow>(
    `SELECT id, title, status, owner_type, owner_id, sequence, details, block_reason
       FROM desk_task WHERE project_id = $1 ORDER BY id`,
    [projectId]
  );
}

async function snapshot() {
  const res = await seba.get(`/rooms/${roomId}/snapshot`);
  expect(res.statusCode).toBe(200);
  return res.json().snapshot;
}

describe("propuesta de rediseño del plan de la mesa", () => {
  it("el pulso lee el estado real, deja una propuesta visible y no toca las tareas", async () => {
    const runtime = runtimeOf(t.app.agora);
    const { projectId, ids } = await seedProject("Lanzamiento de la campaña de otoño", campaignTasks());
    const before = await taskRows(projectId);

    expect(await watchPlans(runtime, new Date())).toBe(1);
    const [row] = await t.db.query<{
      id: string; status: string; summary: string; reasoning: string; changes: Array<{ kind: string; evidence: string; reason: string }>;
      generator: string; generated_by_name: string;
    }>("SELECT * FROM desk_plan_proposal WHERE project_id = $1", [projectId]);
    expect(row).toBeTruthy();
    expect(row!.status).toBe("pending");
    expect(row!.generated_by_name).toBe("Teo");
    expect(row!.generator).toBe("deterministic");
    expect(row!.summary).toContain("Rediseño de plan");
    expect(row!.reasoning).toContain("1 de 5 tareas listas");
    expect(row!.reasoning).toContain("Falta la cámara del estudio");
    expect(row!.changes.map((change) => change.kind)).toEqual(["replan", "reassign", "close", "reorder"]);
    for (const change of row!.changes) {
      expect(change.reason.length).toBeGreaterThan(8);
      expect(change.evidence.length).toBeGreaterThan(10);
      expect(change.evidence).toContain(change.kind === "reorder" ? "orden actual:" : "estado:");
    }

    // La propuesta es visible en la mesa con su avance y todavía no cambió nada.
    const shot = await snapshot();
    expect(shot.desk.pendingProposal).toMatchObject({
      id: row!.id, status: "pending", generator: "deterministic", generatedBy: { name: "Teo" }
    });
    expect(shot.desk.progress).toMatchObject({
      projectId, total: 5, done: 1, open: 4, blocked: 1, inProgress: 1, inReview: 1, pending: 1,
      planChanges: 0, pendingProposalId: row!.id
    });
    expect(await taskRows(projectId)).toEqual(before);

    // Un segundo pulso con la misma propuesta pendiente no apila otra.
    expect(await watchPlans(runtime, new Date())).toBe(0);
    const count = await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM desk_plan_proposal WHERE project_id = $1", [projectId]);
    expect(count[0]?.n).toBe(1);
  });

  it("aceptar aplica crear, cerrar, reasignar, replanificar y reordenar, y actualiza el avance", async () => {
    const runtime = runtimeOf(t.app.agora);
    const { projectId, ids } = await seedProject("Lanzamiento de la campaña de otoño", campaignTasks());
    expect(await watchPlans(runtime, new Date())).toBe(1);
    const [proposal] = await t.db.query<{ id: string }>("SELECT id FROM desk_plan_proposal WHERE project_id = $1", [projectId]);

    // Un agente no puede aceptar: la aceptación es humana.
    await expect(t.db.tx((q) => acceptPlanProposal(q, t.actor("teo"), roomId, proposal!.id)))
      .rejects.toMatchObject({ code: "forbidden", statusCode: 403 });

    const accepted = await seba.post(`/rooms/${roomId}/desk/proposals/${proposal!.id}/accept`, {});
    expect(accepted.statusCode).toBe(200);
    const desk = accepted.json().desk;
    expect(desk.pendingProposal).toBeNull();
    expect(desk.progress).toMatchObject({
      total: 5, done: 2, open: 3, blocked: 0, inProgress: 1, inReview: 0, pending: 2,
      planChanges: 4, planProposalsAccepted: 1, pendingProposalId: null
    });
    expect(desk.planProposals[0]).toMatchObject({ id: proposal!.id, status: "accepted", decidedBy: { name: "Seba" } });

    const rows = await taskRows(projectId);
    const byTitle = new Map(rows.map((row) => [row.title, row]));
    expect(byTitle.get(GRABAR)).toMatchObject({ status: "pendiente", owner_type: "agent", owner_id: teoId });
    expect(byTitle.get(GRABAR)!.details).toContain("Replanificada por el pulso");
    expect(byTitle.get(GRABAR)!.details).toContain("Falta la cámara del estudio");
    expect(byTitle.get(PUBLICAR)).toMatchObject({ status: "pendiente", owner_type: "agent", owner_id: teoId });
    expect(byTitle.get(REVISAR)).toMatchObject({ status: "listo" });
    expect(byTitle.get(REVISAR)!.details).toContain("Cerrada al aceptar la propuesta de plan");
    expect(byTitle.get(PORTADA)).toMatchObject({ status: "en curso", owner_id: teoId });
    expect(byTitle.get(GUION)).toMatchObject({ status: "listo" });
    // El reordenamiento deja primero lo que está en curso.
    expect(byTitle.get(PORTADA)!.sequence).toBe(1);
    expect(byTitle.get(PUBLICAR)!.sequence).toBe(2);
    expect(byTitle.get(GRABAR)!.sequence).toBe(3);
    expect(new Set(rows.map((row) => row.sequence)).size).toBe(5);
    expect(ids[GRABAR]).toBeTruthy();

    const [stored] = await t.db.query<{ status: string; changes: unknown[]; decided_by_name: string; decided_at: Date }>(
      "SELECT status, changes, decided_by_name, decided_at FROM desk_plan_proposal WHERE id = $1",
      [proposal!.id]
    );
    expect(stored?.status).toBe("accepted");
    expect(stored?.decided_by_name).toBe("Seba");
    expect(stored?.decided_at).toBeTruthy();
    expect(stored?.changes).toHaveLength(4);

    // El avance actualizado es consultable por personas (API y snapshot) y por agentes (tool).
    const progress = await seba.get(`/rooms/${roomId}/desk/progress`);
    expect(progress.statusCode).toBe(200);
    expect(progress.json().progress).toMatchObject({ done: 2, total: 5, blocked: 0, planChanges: 4 });
    expect(progress.json().pendingProposal).toBeNull();
    expect((await snapshot()).desk.progress).toMatchObject({ done: 2, total: 5, planChanges: 4 });

    const tool = await executeTool(runtime, { toolId: "desk.progress", args: {}, actor: t.actor("teo"), roomId });
    expect(tool.ok).toBe(true);
    expect(tool.ok && tool.data).toMatchObject({
      progress: { done: 2, total: 5, blocked: 0, planChanges: 4 },
      pendingProposal: null
    });

    // Otra organización no ve el avance de esta sala.
    const ana = t.as(await t.login("ana"));
    expect((await ana.get(`/rooms/${roomId}/desk/progress`)).statusCode).toBe(404);

    // Después de aceptar, el estado quedó sano: el pulso no inventa otra propuesta.
    expect(await watchPlans(runtime, new Date(Date.now() + 5 * 60_000))).toBe(0);
  });

  it("descartar no deja rastro en las tareas y no repite la misma propuesta hasta que el avance cambie", async () => {
    const runtime = runtimeOf(t.app.agora);
    const { projectId, ids } = await seedProject("Lanzamiento de la campaña de otoño", campaignTasks());
    expect(await watchPlans(runtime, new Date())).toBe(1);
    const [proposal] = await t.db.query<{ id: string }>("SELECT id FROM desk_plan_proposal WHERE project_id = $1", [projectId]);
    const before = await taskRows(projectId);

    const discarded = await seba.post(`/rooms/${roomId}/desk/proposals/${proposal!.id}/discard`, { note: "Lo vemos en la reunión" });
    expect(discarded.statusCode).toBe(200);
    expect(discarded.json().desk.pendingProposal).toBeNull();
    expect(discarded.json().desk.progress).toMatchObject({ planChanges: 0, pendingProposalId: null });
    expect(await taskRows(projectId)).toEqual(before);

    const [stored] = await t.db.query<{ status: string; decision_note: string; decided_by_name: string }>(
      "SELECT status, decision_note, decided_by_name FROM desk_plan_proposal WHERE id = $1",
      [proposal!.id]
    );
    expect(stored).toMatchObject({ status: "discarded", decision_note: "Lo vemos en la reunión", decided_by_name: "Seba" });

    // Una propuesta descartada no se puede aceptar después.
    expect((await seba.post(`/rooms/${roomId}/desk/proposals/${proposal!.id}/accept`, {})).statusCode).toBe(409);

    // Mismo estado y mismo descarte: el pulso no repite la propuesta, aunque pase el período.
    expect(await watchPlans(runtime, new Date(Date.now() + 60 * 60_000))).toBe(0);

    // Cambio relevante del avance: la tarea en curso se bloquea y el pulso vuelve a analizar.
    await t.db.query(
      "UPDATE desk_task SET status = 'bloqueado', block_reason = 'Espera la aprobación del cliente', updated_at = now() WHERE id = $1",
      [ids[PORTADA]]
    );
    expect(await watchPlans(runtime, new Date(Date.now() + 2 * 60 * 60_000))).toBe(1);
    const pending = (await t.db.query<{ id: string; changes: Array<{ kind: string; taskId?: string }> }>(
      "SELECT id, changes FROM desk_plan_proposal WHERE project_id = $1 AND status = 'pending'",
      [projectId]
    ))[0];
    expect(pending).toBeTruthy();
    expect(pending!.id).not.toBe(proposal!.id);
    expect(pending!.changes.some((change) => change.kind === "replan" && change.taskId === ids[PORTADA])).toBe(true);
  });

  it("un agente propone con desk.propose_plan y una persona acepta los cambios editados", async () => {
    const runtime = runtimeOf(t.app.agora);
    const { projectId, ids } = await seedProject("Campaña con checklist propia", [
      { title: "Definir el calendario editorial", status: "en curso", owner: { type: "agent", id: teoId }, sequence: 1 },
      { title: "Revisar el presupuesto de pauta", status: "pendiente", owner: { type: "human", id: sebaId }, sequence: 2 }
    ]);
    const before = await taskRows(projectId);

    const proposed = await executeTool(runtime, {
      toolId: "desk.propose_plan",
      args: {
        summary: "Sumar la checklist de publicación y revisar responsables",
        reasoning: "El calendario avanza y falta la checklist para publicar a tiempo.",
        changes: [
          { kind: "create", title: "Armar la checklist de publicación", owner: { type: "agent", id: teoId }, status: "pendiente", reason: "No existe una tarea de checklist." },
          { kind: "reassign", taskId: ids["Revisar el presupuesto de pauta"], owner: { type: "human", id: sebaId }, reason: "Ya la tiene Seba." },
          { kind: "close", taskId: "00000000-0000-4000-8000-000000000000", reason: "Tarea inventada." }
        ]
      },
      actor: t.actor("teo"),
      roomId
    });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    expect(proposed.data).toMatchObject({ status: "pending", changes: 1, generatedBy: { name: "Teo", type: "agent" } });
    const proposalId = (proposed.data as { proposalId: string }).proposalId;
    expect(await taskRows(projectId)).toEqual(before);

    // Edición humana antes de aceptar: cambia título, responsable y estado, y deja un solo cambio.
    const accepted = await seba.post(`/rooms/${roomId}/desk/proposals/${proposalId}/accept`, {
      changes: [{
        kind: "create",
        title: "Armar la checklist de publicación y avisar al equipo",
        owner: { type: "human", id: sebaId },
        status: "en curso",
        reason: "Editado por Seba en la mesa."
      }]
    });
    expect(accepted.statusCode).toBe(200);
    const rows = await taskRows(projectId);
    expect(rows).toHaveLength(3);
    const created = rows.find((row) => row.title === "Armar la checklist de publicación y avisar al equipo");
    expect(created).toMatchObject({ status: "en curso", owner_type: "human", owner_id: sebaId });
    expect(rows.some((row) => row.title === "Armar la checklist de publicación")).toBe(false);
    expect(accepted.json().desk.progress).toMatchObject({ total: 3, planChanges: 1, pendingProposalId: null });
    const [stored] = await t.db.query<{ status: string; changes: Array<{ title?: string }> }>(
      "SELECT status, changes FROM desk_plan_proposal WHERE id = $1",
      [proposalId]
    );
    expect(stored?.status).toBe("accepted");
    expect(stored?.changes).toHaveLength(1);
    expect(stored?.changes[0]?.title).toBe("Armar la checklist de publicación y avisar al equipo");

    // Si la edición deja cambios inválidos, no se aplica nada.
    const second = await executeTool(runtime, {
      toolId: "desk.propose_plan",
      args: {
        summary: "Cerrar una tarea inexistente",
        reasoning: "Prueba de validación.",
        changes: [{ kind: "create", title: "Ordenar las fotos del catálogo", reason: "Falta ordenar las fotos." }]
      },
      actor: t.actor("teo"),
      roomId
    });
    expect(second.ok).toBe(true);
    const secondId = second.ok ? (second.data as { proposalId: string }).proposalId : "";
    const invalid = await seba.post(`/rooms/${roomId}/desk/proposals/${secondId}/accept`, {
      changes: [{ kind: "close", taskId: newId(), reason: "No existe." }]
    });
    expect(invalid.statusCode).toBe(400);
    const [stillPending] = await t.db.query<{ status: string }>("SELECT status FROM desk_plan_proposal WHERE id = $1", [secondId]);
    expect(stillPending?.status).toBe("pending");
    expect(await taskRows(projectId)).toHaveLength(3);
  });

  it("con un modelo que responde, usa su propuesta y descarta los cambios que no aplican", async () => {
    const runtime = runtimeOf(t.app.agora);
    const { projectId, ids } = await seedProject("Campaña con modelo", campaignTasks());
    const raw = {
      summary: "El modelo propone destrabar la grabación y reservar la cámara",
      reasoning: "La grabación está bloqueada por la cámara y falta una tarea para reservarla.",
      changes: [
        { kind: "replan", taskId: ids[GRABAR], status: "en curso", note: "Reservar otra cámara y reintentar.", reason: "Estaba bloqueada por la cámara." },
        { kind: "create", title: "Reservar la cámara del estudio", owner: { type: "agent", id: teoId }, reason: "El bloqueo cita la cámara." },
        { kind: "close", taskId: "00000000-0000-4000-8000-000000000000", reason: "Tarea que no existe." }
      ]
    };
    expect(await watchPlans(runtime, new Date(), async () => ({ generator: "model", draft: raw }))).toBe(1);
    const [row] = await t.db.query<{
      generator: string; summary: string; changes: Array<{ kind: string; evidence: string }>;
    }>("SELECT * FROM desk_plan_proposal WHERE project_id = $1", [projectId]);
    expect(row?.generator).toBe("model");
    expect(row?.summary).toBe(raw.summary);
    expect(row?.changes.map((change) => change.kind)).toEqual(["replan", "create"]);
    expect(row?.changes[0]?.evidence).toContain("estado: bloqueado");

    expect(parsePlanDraft("```json\n{\"summary\":\"ok\",\"reasoning\":\"porque sí\",\"changes\":[{\"kind\":\"create\",\"title\":\"Algo nuevo\"}]}\n```")).toMatchObject({
      summary: "ok", reasoning: "porque sí"
    });
    expect(parsePlanDraft("no es json")).toBeNull();
    expect(parsePlanDraft("{\"summary\":\"vacío\",\"changes\":[]}")).toBeNull();
  });

  it("el pulso de always-on dispara el análisis y respeta la sala pausada", async () => {
    const runtime = runtimeOf(t.app.agora);
    const { projectId } = await seedProject("Campaña disparada por el pulso", campaignTasks());
    await drainInbox(runtime, new Date());
    const [pending] = await t.db.query<{ status: string }>("SELECT status FROM desk_plan_proposal WHERE project_id = $1", [projectId]);
    expect(pending?.status).toBe("pending");

    await t.db.query("DELETE FROM desk_plan_proposal WHERE room_id = $1", [roomId]);
    await t.db.query("UPDATE room SET always_on_paused = true WHERE id = $1", [roomId]);
    expect(await watchPlans(runtime, new Date(Date.now() + 60 * 60_000))).toBe(0);
    expect((await snapshot()).desk.pendingProposal).toBeNull();
  });

  it("el análisis manual arma una propuesta nueva y reemplaza la pendiente anterior", async () => {
    const { projectId } = await seedProject("Campaña con análisis manual", campaignTasks());
    const first = await seba.post(`/rooms/${roomId}/desk/projects/${projectId}/plan/analyze`, {});
    expect(first.statusCode).toBe(200);
    const firstId = first.json().proposal.id as string;
    expect(first.json().desk.pendingProposal.id).toBe(firstId);

    const second = await seba.post(`/rooms/${roomId}/desk/projects/${projectId}/plan/analyze`, {});
    expect(second.statusCode).toBe(200);
    const secondId = second.json().proposal.id as string;
    expect(secondId).not.toBe(firstId);
    const rows = await t.db.query<{ id: string; status: string }>(
      "SELECT id, status FROM desk_plan_proposal WHERE project_id = $1 ORDER BY created_at",
      [projectId]
    );
    expect(rows.map((row) => row.status).sort()).toEqual(["pending", "superseded"]);
    expect((await snapshot()).desk.pendingProposal.id).toBe(secondId);

    const discarded = await seba.post(`/rooms/${roomId}/desk/proposals/${secondId}/discard`, {});
    expect(discarded.statusCode).toBe(200);
    const old = await seba.post(`/rooms/${roomId}/desk/proposals/${firstId}/discard`, {});
    expect(old.statusCode).toBe(409);
  });

  it("el snapshot trae lo que muestra la mesa y aceptar los cambios editados aplica sólo lo editado", async () => {
    const { projectId } = await seedProject("Lanzamiento de la campaña de otoño", campaignTasks());
    // Botón «Analizar plan» de la mesa: la ruta devuelve la propuesta y la mesa actualizada.
    const analyzed = await seba.post(`/rooms/${roomId}/desk/projects/${projectId}/plan/analyze`, {});
    expect(analyzed.statusCode).toBe(200);
    expect(analyzed.json().desk.pendingProposal.id).toBe(analyzed.json().proposal.id);

    const shot = await snapshot();
    const proposal = shot.desk.pendingProposal;
    expect(proposal).toMatchObject({
      id: analyzed.json().proposal.id, projectId, status: "pending", source: "manual", generator: "deterministic",
      generatedBy: { type: "agent", id: teoId, name: "Teo" }
    });
    expect(Number.isNaN(Date.parse(proposal.createdAt))).toBe(false);
    expect(proposal.summary.length).toBeGreaterThan(10);
    expect(proposal.reasoning).toContain("1 de 5 tareas listas");
    for (const change of proposal.changes) {
      expect(change.reason.length).toBeGreaterThan(5);
      expect(change.evidence.length).toBeGreaterThan(10);
    }
    expect(shot.desk.progress).toMatchObject({ pendingProposalId: proposal.id, done: 1, total: 5, percent: 20 });

    // Edición desde la mesa: se cambia el replan, se reasigna a Seba y se desmarca el cierre.
    const byKind = (kind: string) => proposal.changes.filter((change: { kind: string }) => change.kind === kind);
    expect(proposal.changes.map((change: { kind: string }) => change.kind)).toEqual(["replan", "reassign", "close", "reorder"]);
    const edited = [
      { ...byKind("replan")[0], status: "en revision", note: "Nota editada desde la mesa", reason: "Motivo editado desde la mesa" },
      { ...byKind("reassign")[0], owner: { type: "human", id: sebaId } },
      byKind("reorder")[0]
    ];
    const accepted = await seba.post(`/rooms/${roomId}/desk/proposals/${proposal.id}/accept`, { changes: edited });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().desk.pendingProposal).toBeNull();

    const after = (await snapshot()).desk;
    const rows = new Map((await taskRows(projectId)).map((row) => [row.title, row]));
    expect(rows.get(GRABAR)).toMatchObject({ status: "en revision" });
    expect(rows.get(GRABAR)!.details).toContain("Nota editada desde la mesa");
    expect(rows.get(PUBLICAR)).toMatchObject({ owner_type: "human", owner_id: sebaId });
    expect(rows.get(REVISAR)).toMatchObject({ status: "en revision" });
    expect(rows.get(REVISAR)!.details).not.toContain("Cerrada al aceptar");
    expect(rows.get(PORTADA)!.sequence).toBe(1);
    expect(rows.get(PUBLICAR)!.sequence).toBe(2);
    expect(rows.get(GRABAR)!.sequence).toBe(3);
    expect(after.progress).toMatchObject({ done: 1, total: 5, planChanges: 3, planProposalsAccepted: 1, pendingProposalId: null });

    // La tarjeta queda decidida y guarda exactamente lo editado.
    const decided = after.planProposals[0];
    expect(decided).toMatchObject({
      id: proposal.id, status: "accepted", summary: proposal.summary,
      decidedBy: { type: "human", id: sebaId, name: "Seba" }
    });
    expect(Number.isNaN(Date.parse(decided.decidedAt))).toBe(false);
    expect(decided.changes.map((change: { kind: string }) => change.kind)).toEqual(["replan", "reassign", "reorder"]);
    expect(decided.changes[0]).toMatchObject({ status: "en revision", note: "Nota editada desde la mesa", reason: "Motivo editado desde la mesa" });
    expect(decided.changes[1].owner).toEqual({ type: "human", id: sebaId });
  });
});

describe("interfaz de la mesa", () => {
  it("el cliente cablea el avance, la propuesta, la edición y las decisiones contra las rutas de la mesa", async () => {
    const res = await t.app.inject({ method: "GET", url: "/app.js" });
    expect(res.statusCode).toBe(200);
    const source = res.body;
    for (const marker of [
      'data-act="plan-analyze"',
      'data-act="proposal-edit"',
      'data-act="proposal-accept"',
      'data-act="proposal-discard"',
      'data-act="proposal-save"',
      'data-change-include="${index}"',
      'data-change-field="title"',
      'data-change-field="owner"',
      'data-change-field="status"',
      'data-change-field="note"',
      'data-change-field="reason"',
      'case "plan-analyze"',
      'case "proposal-edit"',
      'case "proposal-accept"',
      'case "proposal-discard"',
      'case "proposal-save"',
      "keepProposalDraft",
      "desk/projects/${id}/plan/analyze",
      "desk/proposals/${id}/accept",
      "desk/proposals/${id}/discard"
    ]) {
      expect(source, marker).toContain(marker);
    }
    // Mantiene el borrador en edición ante un evento de la sala y lo limpia al cambiar de sala.
    expect(source).toMatch(/keepProposalDraft[\s\S]{0,160}plan-proposal\.is-editing/);
    expect(source).toContain("if (previousRoomId !== id) editingProposalId = null;");
    const progress = await seba.get(`/rooms/${roomId}/desk/progress`);
    expect(progress.statusCode).toBe(200);
    expect(progress.json().progress).toHaveProperty("planChanges");
    expect(progress.json().progress).toHaveProperty("percent");
  });

  it("el banner flotante de avisos se desvanece solo a los 4 segundos", async () => {
    const js = await t.app.inject({ method: "GET", url: "/approval-notices.js" });
    expect(js.statusCode).toBe(200);
    expect(js.body).toMatch(/setTimeout\(\(\) => \{[\s\S]{0,120}is-fading[\s\S]{0,300}\}, 4000\)/);
    expect(js.body).toContain("dismissed.add(bannerKey)");
    const css = await t.app.inject({ method: "GET", url: "/surface.css" });
    expect(css.statusCode).toBe(200);
    expect(css.body).toContain(".approval-banner.is-fading");
  });
});
