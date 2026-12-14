import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import * as rooms from "../src/modules/rooms/service.ts";
import { nextRun, parseCron, upcoming, wallToInstant } from "../src/modules/schedules/cron.ts";
import { legacyRoutines, resolveWorkflowKey } from "../src/modules/schedules/seed.ts";
import { jitterFor, tick } from "../src/modules/schedules/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

const next = (cron: string, tz: string, after: string) => nextRun(parseCron(cron), tz, new Date(after))?.toISOString();

describe("cron con zonas IANA y cambios de hora", () => {
  it("evalúa en la zona pedida (Europe/Madrid por defecto en la API)", () => {
    expect(next("0 9 * * *", "Europe/Madrid", "2026-01-15T10:00:00Z")).toBe("2026-01-16T08:00:00.000Z");
    expect(next("0 9 * * *", "Europe/Madrid", "2026-07-15T10:00:00Z")).toBe("2026-07-16T07:00:00.000Z");
    expect(next("0 9 * * 1-5", "Europe/Madrid", "2026-11-27T09:00:00Z")).toBe("2026-11-30T08:00:00.000Z");
    expect(next("@hourly", "UTC", "2026-01-01T10:15:00Z")).toBe("2026-01-01T11:00:00.000Z");
    expect(next("0 0 1,15 * MON", "UTC", "2026-06-01T12:00:00Z")).toBe("2026-06-08T00:00:00.000Z");
  });

  it("primavera en Madrid: la hora que no existe corre una vez, en el primer instante válido", () => {
    // 29/03/2026: 02:00 CET → 03:00 CEST (01:00Z). 02:30 no existe → 03:30 CEST.
    expect(next("30 2 * * *", "Europe/Madrid", "2026-03-28T12:00:00Z")).toBe("2026-03-29T01:30:00.000Z");
    expect(next("30 2 * * *", "Europe/Madrid", "2026-03-29T01:30:00Z")).toBe("2026-03-30T00:30:00.000Z");
    expect(next("0 9 * * *", "Europe/Madrid", "2026-03-28T09:00:00Z")).toBe("2026-03-29T07:00:00.000Z");
    expect(wallToInstant(Date.UTC(2026, 2, 29, 2, 30), "Europe/Madrid")).toBe(Date.UTC(2026, 2, 29, 1, 30));
  });

  it("otoño en Madrid: la hora repetida corre sólo en la primera pasada", () => {
    // 25/10/2026: 03:00 CEST → 02:00 CET (01:00Z). 02:30 ocurre a las 00:30Z y a las 01:30Z.
    expect(next("30 2 * * *", "Europe/Madrid", "2026-10-24T12:00:00Z")).toBe("2026-10-25T00:30:00.000Z");
    expect(next("30 2 * * *", "Europe/Madrid", "2026-10-25T00:30:00Z")).toBe("2026-10-26T01:30:00.000Z");
    const slots = upcoming(parseCron("*/30 * * * *"), "Europe/Madrid", new Date("2026-10-25T00:00:00Z"), 4).map((d) => d.toISOString());
    expect(slots).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-25T02:00:00.000Z", "2026-10-25T02:30:00.000Z", "2026-10-25T03:00:00.000Z"]);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it("America/New_York en ambos cambios", () => {
    // 08/03/2026: 02:00 EST → 03:00 EDT (07:00Z).
    expect(next("0 2 * * *", "America/New_York", "2026-03-07T12:00:00Z")).toBe("2026-03-08T07:00:00.000Z");
    expect(next("0 2 * * *", "America/New_York", "2026-03-08T07:00:00Z")).toBe("2026-03-09T06:00:00.000Z");
    // 01/11/2026: 02:00 EDT → 01:00 EST (06:00Z). 01:30 ocurre a las 05:30Z y a las 06:30Z.
    expect(next("30 1 * * *", "America/New_York", "2026-10-31T12:00:00Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z")).toBe("2026-11-02T06:30:00.000Z");
  });

  it("rechaza expresiones mal formadas y el desfase es determinista y acotado", () => {
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("* * *")).toThrow();
    expect(jitterFor("schedule:x:2026", 60)).toBe(jitterFor("schedule:x:2026", 60));
    expect(jitterFor("schedule:x:2026", 60)).toBeLessThan(60_000);
    expect(jitterFor("schedule:x:2026", 0)).toBe(0);
  });

  it("las rutinas heredadas se resuelven contra los workflows disponibles", () => {
    const routine = legacyRoutines.find((r) => r.seedKey === "legacy:resumen-diario")!;
    expect(resolveWorkflowKey(routine, [{ key: "daily-digest", name: "Digest" }])).toBe("daily-digest");
    expect(resolveWorkflowKey(routine, [{ key: "x", name: "Resumen diario del equipo" }])).toBe("x");
    expect(resolveWorkflowKey(routine, [{ key: "otra", name: "Otra cosa" }])).toBeNull();
  });
});

let t: TestContext;
let app: FastifyInstance;
let seba: RuntimeClient;
let sebaCookie: string;
let forma: string;
const WORKFLOW = "revision-con-aprobacion";

const rt = () => runtimeOf(app.agora);
const runsOf = async (scheduleId: string) =>
  (await seba.get(`/rooms/${forma}/schedules/${scheduleId}/runs?limit=50`)).json().runs as Array<{ status: string; trigger: string; slotAt: string; workflowRunId: string | null; agentJobId: string | null }>;

async function restart() {
  await app.close();
  app = await buildApp({ config: t.config, db: t.db });
  await app.ready();
  seba = client(app, sebaCookie);
}

async function create(body: Record<string, unknown>) {
  const res = await seba.post(`/rooms/${forma}/schedules`, body);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().schedule as { id: string; nextRunAt: string; timezone: string; upcoming: string[] };
}

beforeAll(async () => {
  t = await createTestContext();
  app = t.app;
  sebaCookie = await t.login("seba");
  seba = client(app, sebaCookie);
  forma = t.seed.rooms.forma!;
  await rooms.addMembers(t.db, t.actor("seba"), forma, [{ type: "human", id: t.seed.users.vale!, role: "viewer" }]);
});
afterAll(async () => {
  await app.close();
  await t.db.close();
});

describe("API de rutinas", () => {
  it("crea, valida, lista, edita, pausa y borra", async () => {
    const preview = (await seba.get(`/schedules/preview?cron=${encodeURIComponent("0 9 * * 1-5")}`)).json();
    expect(preview.timezone).toBe("Europe/Madrid");
    expect(preview.upcoming).toHaveLength(5);

    const bad = await seba.post(`/rooms/${forma}/schedules`, { name: "Mal", cron: "0 25 * * *", target: { type: "workflow", workflowId: WORKFLOW } });
    expect(bad.json().error.code).toBe("invalid_cron");
    const badTz = await seba.post(`/rooms/${forma}/schedules`, { name: "Mal", cron: "0 9 * * *", timezone: "Marte/Olympus", target: { type: "workflow", workflowId: WORKFLOW } });
    expect(badTz.json().error.code).toBe("invalid_timezone");
    const vale = client(app, await t.login("vale"));
    expect((await vale.post(`/rooms/${forma}/schedules`, { name: "No", cron: "0 9 * * *", target: { type: "workflow", workflowId: WORKFLOW } })).statusCode).toBe(403);

    const schedule = await create({ name: "Revisión semanal", cron: "0 9 * * 1", target: { type: "workflow", workflowId: WORKFLOW, inputs: { pedido: "Revisá la paleta" } } });
    expect(schedule.timezone).toBe("Europe/Madrid");
    expect(schedule.upcoming).toHaveLength(3);
    expect(new Date(schedule.nextRunAt).getTime()).toBeGreaterThan(Date.now());

    const listed = (await seba.get(`/rooms/${forma}/schedules`)).json().schedules;
    expect(listed.map((s: { id: string }) => s.id)).toContain(schedule.id);
    expect((await vale.get(`/rooms/${forma}/schedules`)).statusCode).toBe(200);

    const edited = (await seba.put(`/rooms/${forma}/schedules/${schedule.id}`, { cron: "0 10 * * 1", timezone: "America/New_York" })).json().schedule;
    expect(edited).toMatchObject({ cron: "0 10 * * 1", timezone: "America/New_York" });
    const paused = (await seba.post(`/rooms/${forma}/schedules/${schedule.id}/pause`)).json().schedule;
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null });
    const resumed = (await seba.post(`/rooms/${forma}/schedules/${schedule.id}/resume`)).json().schedule;
    expect(resumed.nextRunAt).not.toBeNull();
    expect((await seba.delete(`/rooms/${forma}/schedules/${schedule.id}`)).statusCode).toBe(204);
    expect((await seba.get(`/rooms/${forma}/schedules/${schedule.id}`)).statusCode).toBe(404);
  });
});

describe("planificador", () => {
  it("dispara cada franja una sola vez, también tras reiniciar o con pulsos en paralelo", async () => {
    const schedule = await create({ name: "Cada minuto", cron: "* * * * *", target: { type: "workflow", workflowId: WORKFLOW, inputs: { pedido: "Pasalo a verde" } } });
    const slot = new Date(schedule.nextRunAt);
    const now = new Date(slot.getTime() + 1000);

    const [a, b] = await Promise.all([tick(rt(), now), tick(rt(), now)]);
    expect([...a, ...b].filter((run) => run.schedule_id === schedule.id)).toHaveLength(1);
    await restart();
    expect((await tick(rt(), now)).filter((run) => run.schedule_id === schedule.id)).toHaveLength(0);

    let runs = await runsOf(schedule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "queued", trigger: "cron", slotAt: slot.toISOString() });
    const [event] = await t.db.query<{ payload: any }>("SELECT payload FROM event_outbox WHERE type = 'schedule.triggered' AND room_id = $1 ORDER BY id DESC LIMIT 1", [forma]);
    expect(event!.payload).toMatchObject({ schedule: { id: schedule.id, timezone: "Europe/Madrid" }, run: { status: "queued" } });

    // El trabajo encolado sobrevive al reinicio y arranca un único workflow (la franja es
    // futura respecto del reloj real: se adelanta el trabajo para no esperar).
    await t.db.query("UPDATE job SET run_at = now() WHERE kind = 'schedule.fire' AND status = 'queued'");
    await rt().queue.drain();
    runs = await runsOf(schedule.id);
    expect(runs[0]!.status).toBe("started");
    const [{ n }] = await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM workflow_run WHERE id = $1", [runs[0]!.workflowRunId]) as [{ n: number }];
    expect(n).toBe(1);

    // Siguiente franja con el workflow anterior esperando aprobación: se saltea.
    const [wf] = await t.db.query<{ status: string }>("SELECT status FROM workflow_run WHERE id = $1", [runs[0]!.workflowRunId]);
    expect(["running", "waiting"]).toContain(wf!.status);
    const skipped = (await tick(rt(), new Date(slot.getTime() + 61_000))).filter((run) => run.schedule_id === schedule.id);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.status).toBe("skipped_overlap");
    expect(skipped[0]!.job_id).toBeNull();

    await seba.post(`/rooms/${forma}/schedules/${schedule.id}/pause`);
  });

  it("con overlap = allow, la franja siguiente corre igual", async () => {
    const schedule = await create({ name: "Solapable", cron: "* * * * *", overlap: "allow", target: { type: "workflow", workflowId: WORKFLOW, inputs: { pedido: "Otra vuelta" } } });
    const slot = new Date(schedule.nextRunAt).getTime();
    await tick(rt(), new Date(slot + 1000));
    const second = (await tick(rt(), new Date(slot + 61_000))).filter((run) => run.schedule_id === schedule.id);
    expect(second.map((run) => run.status)).toEqual(["queued"]);
    await seba.post(`/rooms/${forma}/schedules/${schedule.id}/pause`);
  });

  it("franjas perdidas: skip las registra sin correr; run_once corre una sola vez", async () => {
    const skip = await create({ name: "Diaria skip", cron: "0 9 * * *", target: { type: "workflow", workflowId: WORKFLOW, inputs: { pedido: "a" } } });
    const once = await create({ name: "Diaria una vez", cron: "0 9 * * *", catchUp: "run_once", target: { type: "workflow", workflowId: WORKFLOW, inputs: { pedido: "b" } } });
    const slot = new Date(skip.nextRunAt).getTime();
    const now = new Date(slot + 2 * 86_400_000 + 3_600_000);
    const runs = await tick(rt(), now);

    const skipped = runs.filter((run) => run.schedule_id === skip.id);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ status: "skipped_catch_up", trigger: "catch_up", job_id: null });
    const caught = runs.filter((run) => run.schedule_id === once.id);
    expect(caught).toHaveLength(1);
    expect(caught[0]).toMatchObject({ status: "queued", trigger: "catch_up" });
    expect(new Date(caught[0]!.run_at).getTime()).toBe(now.getTime());

    const after = (await seba.get(`/rooms/${forma}/schedules/${skip.id}`)).json().schedule;
    expect(new Date(after.nextRunAt).getTime()).toBe(nextRun(parseCron("0 9 * * *"), "Europe/Madrid", now)!.getTime());
    expect(after.lastSlotAt).toBe(new Date(slot + 2 * 86_400_000).toISOString());
    for (const s of [skip, once]) await seba.post(`/rooms/${forma}/schedules/${s.id}/pause`);
  });

  it("ejecución manual de una tarea de agente con historial", async () => {
    const schedule = await create({ name: "Resumen de Clara", cron: "0 18 * * 5", target: { type: "agent_task", agentId: t.seed.agents.clara, instruction: "Resumí la semana de la sala." } });
    const res = await seba.post(`/rooms/${forma}/schedules/${schedule.id}/run`);
    expect(res.statusCode).toBe(202);
    expect(res.json().run).toMatchObject({ trigger: "manual", status: "queued" });
    await rt().queue.drain();
    const [run] = await runsOf(schedule.id);
    expect(run).toMatchObject({ trigger: "manual", status: "started" });
    expect(run!.agentJobId).toBeTruthy();
    const bad = await seba.post(`/rooms/${forma}/schedules`, { name: "x", cron: "0 9 * * *", target: { type: "agent_task", agentId: t.seed.agents.ana ?? "00000000-0000-4000-8000-000000000000", instruction: "x" } });
    expect(bad.json().error.code).toBe("invalid_agent");
  });
});
