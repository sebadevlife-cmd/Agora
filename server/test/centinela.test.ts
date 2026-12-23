import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/lib/ids.ts";
import type { Actor } from "../src/lib/principal.ts";
import { raiseAlert, remindAlerts } from "../src/modules/alerts/service.ts";
import { seedCentinelaFixture, type FixtureResult } from "../src/modules/centinela/fixture.ts";
import { buildInventory, putConfig, runPass } from "../src/modules/centinela/service.ts";
import { sanitizar, pareceSecreto } from "../src/modules/centinela/sanitize.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let fixture: FixtureResult;
let admin: Actor;

beforeAll(async () => {
  t = await createTestContext();
  fixture = await seedCentinelaFixture(t.db);
  admin = { orgId: fixture.orgId, principal: { type: "human", id: fixture.adminId } };
}, 60_000);

afterAll(async () => {
  await t.close();
});

const runtime = () => runtimeOf(t.app.agora);

async function openAlerts(): Promise<Array<{ id: string; title: string; state: string; cause: string | null; status: string; occurrences: number; assigned_to: string | null }>> {
  return t.db.query("SELECT id, title, state, cause, status, occurrences, assigned_to FROM alert WHERE org_id = $1 AND status = 'open' ORDER BY created_at", [fixture.orgId]);
}

describe("centinela · inventario", () => {
  it("muestra herramientas, credenciales (metadatos), conectores, salas, agentes y tareas sin exponer secretos", async () => {
    const inv = await buildInventory(t.db, fixture.orgId);
    expect(inv.tools.some((tool) => tool.id === "github.read_tree")).toBe(true);
    expect(inv.secrets.map((secret) => secret.name)).toContain("ssh.odoo_irg");
    expect(inv.secrets.every((secret) => !("ciphertext" in secret))).toBe(true);
    expect(inv.connectors.find((conn) => conn.id === "n8n")?.missing).toEqual(["n8n.api_key", "n8n.webhook"]);
    expect(inv.connectors.find((conn) => conn.id === "deploy")?.missing).toEqual(["deploy.token"]);
    const ised = inv.rooms.find((room) => room.name === "ISED")!;
    expect(ised.hasRepo).toBe(true);
    expect(ised.agents.map((agent) => agent.name)).toEqual(expect.arrayContaining(["Tomás", "Nina", "Gonzalo"]));
    expect(ised.agents.find((agent) => agent.name === "Gonzalo")?.toolIds).not.toContain("github.read_tree");
    expect(inv.tasks.length).toBeGreaterThan(20);
    expect(inv.alerts).toHaveLength(22);
    // Ningún valor falso de la bóveda puede aparecer en el inventario.
    const serialized = JSON.stringify(inv);
    expect(serialized).not.toContain("ghp_fixtureFakeToken");
    expect(serialized).not.toContain("FIXTUREKEYNOUSAR");
    expect(serialized).not.toContain("sk-fixtureOpenAiAds");
    expect(serialized).not.toContain("fixture:ghp_");
  });
});

describe("centinela · primera pasada en simulación", () => {
  it("calcula y audita sin aplicar cambios", async () => {
    const report = await runPass(runtime(), admin, { mode: "simulacion", trigger: "test" });
    expect(report.mode).toBe("simulacion");
    expect(report.applied).toBe(false);
    expect(report.alertsSeen).toBe(22);
    expect(report.grouped).toBe(6);
    expect(report.resolved).toBe(4);
    expect(report.humanRequests).toBe(9);
    // Nada cambió en la base.
    expect(await openAlerts()).toHaveLength(22);
    const [task] = await t.db.query<{ status: string }>("SELECT status FROM desk_task WHERE title = 'Abrir PR con el arreglo de la portada'");
    expect(task?.status).toBe("bloqueado");
    const actions = await t.db.query<{ applied: boolean }>("SELECT applied FROM centinela_action WHERE run_id = $1", [report.runId]);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((row) => row.applied === false)).toBe(true);
  });
});

describe("centinela · primera pasada real", () => {
  let report: Awaited<ReturnType<typeof runPass>>;

  it("aplica acciones seguras y deja pedidos a persona", async () => {
    report = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
    expect(report.mode).toBe("real");
    expect(report.applied).toBe(true);
    expect(report.alertsSeen).toBe(22);
    expect(report.grouped).toBe(6);
    expect(report.resolved).toBe(4);
    expect(report.humanRequests).toBe(9);
    expect(report.costUsd).toBe(0);
  }, 30_000);

  it("agrupa y cierra los 7 avisos repetidos de T-202", async () => {
    const t202 = await t.db.query<{ status: string; state: string; occurrences: number }>(
      "SELECT status, state, occurrences FROM alert WHERE org_id = $1 AND fingerprint = 'proyecto_ejemplo'", [fixture.orgId]);
    expect(t202).toHaveLength(7);
    expect(t202.every((row) => row.status === "resolved" && row.state === "cerrado")).toBe(true);
    const primary = t202.filter((row) => row.occurrences === 7);
    expect(primary).toHaveLength(1);
    const open = await openAlerts();
    expect(open.some((alert) => alert.title === "T-202")).toBe(false);
    const [project] = await t.db.query<{ status: string }>("SELECT status FROM desk_project WHERE id = $1", [fixture.projects.t202]);
    expect(project?.status).toBe("archivado");
    const archive = await t.db.query<{ action: string }>("SELECT action FROM centinela_action WHERE action = 'archivar_proyecto' AND applied = true");
    expect(archive.length).toBeGreaterThan(0);
  });

  it("asigna la herramienta al agente, reintenta la tarea y lo despierta con la tarea concreta", async () => {
    const [task] = await t.db.query<{ id: string; status: string; block_kind: string | null }>(
      "SELECT id, status, block_kind FROM desk_task WHERE title = 'Abrir PR con el arreglo de la portada'");
    expect(task?.status).toBe("en curso");
    expect(task?.block_kind).toBeNull();
    const [override] = await t.db.query<{ toolIds: string[] }>(
      "SELECT overrides->'toolIds' AS \"toolIds\" FROM room_agent_config WHERE room_id = $1 AND agent_id = $2",
      [fixture.rooms.ised, fixture.agents.gonzalo]);
    expect(override?.toolIds).toContain("github.read_tree");
    const inbox = await t.db.query<{ summary: string; detail: string; status: string }>(
      "SELECT summary, detail, status FROM agent_inbox WHERE room_id = $1 AND agent_id = $2", [fixture.rooms.ised, fixture.agents.gonzalo]);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.summary).toBe("Tarea concreta");
    expect(inbox[0]?.detail).toContain("Abrir PR con el arreglo de la portada");
    expect(inbox[0]?.status).toBe("pending");
    // n8n para Nina, que estaba habilitada en la sala pero no asignada.
    const [ninaOverride] = await t.db.query<{ toolIds: string[] }>(
      "SELECT overrides->'toolIds' AS \"toolIds\" FROM room_agent_config WHERE room_id = $1 AND agent_id = $2",
      [fixture.rooms.ised, fixture.agents.nina]);
    expect(ninaOverride?.toolIds).toContain("n8n.trigger_workflow");
  });

  it("reemplaza la ruta local .ppk por la credencial ssh.odoo_irg de la bóveda", async () => {
    const [task] = await t.db.query<{ status: string; details: string }>("SELECT status, details FROM desk_task WHERE title = 'Conectar Odoo de iRG'");
    expect(task?.status).toBe("en curso");
    expect(task?.details).toContain("ssh.odoo_irg");
    expect(task?.details).not.toMatch(/\.ppk\b/);
  });

  it("deja pedidos cortos a una persona y pausa el aviso sin repetirlo", async () => {
    const requests = await t.db.query<{ alert_id: string; question: string; fields: Array<{ name: string; secreto?: boolean }> }>(
      "SELECT alert_id, question, fields FROM centinela_request WHERE org_id = $1 AND status = 'pendiente'", [fixture.orgId]);
    expect(requests.length).toBe(9);
    // Cada pedido tiene 0 a 3 campos.
    expect(requests.every((request) => request.fields.length <= 3)).toBe(true);
    const wp = requests.find((request) => request.question.includes("wp-admin"));
    expect(wp?.fields.some((field) => field.secreto === true)).toBe(true);
    const moodle = requests.find((request) => request.question.includes("Moodle"));
    expect(moodle?.fields.map((field) => field.name)).toEqual(["host", "usuario", "known_hosts"]);

    const waiting = await openAlerts();
    expect(waiting.every((alert) => alert.state === "esperando_persona")).toBe(true);
    expect(waiting.every((alert) => alert.assigned_to === "Sebastian")).toBe(true);
    expect(waiting.every((alert) => alert.cause === "falta_dato_persona" || alert.cause === "conector_no_implementado" || alert.cause === "requiere_revision")).toBe(true);
  });

  it("no repite ni recuerda los avisos que esperan a una persona", async () => {
    const reminded = await remindAlerts(t.db, new Date(Date.now() + 10 * 3_600_000));
    expect(reminded).toBe(0);
    const before = await openAlerts();
    const second = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
    expect(second.humanRequests).toBe(0);
    expect(second.resolved).toBe(0);
    const after = await openAlerts();
    expect(after.map((alert) => alert.id)).toEqual(before.map((alert) => alert.id));
  });

  it("audita cada cambio con fecha, actor y antes/después sin secretos", async () => {
    const rows = await t.db.query<{ action: string; applied: boolean; before: unknown; after: unknown; created_at: Date; actor_type: string }>(
      "SELECT action, applied, before, after, created_at, actor_type FROM centinela_action WHERE org_id = $1 AND applied = true", [fixture.orgId]);
    expect(rows.some((row) => row.action === "asignar_herramienta_agente")).toBe(true);
    expect(rows.some((row) => row.action === "despertar_agente")).toBe(true);
    expect(rows.some((row) => row.action === "reemplazar_ruta_local_por_credencial")).toBe(true);
    expect(rows.some((row) => row.action === "agrupar_avisos")).toBe(true);
    expect(rows.some((row) => row.action === "pedido_a_persona")).toBe(true);
    expect(rows.every((row) => row.actor_type === "human" && row.created_at instanceof Date)).toBe(true);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("ghp_fixtureFakeToken");
    expect(serialized).not.toContain("FIXTUREKEYNOUSAR");
    expect(serialized).not.toContain("FIXTUREAGORAREAD");
  });

  it("no vuelve a generar avisos de cierre para proyectos de ejemplo", async () => {
    const probe = await raiseAlert(t.db, {
      orgId: fixture.orgId, roomId: fixture.rooms.tecnologia!, kind: "project_done", severity: "info",
      title: "T-999", reason: "Quedaron listas 1 tarea.", needed: "Revisá el resultado.", dedupeKey: "project_done:t-999"
    });
    expect(probe.created).toBe(false);
  });
});

describe("centinela · política y seguridad", () => {
  it("no asigna sola una herramienta con capacidad sensible", async () => {
    const room = fixture.rooms.ised!;
    const taskId = newId();
    const projectId = newId();
    await t.db.query(
      "INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id) VALUES ($1, $2, $3, 'Fusionar PR', 'agent', $4)",
      [projectId, fixture.orgId, room, fixture.agents.gonzalo]);
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, block_kind, block_reason)
       VALUES ($1, $2, $3, 'Fusionar el PR de portada', 'fusionar-pr', 'bloqueado', 'agent', $4, 'missing_means', 'github.merge_pr no está asignada')`,
      [taskId, projectId, room, fixture.agents.gonzalo]);
    const alert = await raiseAlert(t.db, {
      orgId: fixture.orgId, roomId: room, kind: "missing_means", taskId, projectId, agentId: fixture.agents.gonzalo,
      title: "Fusionar el PR de portada", reason: "github.merge_pr no está asignada a este agente.",
      needed: "Dale github.merge_pr.", means: "tool:github.merge_pr", dedupeKey: `missing_means:${taskId}`
    });
    const report = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
    const item = report.items.find((entry) => entry.alertId === alert.alert.id);
    expect(item?.cause).toBe("herramienta_no_asignada");
    expect(item?.decision).toBe("pedido_humano");
    const [override] = await t.db.query<{ toolIds: string[] }>(
      "SELECT overrides->'toolIds' AS \"toolIds\" FROM room_agent_config WHERE room_id = $1 AND agent_id = $2",
      [room, fixture.agents.gonzalo]);
    expect(override?.toolIds ?? []).not.toContain("github.merge_pr");
    const [row] = await t.db.query<{ state: string; status: string }>("SELECT state, status FROM alert WHERE id = $1", [alert.alert.id]);
    expect(row?.status).toBe("open");
    expect(row?.state).toBe("esperando_persona");
  });

  it("pide la credencial faltante a una persona con un campo secreto", async () => {
    const alert = await raiseAlert(t.db, {
      orgId: fixture.orgId, roomId: fixture.rooms.ised!, kind: "missing_means", agentId: fixture.agents.nina!,
      title: "Cobrar por Stripe", reason: "Falta el secreto stripe.api_key.", needed: "Cargá la clave de Stripe.",
      means: "secret:stripe.api_key", dedupeKey: "missing_means:stripe:test"
    });
    const report = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
    const item = report.items.find((entry) => entry.alertId === alert.alert.id);
    expect(item?.cause).toBe("credencial_faltante");
    expect(item?.decision).toBe("pedido_humano");
    const [request] = await t.db.query<{ fields: Array<{ name: string; secreto?: boolean }> }>(
      "SELECT fields FROM centinela_request WHERE alert_id = $1 AND status = 'pendiente'", [alert.alert.id]);
    expect(request?.fields).toEqual([expect.objectContaining({ name: "stripe.api_key", secreto: true })]);
  });

  it("reconoce un conector no implementado y no inventa la herramienta", async () => {
    const alert = await raiseAlert(t.db, {
      orgId: fixture.orgId, roomId: fixture.rooms.ised!, kind: "missing_means", agentId: fixture.agents.nina!,
      title: "Campaña de OpenAI Ads", reason: "El conector openai-ads tiene openai_ads.credentials pero tools.discover devuelve 0.",
      needed: "Habilitá la herramienta del conector.", means: "secret:openai_ads.credentials", dedupeKey: "missing_means:ads:test"
    });
    const report = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
    const item = report.items.find((entry) => entry.alertId === alert.alert.id);
    expect(item?.cause).toBe("conector_no_implementado");
    expect(item?.decision).toBe("pedido_humano");
  });

  it("habilita en la sala una herramienta del catálogo que no estaba habilitada y la asigna", async () => {
    const roomId = fixture.rooms.ised!;
    await t.db.query(
      `INSERT INTO room_tool_setting (room_id, tool_id, enabled, updated_by_type, updated_by_id)
       VALUES ($1, 'github.read_file', false, 'human', $2) ON CONFLICT (room_id, tool_id) DO UPDATE SET enabled = false`,
      [roomId, fixture.adminId]);
    const provider = await t.db.query<{ id: string }>(
      "SELECT id FROM desk_project WHERE org_id = $1 AND title = 'Sitio ISED' LIMIT 1", [fixture.orgId]);
    const taskId = newId();
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, block_kind, block_reason)
       VALUES ($1, $2, $3, 'Leer un archivo del repo', 'leer-archivo-repo', 'bloqueado', 'agent', $4, 'missing_means', 'github.read_file no está asignada')`,
      [taskId, provider[0]!.id, roomId, fixture.agents.gonzalo!]);
    const alert = await raiseAlert(t.db, {
      orgId: fixture.orgId, roomId, kind: "missing_means", taskId, projectId: provider[0]!.id,
      agentId: fixture.agents.gonzalo!, title: "Leer un archivo del repo", reason: "github.read_file no está asignada a este agente.",
      needed: "Dale github.read_file.", means: "tool:github.read_file", dedupeKey: `missing_means:${taskId}`
    });
    const report = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
    const item = report.items.find((entry) => entry.alertId === alert.alert.id);
    expect(item?.decision).toBe("resuelto");
    const [setting] = await t.db.query<{ enabled: boolean }>(
      "SELECT enabled FROM room_tool_setting WHERE room_id = $1 AND tool_id = 'github.read_file'", [roomId]);
    expect(setting?.enabled).toBe(true);
    const actions = await t.db.query<{ action: string }>(
      "SELECT action FROM centinela_action WHERE alert_id = $1 AND applied = true", [alert.alert.id]);
    expect(actions.map((row) => row.action)).toEqual(expect.arrayContaining(["habilitar_herramienta_sala", "asignar_herramienta_agente", "despertar_agente"]));
  });

  it("respeta los topes de acciones por pasada", async () => {
    const alert = await raiseAlert(t.db, {
      orgId: fixture.orgId, roomId: fixture.rooms.ciber!, kind: "missing_means", agentId: fixture.agents.sofia!,
      title: "Otra tarea SSH", reason: "Falta el host del servidor remoto.", needed: "Cargá el host y usuario SSH.",
      dedupeKey: "missing_means:ssh:test"
    });
    await putConfig(t.db, admin, { maxActions: 1, maxWakes: 0 });
    try {
      const report = await runPass(runtime(), admin, { mode: "real", trigger: "test" });
      expect(report.actions).toBeLessThanOrEqual(1);
      expect(report.skipped).toBeGreaterThanOrEqual(0);
      const row = (await openAlerts()).find((item) => item.id === alert.alert.id);
      if (report.skipped > 0) expect(row?.state).not.toBe("esperando_persona");
    } finally {
      await putConfig(t.db, admin, { maxActions: 20, maxWakes: 10 });
    }
  });

  it("sanitiza credenciales pegadas por error en textos", () => {
    const text = "usá ghp_abcdefghijklmnopqrstuvwxyz123456 y password=Secreto123";
    expect(pareceSecreto(text)).toBe(true);
    const clean = sanitizar(text);
    expect(clean).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(clean).not.toContain("Secreto123");
    expect(clean).toContain("⟦SECRETO⟧");
  });
});

describe("centinela · rutas", () => {
  it("sólo la administración usa inventario, avisos, auditoría y pasada", async () => {
    const seba = (await t.login("seba")).replace(/^agora_session=/, "");
    const julia = (await t.login("julia")).replace(/^agora_session=/, "");
    const cookie = (value: string) => `agora_session=${value}`;
    const adminGet = await t.app.inject({ method: "GET", url: "/api/v1/centinela/inventario", headers: { cookie: cookie(seba) } });
    expect(adminGet.statusCode).toBe(200);
    expect(JSON.parse(adminGet.body).inventory).toBeTruthy();
    const memberGet = await t.app.inject({ method: "GET", url: "/api/v1/centinela/inventario", headers: { cookie: cookie(julia) } });
    expect(memberGet.statusCode).toBe(403);
    const config = await t.app.inject({ method: "GET", url: "/api/v1/centinela/config", headers: { cookie: cookie(seba) } });
    expect(config.statusCode).toBe(200);
    expect(JSON.parse(config.body).config.mode).toBe("simulacion");
    const run = await t.app.inject({
      method: "POST", url: "/api/v1/centinela/run", headers: { cookie: cookie(seba) }, payload: { mode: "simulacion" }
    });
    expect(run.statusCode).toBe(200);
    expect(JSON.parse(run.body).report.mode).toBe("simulacion");
    const avisos = await t.app.inject({ method: "GET", url: "/api/v1/centinela/avisos", headers: { cookie: cookie(seba) } });
    expect(avisos.statusCode).toBe(200);
    const auditoria = await t.app.inject({ method: "GET", url: "/api/v1/centinela/auditoria", headers: { cookie: cookie(seba) } });
    expect(auditoria.statusCode).toBe(200);
    expect(JSON.parse(auditoria.body).runs.length).toBeGreaterThan(0);
    expect(Array.isArray(JSON.parse(auditoria.body).actions)).toBe(true);
    const pedidos = await t.app.inject({ method: "GET", url: "/api/v1/centinela/pedidos", headers: { cookie: cookie(julia) } });
    expect(pedidos.statusCode).toBe(200);
    expect(JSON.parse(pedidos.body).requests).toEqual([]);
  });

  it("el owner de la sala lista y responde los pedidos de su sala", async () => {
    const id = newId();
    const email = `owner+${id.slice(0, 6)}@centinela.test`;
    await t.db.query(
      `INSERT INTO app_user (id, org_id, email, name, title, initials, org_role)
       VALUES ($1, $2, $3, 'Owner ISED', 'Owner', 'O', 'member')`,
      [id, fixture.orgId, email]
    );
    await t.db.query(
      "INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id) VALUES ($1, 'human', $2, 'owner', 'human', $3)",
      [fixture.rooms.ised, id, fixture.adminId]
    );
    const login = await t.app.inject({ method: "POST", url: "/api/v1/auth/dev-login", payload: { email } });
    const cookie = `agora_session=${login.cookies.find((c) => c.name === "agora_session")!.value}`;

    const pedidos = await t.app.inject({ method: "GET", url: "/api/v1/centinela/pedidos", headers: { cookie } });
    expect(pedidos.statusCode).toBe(200);
    const requests = JSON.parse(pedidos.body).requests as Array<{ id: string; roomId: string; question: string }>;
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request.roomId === fixture.rooms.ised)).toBe(true);

    const target = requests[0]!;
    const response = await t.app.inject({
      method: "POST", url: `/api/v1/centinela/pedidos/${target.id}/responder`, headers: { cookie }, payload: { decision: true }
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).status).toBe("resuelto");
    const [request] = await t.db.query<{ status: string; decision: boolean }>(
      "SELECT status, decision FROM centinela_request WHERE id = $1", [target.id]);
    expect(request?.status).toBe("resuelto");
    expect(request?.decision).toBe(true);

    // Una persona de la sala sin rol owner/editor no puede responder.
    const viewerId = newId();
    const viewerEmail = `viewer+${viewerId.slice(0, 6)}@centinela.test`;
    await t.db.query(
      `INSERT INTO app_user (id, org_id, email, name, title, initials, org_role)
       VALUES ($1, $2, $3, 'Viewer ISED', 'Viewer', 'V', 'member')`,
      [viewerId, fixture.orgId, viewerEmail]
    );
    await t.db.query(
      "INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id) VALUES ($1, 'human', $2, 'viewer', 'human', $3)",
      [fixture.rooms.ised, viewerId, fixture.adminId]
    );
    const viewerLogin = await t.app.inject({ method: "POST", url: "/api/v1/auth/dev-login", payload: { email: viewerEmail } });
    const viewerCookie = `agora_session=${viewerLogin.cookies.find((c) => c.name === "agora_session")!.value}`;
    const viewerList = await t.app.inject({ method: "GET", url: "/api/v1/centinela/pedidos", headers: { cookie: viewerCookie } });
    expect(JSON.parse(viewerList.body).requests).toEqual([]);
    const viewerTry = await t.app.inject({
      method: "POST", url: `/api/v1/centinela/pedidos/${requests[1]!.id}/responder`, headers: { cookie: viewerCookie }, payload: { decision: true }
    });
    expect(viewerTry.statusCode).toBe(403);
  });
});
