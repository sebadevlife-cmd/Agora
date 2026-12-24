import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/lib/ids.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { executeTool, type ToolResult } from "../src/modules/tools/service.ts";
import { departmentSeed } from "../src/packs/_shared/department.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";
import "../src/packs/ciberinteligencia/pack.ts";

const HOST_KEY_LINE = "odoo.ised.es ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAprueba";
const PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\nclave-de-prueba-ssh\n-----END OPENSSH PRIVATE KEY-----\n";

let t: TestContext;
let rt: Runtime;
let seba: RuntimeClient;
let julia: RuntimeClient;
let ana: RuntimeClient;
let cti: string;
let forma: string;

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  julia = client(t.app, await t.login("julia"));
  ana = client(t.app, await t.login("ana"));
  forma = t.seed.rooms.forma!;
  await departmentSeed("ciberinteligencia")!(t.db, t.seed);
  cti = t.seed.rooms.ciberinteligencia!;
  expect(cti).toBeTruthy();
}, 60_000);

afterAll(() => t.close());

const widgets = (body: any) => body.widgets as Array<Record<string, any>>;
const okSummary = (result: ToolResult): string => {
  if (!result.ok) throw new Error(`La tool falló: ${result.error.code}`);
  return result.summary ?? "";
};

describe("panel de mando por sala", () => {
  it("la sala de Ciberinteligencia arranca con servidores, hallazgos, controles y estado", async () => {
    const res = await seba.get(`/rooms/${cti}/panel`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.room).toMatchObject({ id: cti, pack: "ciberinteligencia", packLabel: "Ciberinteligencia" });
    expect(body.panel).toMatchObject({ enabled: true, hoverPreview: true, pack: "ciberinteligencia" });
    expect(body.canEdit).toBe(true);
    expect(body.canManage).toBe(true);
    expect(widgets(body).map((w) => w.kind)).toEqual(["servers", "cti.findings", "cti.rules", "status", "alerts"]);
    const servers = widgets(body).find((w) => w.kind === "servers")!;
    expect(servers.size).toBe("lg");
    expect(servers.data.servers).toEqual([]);
    expect(servers.data.empty).toContain("Todavía no hay servidores");
    expect(servers.data.note).toContain("bóveda");
    const rules = widgets(body).find((w) => w.kind === "cti.rules")!;
    expect(rules.data.controls).toEqual({ health: true, network: true, audit: true, forensic: true, inApp: true, email: false, webhook: false, diskPct: 92 });
    expect(body.catalog).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "servers", added: true }),
      expect.objectContaining({ kind: "usage", added: false })
    ]));
    expect(body.catalog.some((item: { kind: string }) => item.kind === "prospecting")).toBe(false);
  });

  it("una sala común recibe la plantilla general y no ofrece widgets de ciberinteligencia", async () => {
    const res = await seba.get(`/rooms/${forma}/panel`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.room.pack).toBe("default");
    expect(widgets(body).map((w) => w.kind)).toEqual(["status", "tasks", "artifacts", "activity"]);
    const kinds = body.catalog.map((item: { kind: string }) => item.kind);
    expect(kinds).toEqual(expect.arrayContaining(["status", "tasks", "alerts", "usage"]));
    expect(kinds).not.toContain("servers");
    expect(kinds).not.toContain("cti.rules");
    expect(kinds).not.toContain("prospecting");
  });

  it("aísla el panel entre organizaciones y exige membresía", async () => {
    expect((await ana.get(`/rooms/${cti}/panel`)).statusCode).toBe(404);
    const outsider = await t.login("vale");
    const res = await t.as(outsider).get(`/rooms/${cti}/panel`);
    expect(res.statusCode).toBe(404);
    expect((await ana.get(`/rooms/${forma}/panel`)).statusCode).toBe(404);
  });

  it("un editor agrega, modifica y quita widgets, y reset vuelve a la plantilla", async () => {
    const added = await julia.post(`/rooms/${cti}/panel/widgets`, { kind: "usage", title: "Gasto del mes", size: "md" });
    expect(added.statusCode).toBe(201);
    let body = added.json();
    const usage = widgets(body).find((w) => w.kind === "usage")!;
    expect(usage).toMatchObject({ title: "Gasto del mes", size: "md", source: "human" });
    expect(usage.data.metrics).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Gasto hoy" })]));

    const updated = await julia.put(`/rooms/${cti}/panel/widgets/${usage.id}`, { title: "Consumo", size: "lg" });
    expect(updated.statusCode).toBe(200);
    body = updated.json();
    expect(widgets(body).find((w) => w.kind === "usage")).toMatchObject({ title: "Consumo", size: "lg" });

    const removed = await julia.delete(`/rooms/${cti}/panel/widgets/${usage.id}`);
    expect(removed.statusCode).toBe(200);
    expect(widgets(removed.json()).some((w) => w.kind === "usage")).toBe(false);

    const rules = widgets(removed.json()).find((w) => w.kind === "cti.rules")!;
    const saved = await julia.put(`/rooms/${cti}/panel/widgets/${rules.id}`, {
      config: { diskPct: 95, email: true, health: false, inventado: "x" }
    });
    expect(saved.statusCode).toBe(200);
    const controls = widgets(saved.json()).find((w) => w.kind === "cti.rules")!.data.controls;
    expect(controls).toEqual({ health: false, network: true, audit: true, forensic: true, inApp: true, email: true, webhook: false, diskPct: 95 });

    const reset = await julia.post(`/rooms/${cti}/panel/reset`, {});
    expect(reset.statusCode).toBe(200);
    expect(widgets(reset.json()).map((w) => w.kind)).toEqual(["servers", "cti.findings", "cti.rules", "status", "alerts"]);
    expect(widgets(reset.json()).find((w) => w.kind === "cti.rules")!.data.controls.diskPct).toBe(92);
  });

  it("rechaza widgets fuera del catálogo de la sala y entradas inválidas", async () => {
    expect((await seba.post(`/rooms/${cti}/panel/widgets`, { kind: "prospecting" })).statusCode).toBe(400);
    expect((await seba.post(`/rooms/${cti}/panel/widgets`, { kind: "inventado" })).statusCode).toBe(400);
    expect((await seba.post(`/rooms/${forma}/panel/widgets`, { kind: "servers" })).statusCode).toBe(400);
    expect((await seba.put(`/rooms/${cti}/panel/widgets/${newId()}`, { title: "No existe" })).statusCode).toBe(404);
    expect((await seba.post(`/rooms/${cti}/panel/widgets`, { kind: "tasks", size: "xl" })).statusCode).toBe(400);
  });

  it("un agente configura el panel desde el chat con room.panel", async () => {
    const agentActor = (id: string) => ({ orgId: t.seed.orgId, principal: { type: "agent" as const, id } });
    const member = await t.db.query<{ principal_id: string }>(
      "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' LIMIT 1", [cti]
    );
    const agentId = member[0]!.principal_id;
    const run = (args: Record<string, unknown>): Promise<ToolResult> =>
      executeTool(rt, {
        toolId: "room.panel",
        args,
        actor: agentActor(agentId),
        roomId: cti,
        agentConfig: { toolIds: ["room.panel", "desk.find_tasks", "ssh.host_list", "ssh.host_register", "ssh.read"] }
      });

    const listed = await run({ action: "list" });
    expect(listed).toMatchObject({ ok: true });
    if (!listed.ok) throw new Error("list falló");
    expect((listed.data as any).widgets.map((w: any) => w.kind)).toContain("servers");

    const added = await run({ action: "add", widget: "usage", title: "Gasto del equipo", size: "md" });
    expect(added).toMatchObject({ ok: true });
    expect(okSummary(added)).toContain("usage");
    const [row] = await t.db.query<{ source: string; title: string }>(
      "SELECT source, title FROM room_panel_widget WHERE room_id = $1 AND kind = 'usage'", [cti]
    );
    expect(row).toMatchObject({ source: "agent", title: "Gasto del equipo" });

    const updated = await run({ action: "update", widget: "cti.rules", config: { diskPct: 93, webhook: true } });
    expect(updated).toMatchObject({ ok: true });
    const afterUpdate = await seba.get(`/rooms/${cti}/panel`);
    const controls = widgets(afterUpdate.json()).find((w) => w.kind === "cti.rules")!.data.controls;
    expect(controls).toMatchObject({ diskPct: 93, webhook: true, email: false });

    const removed = await run({ action: "remove", widget: "usage" });
    expect(removed).toMatchObject({ ok: true });
    expect(okSummary(removed)).toContain("Quité el widget usage");

    const missing = await run({ action: "remove", widget: "usage" });
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });

    const settings = await run({ action: "settings", hoverPreview: false });
    expect(settings).toMatchObject({ ok: true });
    expect((await seba.get(`/rooms/${cti}/panel`)).json().panel.hoverPreview).toBe(false);

    const reset = await run({ action: "reset" });
    expect(reset).toMatchObject({ ok: true });
    expect((await seba.get(`/rooms/${cti}/panel`)).json().panel.hoverPreview).toBe(false);
    expect(widgets((await seba.get(`/rooms/${cti}/panel`)).json()).some((w) => w.kind === "usage")).toBe(false);
  });

  it("conecta servidores desde el panel, muestra la clave de bóveda y permite deshabilitarlos", async () => {
    const created = await seba.post(`/rooms/${cti}/panel/servers`, {
      host: "odoo-ised",
      label: "Odoo de ISED",
      address: "odoo.ised.es",
      user: "root",
      knownHosts: HOST_KEY_LINE
    });
    expect(created.statusCode).toBe(201);
    const host = created.json().registeredHost;
    expect(host).toMatchObject({
      id: "odoo-ised", label: "Odoo de ISED", address: "odoo.ised.es", port: 22, user: "root",
      secretName: "ssh.odoo_ised", enabled: true, keyStored: false
    });
    expect(JSON.stringify(created.json())).not.toContain("AAAAC3NzaC1lZDI1NTE5AAAAprueba");

    let panel = (await seba.get(`/rooms/${cti}/panel`)).json();
    let serversWidget = widgets(panel).find((w) => w.kind === "servers")!;
    expect(serversWidget.data.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Registrados", value: "1" }),
      expect.objectContaining({ label: "Falta clave", value: "1", tone: "bad" })
    ]));
    expect(serversWidget.data.servers).toEqual([
      expect.objectContaining({ id: "odoo-ised", keyStored: false, secretName: "ssh.odoo_ised" })
    ]);

    const savedKey = await seba.put("/secrets/ssh.odoo_ised", { value: PEM, description: "Clave de lectura de Odoo" });
    expect(savedKey.statusCode).toBe(201);
    panel = (await seba.get(`/rooms/${cti}/panel`)).json();
    serversWidget = widgets(panel).find((w) => w.kind === "servers")!;
    expect(serversWidget.data.servers[0]).toMatchObject({ keyStored: true });
    expect(serversWidget.data.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Falta clave", value: "0", tone: "ok" })
    ]));

    const toggled = await seba.put(`/rooms/${cti}/panel/servers/odoo-ised`, { enabled: false });
    expect(toggled.statusCode).toBe(200);
    expect(widgets(toggled.json()).find((w) => w.kind === "servers")!.data.servers[0]).toMatchObject({ enabled: false });
    expect(JSON.stringify(toggled.json())).not.toContain("-----BEGIN OPENSSH PRIVATE KEY-----");

    const editorPanel = await julia.get(`/rooms/${cti}/panel`);
    expect(editorPanel.json()).toMatchObject({ canEdit: true, canManage: false });
    expect((await julia.post(`/rooms/${cti}/panel/servers`, {
      host: "otro-host", address: "otro.example.com", user: "root", knownHosts: "otro.example.com ssh-ed25519 AAAAC3prueba"
    })).statusCode).toBe(403);
    expect((await seba.post(`/rooms/${cti}/panel/servers`, {
      host: "Mal Nombre", address: "otro.example.com", user: "root", knownHosts: HOST_KEY_LINE
    })).statusCode).toBe(400);
    expect((await seba.put(`/rooms/${cti}/panel/servers/no-existe`, { enabled: false })).statusCode).toBe(404);
  });

  it("los widgets leen avisos, tareas y piezas reales de la sala", async () => {
    const projectId = newId();
    const owner = t.seed.users.seba!;
    await t.db.query(
      "INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id) VALUES ($1, $2, $3, 'Proyecto de prueba', 'human', $4)",
      [projectId, t.seed.orgId, forma, owner]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, sequence)
       VALUES ($1, $2, $3, 'Revisar el servidor', 'revisar el servidor', 'bloqueado', 'human', $4, 1)`,
      [newId(), projectId, forma, owner]
    );
    await t.db.query(
      `INSERT INTO alert (id, org_id, room_id, kind, severity, title, reason, dedupe_key)
       VALUES ($1, $2, $3, 'review', 'action', 'Falta la credencial del servidor', 'Cargá la credencial en la bóveda.', $4)`,
      [newId(), t.seed.orgId, forma, `panel-test:${newId()}`]
    );

    const before = (await seba.get(`/rooms/${forma}/panel`)).json();
    expect(before.catalog.some((item: { kind: string; added: boolean }) => item.kind === "alerts" && !item.added)).toBe(true);

    const withAlerts = await seba.post(`/rooms/${forma}/panel/widgets`, { kind: "alerts" });
    expect(withAlerts.statusCode).toBe(201);
    const panel = withAlerts.json();
    const tasks = widgets(panel).find((w) => w.kind === "tasks")!;
    expect(tasks.data.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Bloqueadas", value: "1", tone: "bad" })
    ]));
    expect(tasks.data.items[0]).toMatchObject({ title: "Revisar el servidor", badge: "bloqueado", tone: "bad" });
    const alerts = widgets(panel).find((w) => w.kind === "alerts")!;
    expect(alerts.data.items[0]).toMatchObject({ title: "Falta la credencial del servidor", badge: "Acción" });
    expect(alerts.data.metrics[0]).toMatchObject({ label: "Avisos abiertos", value: "1" });
  });

  it("expone el pulso de la barra superior: servicios supervisados y emergencias accionables", async () => {
    const formaPulse = await seba.get(`/rooms/${forma}/panel/pulse`);
    expect(formaPulse.statusCode).toBe(200);
    const fp = formaPulse.json();
    expect(fp.serversInPanel).toBe(false);
    expect(fp.services).toEqual([expect.objectContaining({ id: "odoo-ised", label: "Odoo de ISED", state: "off" })]);
    expect(fp.emergency).toMatchObject({ active: true, count: 1 });
    expect(fp.emergency.alerts[0]).toMatchObject({
      title: "Falta la credencial del servidor",
      detail: "Cargá la credencial en la bóveda."
    });
    expect(JSON.stringify(fp)).not.toContain("BEGIN OPENSSH PRIVATE KEY");

    const ctiPulse = (await seba.get(`/rooms/${cti}/panel/pulse`)).json();
    expect(ctiPulse.serversInPanel).toBe(true);
    expect(ctiPulse.services).toEqual([expect.objectContaining({ id: "odoo-ised", state: "off" })]);
    expect(ctiPulse.emergency).toEqual({ active: false, count: 0, alerts: [] });

    const infoId = newId();
    await t.db.query(
      `INSERT INTO alert (id, org_id, room_id, kind, severity, title, reason, dedupe_key)
       VALUES ($1, $2, $3, 'project_done', 'info', 'Proyecto terminado', 'Sólo es un resumen.', $4)`,
      [infoId, t.seed.orgId, cti, `pulse-info:${infoId}`]
    );
    expect((await seba.get(`/rooms/${cti}/panel/pulse`)).json().emergency).toEqual({ active: false, count: 0, alerts: [] });

    const alertId = newId();
    await t.db.query(
      `INSERT INTO alert (id, org_id, room_id, kind, severity, title, reason, needed, dedupe_key)
       VALUES ($1, $2, $3, 'missing_means', 'action', '[ALERT] Odoo ISED (159.69.44.204)', 'Disco al 94 % en /var/lib/docker.', 'Revisá el disco del servidor.', $4)`,
      [alertId, t.seed.orgId, cti, `pulse-action:${alertId}`]
    );
    const emergency = (await seba.get(`/rooms/${cti}/panel/pulse`)).json().emergency;
    expect(emergency).toMatchObject({ active: true, count: 1 });
    expect(emergency.alerts[0]).toMatchObject({
      id: alertId,
      title: "[ALERT] Odoo ISED (159.69.44.204)",
      detail: "Disco al 94 % en /var/lib/docker.",
      needed: "Revisá el disco del servidor."
    });

    expect((await julia.get(`/rooms/${cti}/panel/pulse`)).statusCode).toBe(200);
    expect((await ana.get(`/rooms/${cti}/panel/pulse`)).statusCode).toBe(404);
  });
});
