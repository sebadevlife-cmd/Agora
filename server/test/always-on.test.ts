import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool } from "../src/modules/tools/service.ts";
import { agreesToWork, drainInbox, failTaskWake, inferOutcome, isStall, parsePauseDecision, pauseDelta, planNeedsWatch, planUpdates, rescueStalls, splitBuildTasks, watchAgreement, watchPause, watchProjects, watchTasks } from "../src/modules/always-on/service.ts";
import { afterTaskTurn } from "../src/modules/alerts/lifecycle.ts";
import { newId } from "../src/lib/ids.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;

beforeAll(async () => {
  t = await createTestContext();
}, 60_000);
afterAll(async () => {
  await t.close();
});

it("el diff de la muestra no manda el chat que ya se vio", () => {
  expect(pauseDelta(undefined, "Ana: hola").unchanged).toBe(false);
  expect(pauseDelta("Ana: hola", "Ana: hola").unchanged).toBe(true);
  const next = pauseDelta("Ana: hola", "Ana: hola\nTeo: listo");
  expect(next.unchanged).toBe(false);
  expect(next.delta).toBe("Teo: listo");
});

describe("always-on", () => {
  it("un cierre vacío no entra a la sala", () => {
    expect(inferOutcome("")).toBe("silent");
    expect(inferOutcome("Listo.")).toBe("silent");
    expect(inferOutcome("Hay un PR para revisar.")).toBe("message");
  });

  it("guarda memoria, encola un evento una sola vez y despierta de a una sesión", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.tecnologia!;
    const agentId = t.seed.agents.teo!;
    const seba = t.as(await t.login("seba"));

    const note = await executeTool(runtime, {
      toolId: "memory.write",
      args: { path: "notas/piloto", content: "La API todavía no tiene el corte de meet." },
      actor: t.actor("teo"),
      roomId
    });
    expect(note).toMatchObject({ ok: true });
    const listed = await executeTool(runtime, { toolId: "memory.list", args: {}, actor: t.actor("teo"), roomId });
    expect(listed.ok && listed.data).toMatchObject({ notes: [{ path: "notas/piloto" }] });

    const first = await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Revisar el plan técnico",
      idempotencyKey: "wake-1"
    });
    const again = await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Revisar el plan técnico",
      idempotencyKey: "wake-1"
    });
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json().event.id).toBe(first.json().event.id);

    await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Segundo evento",
      idempotencyKey: "wake-2"
    });

    const firstDrain = await drainInbox(runtime);
    expect(firstDrain.claimed).toBe(1);
    const pending = await t.db.query<{ status: string }>(
      "SELECT status FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 ORDER BY created_at",
      [roomId, agentId]
    );
    expect(pending.map((row) => row.status)).toEqual(["claimed", "pending"]);

    await runtime.queue.drain();
    const after = await t.db.query<{ status: string }>("SELECT status FROM agent_inbox WHERE idempotency_key = 'wake-1'");
    expect(after[0]?.status).toBe("done");
    const messages = await t.db.query<{ text: string }>(
      "SELECT text FROM message WHERE room_id = $1 AND author_id = $2 ORDER BY seq DESC LIMIT 1",
      [roomId, agentId]
    );
    expect(messages[0]?.text.length).toBeGreaterThan(0);

    const timer = await seba.post(`/rooms/${roomId}/agents/${agentId}/timers`, {
      name: "Seguimiento",
      instruction: "Preguntar si el plan técnico quedó cerrado.",
      fireAt: new Date(Date.now() - 1000).toISOString(),
      idempotencyKey: "timer-1"
    });
    expect(timer.statusCode).toBe(201);

    for (let i = 0; i < 4; i += 1) {
      await drainInbox(runtime);
      await runtime.queue.drain();
    }
    const left = await t.db.query<{ status: string }>(
      "SELECT status FROM agent_inbox WHERE room_id = $1 AND status <> 'done'",
      [roomId]
    );
    expect(left).toEqual([]);
    const fired = await t.db.query<{ status: string }>("SELECT status FROM agent_timer WHERE idempotency_key = 'timer-1'");
    expect(fired[0]?.status).toBe("fired");
  });

  it("el centinela retoma un cierre cortado y no lo duplica", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    expect(isStall("Usé 3 herramientas y no dejé una conclusión.")).toBe(true);
    expect(isStall("En un momento te comparto el resultado en la mesa.")).toBe(true);
    expect(isStall("Dejé el plan en la mesa.")).toBe(false);
    const tasks = splitBuildTasks("Tarea: Implementar el opacador en el backend.\nTarea: Armar las tarjetas A2UI de la interfaz.\n1. Auditoría y diseño: dejar la spec.");
    expect(tasks.backend.some((line) => line.includes("opacador"))).toBe(true);
    expect(tasks.frontend.some((line) => line.includes("A2UI"))).toBe(true);
    expect(tasks.backend.some((line) => line.includes("Auditoría"))).toBe(true);
    expect(agreesToWork("ok hagámoslo")).toBe(true);
    expect(agreesToWork("Dale, arranquemos con el reel.")).toBe(true);
    expect(agreesToWork("ok")).toBe(false);
    expect(agreesToWork("se me ocurre un video sobre la oficina agéntica")).toBe(false);
    expect(planNeedsWatch(["Tarea: Implementar el opacador — en curso", "Avance: sigue en el backend"])).toBe(true);
    expect(planNeedsWatch(["Tarea: Implementar el opacador — listo"])).toBe(false);
    const updates = planUpdates(
      ["Tarea: Implementar el opacador y el dispatcher en el servidor."],
      [{ slug: "fullstack", text: "Quedó implementado el opacador y el dispatcher." }]
    );
    expect(updates[0]).toContain("— listo");
    expect(updates[1]).toContain("fullstack");
    const nested = planUpdates(
      ["Tarea: Diseñar el flujo de mensajería para WhatsApp con opciones de agendamiento y links directos."],
      [{
        slug: "fullstack",
        text: "Tarea: Diseñar el flujo de mensajería para WhatsApp — en curso\nAvance: Revisé el estado del sandbox.\nQuedó implementado el flujo de mensajería para WhatsApp."
      }]
    );
    expect(nested.join("\n")).not.toMatch(/Avance:.*(?:Tarea:|Avance:)/s);
    expect(nested.filter((line) => line.startsWith("Tarea:")).length).toBe(1);
    expect(planUpdates([...nested], [{ slug: "fullstack", text: nested.join("\n") }])).toEqual([]);
    const stallId = newId();
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text, created_at)
       VALUES ($1, $2, 'agent', $3, 'Usé 3 herramientas y no dejé una conclusión.', now())`,
      [stallId, roomId, agentId]
    );
    const later = new Date(Date.now() + 60_000);
    expect(await rescueStalls(runtime, later)).toBe(1);
    expect(await rescueStalls(runtime, later)).toBe(0);
    const inbox = await t.db.query<{ summary: string; status: string }>(
      "SELECT summary, status FROM agent_inbox WHERE idempotency_key = $1",
      [`sentinel:${stallId}`]
    );
    expect(inbox[0]).toMatchObject({ summary: "Centinela", status: "pending" });
    await drainInbox(runtime, later);
    const claimed = await t.db.query<{ status: string }>(
      "SELECT status FROM agent_inbox WHERE idempotency_key = $1",
      [`sentinel:${stallId}`]
    );
    expect(claimed[0]?.status).toBe("claimed");
  });

  it("un sí sin tareas despierta a quien venía armando el trabajo", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.tecnologia!;
    const agentId = t.seed.agents.teo!;
    const later = new Date(Date.now() + 5 * 60_000);
    const agreedAt = new Date(later.getTime() - 3 * 60_000);
    const humanId = newId();
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text, created_at)
       VALUES ($1, $2, 'agent', $3, 'Dejé el guion del reel. Quedo a la espera de la revisión.', $4)`,
      [newId(), roomId, agentId, new Date(agreedAt.getTime() - 60_000)]
    );
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text, created_at)
       VALUES ($1, $2, 'human', $3, 'ok hagámoslo', $4)`,
      [humanId, roomId, t.seed.users.seba, agreedAt]
    );
    expect(await watchAgreement(runtime, later)).toBe(1);
    expect(await watchAgreement(runtime, later)).toBe(0);
    const inbox = await t.db.query<{ summary: string; detail: string }>(
      "SELECT summary, detail FROM agent_inbox WHERE idempotency_key = $1",
      [`acuerdo:${humanId}`]
    );
    expect(inbox[0]?.summary).toBe("Acuerdo sin plan");
    expect(inbox[0]?.detail).toContain("Tarea:");
  });

  it("una aprobación en espera no frena la bandeja del agente", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.tecnologia!;
    const agentId = t.seed.agents.teo!;
    await t.db.query("UPDATE job SET status = 'cancelled' WHERE room_id = $1 AND agent_id = $2 AND status IN ('queued', 'running', 'waiting')", [roomId, agentId]);
    await t.db.query("UPDATE agent_inbox SET status = 'done' WHERE room_id = $1 AND agent_id = $2 AND status IN ('pending', 'claimed')", [roomId, agentId]);
    const waitingJob = newId();
    await t.db.query(
      `INSERT INTO job (id, org_id, room_id, agent_id, kind, idempotency_key, status, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, 'agent.task', $5, 'waiting', 'agent', $4)`,
      [waitingJob, t.seed.orgId, roomId, agentId, `waiting-${waitingJob}`]
    );
    const seba = t.as(await t.login("seba"));
    const sent = await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Trabajo mientras espera una aprobación",
      idempotencyKey: `wait-claim-${waitingJob}`
    });
    expect(sent.statusCode).toBe(201);
    const drained = await drainInbox(runtime);
    expect(drained.claimed).toBeGreaterThanOrEqual(1);
    await t.db.query("UPDATE job SET status = 'cancelled' WHERE id = $1", [waitingJob]);
  });

  it("a los 150 segundos un modelo decide una sola vez por pausa", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const later = new Date(Date.now() + 20 * 60_000);
    const spoken = new Date(later.getTime() - 160_000);
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text, created_at)
       VALUES ($1, $2, 'agent', $3, 'Voy a aplicar el ajuste y vuelvo con el resultado.', $4)`,
      [newId(), roomId, t.seed.agents.teo, spoken]
    );
    let calls = 0;
    const decide = async () => {
      calls += 1;
      return { decision: "wake" as const, reason: "prometió el ajuste y no volvió", wakes: [{ name: "teo", instruction: "Aplicá el ajuste y dejá el resultado." }] };
    };
    for (let i = 0; i < 8; i += 1) await watchPause(runtime, later, decide);
    const inbox = await t.db.query<{ summary: string; status: string }>(
      "SELECT summary, status FROM agent_inbox WHERE room_id = $1 AND summary = 'Centinela de pausa'",
      [roomId]
    );
    expect(inbox[0], `llamadas al modelo: ${calls}`).toMatchObject({ summary: "Centinela de pausa", status: "pending" });
    const reviewed = calls;
    await watchPause(runtime, later, decide);
    expect(calls).toBe(reviewed);

    const again = new Date(later.getTime() + 60_000);
    await t.db.query(
      `INSERT INTO message (id, room_id, author_type, author_id, text, created_at)
       VALUES ($1, $2, 'human', $3, '¿y?', $4)`,
      [newId(), roomId, t.seed.users.seba, again]
    );
    expect(await watchPause(runtime, new Date(again.getTime() + 60_000), decide)).toBe(0);
    expect(await watchPause(runtime, new Date(again.getTime() + 160_000), decide)).toBe(1);
    expect(calls).toBe(reviewed + 1);
  });

  it("si el modelo deja la sala dormida, nadie se despierta", () => {
    const parsed = parsePauseDecision('{"decision":"sleep","reason":"espera la aprobación de Seba","wakes":[]}');
    expect(parsed.decision).toBe("sleep");
    expect(parsePauseDecision("no es json").decision).toBe("sleep");
    expect(parsePauseDecision('{"decision":"wake","reason":"falta el ajuste","wakes":[{"name":"Quique","instruction":"Corré la prueba."}]}').wakes[0]?.name).toBe("Quique");
  });

  it("el despertar de la mesa continúa la tarea del agente", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    await t.db.query("UPDATE job SET status = 'cancelled' WHERE room_id = $1 AND agent_id = $2 AND status IN ('queued', 'running', 'waiting')", [roomId, agentId]);
    await t.db.query("UPDATE agent_inbox SET status = 'done' WHERE room_id = $1 AND agent_id = $2 AND status IN ('pending', 'claimed')", [roomId, agentId]);
    await t.db.query("UPDATE agent_timer SET status = 'cancelled' WHERE room_id = $1 AND agent_id = $2 AND status = 'armed'", [roomId, agentId]);
    const projectId = newId();
    const taskId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
       VALUES ($1, $2, $3, 'Proyecto del ciclo', 'agent', $4)`,
      [projectId, t.seed.orgId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id)
       VALUES ($1, $2, $3, 'Terminar la tarea del ciclo', 'terminar la tarea del ciclo', 'en curso', 'agent', $4)`,
      [taskId, projectId, roomId, agentId]
    );
    const seba = t.as(await t.login("seba"));
    const sent = await seba.post(`/rooms/${roomId}/agents/${agentId}/inbox`, {
      summary: "Tu tarea", detail: "Seguí con la tarea.", idempotencyKey: `tu-tarea-${taskId}`
    });
    expect(sent.statusCode).toBe(201);
    let idle = 0;
    for (let i = 0; i < 3 && idle === 0; i += 1) {
      await drainInbox(runtime);
      await runtime.queue.drain();
      const [task] = await t.db.query<{ idle_turns: number }>("SELECT idle_turns FROM desk_task WHERE id = $1", [taskId]);
      idle = task?.idle_turns ?? 0;
    }
    expect(idle).toBeGreaterThan(0);
  });

  it("cambiar el modo de la sala ajusta las herramientas sin apagar las puertas duras", async () => {
    const seba = t.as(await t.login("seba"));
    const roomId = t.seed.rooms.web!;
    const tools = ["github.commit_files", "github.merge_pr", "deploy.trigger"];
    const settings = async () => new Map((await t.db.query<{ tool_id: string; requires_approval: boolean }>(
      "SELECT tool_id, requires_approval FROM room_tool_setting WHERE room_id = $1 AND tool_id = ANY($2::text[])",
      [roomId, tools]
    )).map((row) => [row.tool_id, row.requires_approval]));

    expect((await seba.post(`/rooms/${roomId}/pulse/autonomy`, { level: "supervised" })).statusCode).toBe(200);
    let rows = await settings();
    expect(rows.get("github.commit_files")).toBe(true);
    expect(rows.get("github.merge_pr")).toBe(true);
    expect(rows.get("deploy.trigger")).toBe(true);

    await seba.post(`/rooms/${roomId}/pulse/autonomy`, { level: "semi" });
    rows = await settings();
    expect(rows.get("github.commit_files")).toBe(false);
    expect(rows.get("github.merge_pr")).toBe(true);
    expect(rows.get("deploy.trigger")).toBe(true);

    await seba.post(`/rooms/${roomId}/pulse/autonomy`, { level: "autonomous" });
    rows = await settings();
    expect(rows.get("github.commit_files")).toBe(false);
    expect(rows.get("github.merge_pr")).toBe(true);
    expect(rows.get("deploy.trigger")).toBe(true);
  });

  it("detener los procesos cancela también los temporizadores armados", async () => {
    const seba = t.as(await t.login("seba"));
    const roomId = t.seed.rooms.tecnologia!;
    const agentId = t.seed.agents.teo!;
    const timer = await seba.post(`/rooms/${roomId}/agents/${agentId}/timers`, {
      name: "Control", instruction: "Revisar la tarea.",
      fireAt: new Date(Date.now() + 3600_000).toISOString(), idempotencyKey: "timer-stop-check"
    });
    expect(timer.statusCode).toBe(201);
    const stopped = await seba.post(`/rooms/${roomId}/pulse/stop`, {});
    expect(stopped.statusCode).toBe(200);
    const [row] = await t.db.query<{ status: string }>("SELECT status FROM agent_timer WHERE idempotency_key = 'timer-stop-check'");
    expect(row?.status).toBe("cancelled");
  });

  it("el tope de vigilancia no deja la tarea bloqueada sin aviso", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    const projectId = newId();
    const taskId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, 'Proyecto trabado', 'agent', $4, 'activo')`,
      [projectId, t.seed.orgId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, block_kind, block_reason)
       VALUES ($1, $2, $3, 'Tarea trabada', 'tarea trabada', 'bloqueado', 'agent', $4, 'stuck', 'Sin salida')`,
      [taskId, projectId, roomId, agentId]
    );
    for (let i = 0; i < 3; i += 1) {
      await t.db.query(
        `INSERT INTO agent_inbox (id, org_id, room_id, agent_id, source, summary, detail, idempotency_key, status, created_by_type, created_by_id)
         VALUES ($1, $2, $3, $4, 'schedule', 'Próximo paso', 'Pedido previo', $5, 'done', 'agent', $4)`,
        [newId(), t.seed.orgId, roomId, agentId, `prev-next-step-${i}-${taskId}`]
      );
    }
    await watchTasks(runtime, new Date());
    const alerts = await t.db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM alert WHERE project_id = $1 AND status = 'open'", [projectId]
    );
    expect(alerts.some((row) => row.dedupe_key.startsWith("blocked:"))).toBe(true);
  });

  it("el tope de control de proyecto avisa a una persona", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    const projectId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, 'Proyecto sin control', 'agent', $4, 'activo')`,
      [projectId, t.seed.orgId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id)
       VALUES ($1, $2, $3, 'Tarea sin control', 'tarea sin control', 'pendiente', 'agent', $4)`,
      [newId(), projectId, roomId, agentId]
    );
    for (let i = 0; i < 3; i += 1) {
      await t.db.query(
        `INSERT INTO agent_inbox (id, org_id, room_id, agent_id, source, summary, detail, idempotency_key, status, created_by_type, created_by_id)
         VALUES ($1, $2, $3, $4, 'schedule', 'Control de proyecto', 'Pedido previo', $5, 'done', 'agent', $4)`,
        [newId(), t.seed.orgId, roomId, agentId, `prev-project-watch-${i}-${projectId}`]
      );
    }
    await watchProjects(runtime, new Date(Date.now() + 3_600_000));
    const alerts = await t.db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM alert WHERE project_id = $1 AND status = 'open'", [projectId]
    );
    expect(alerts.some((row) => row.dedupe_key === `watch_cap:project:${projectId}`)).toBe(true);
  });

  it("al terminar la última tarea cierra el proyecto y sigue con el que estaba en espera", async () => {
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    await t.db.query("UPDATE desk_project SET status = 'archivado' WHERE room_id = $1 AND status IN ('activo', 'espera')", [roomId]);
    await t.db.query("DELETE FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 AND status = 'pending'", [roomId, agentId]);
    const firstId = newId();
    const taskA = newId();
    const secondId = newId();
    const taskB = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, 'Proyecto que termina', 'agent', $4, 'activo')`,
      [firstId, t.seed.orgId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id)
       VALUES ($1, $2, $3, 'Tarea final', 'tarea final', 'listo', 'agent', $4)`,
      [taskA, firstId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, 'Proyecto en espera', 'agent', $4, 'espera')`,
      [secondId, t.seed.orgId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id)
       VALUES ($1, $2, $3, 'Tarea siguiente', 'tarea siguiente', 'pendiente', 'agent', $4)`,
      [taskB, secondId, roomId, agentId]
    );
    const outcome = await afterTaskTurn(t.db, {
      orgId: t.seed.orgId, roomId, agentId, jobId: newId(), calls: [],
      before: { id: taskA, title: "Tarea final", status: "en curso", project_id: firstId, room_id: roomId, idle_turns: 0, updated_at: new Date() }
    });
    expect(outcome).toBe("next");
    const projects = await t.db.query<{ id: string; status: string }>(
      "SELECT id, status FROM desk_project WHERE id = ANY($1::uuid[])", [[firstId, secondId]]
    );
    expect(projects.find((row) => row.id === firstId)?.status).toBe("listo");
    expect(projects.find((row) => row.id === secondId)?.status).toBe("activo");
    const inboxes = await t.db.query<{ summary: string; detail: string }>(
      "SELECT summary, detail FROM agent_inbox WHERE room_id = $1 AND agent_id = $2 AND status = 'pending'", [roomId, agentId]
    );
    expect(inboxes.some((row) => row.summary === "Seguir tarea" && row.detail.includes("Tarea siguiente"))).toBe(true);
  });

  it("si el despertar de la tarea falla de forma definitiva, avisa a una persona", async () => {
    const runtime = runtimeOf(t.app.agora);
    const roomId = t.seed.rooms.producto!;
    const agentId = t.seed.agents.teo!;
    await t.db.query("UPDATE desk_project SET status = 'archivado' WHERE room_id = $1 AND status IN ('activo', 'espera')", [roomId]);
    const projectId = newId();
    const taskId = newId();
    const inboxId = newId();
    await t.db.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, 'Proyecto que falla', 'agent', $4, 'activo')`,
      [projectId, t.seed.orgId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id)
       VALUES ($1, $2, $3, 'Tarea que falla', 'tarea que falla', 'en curso', 'agent', $4)`,
      [taskId, projectId, roomId, agentId]
    );
    await t.db.query(
      `INSERT INTO agent_inbox (id, org_id, room_id, agent_id, source, summary, detail, idempotency_key, status, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, 'schedule', 'Tu tarea', 'Hacé la tarea', $5, 'claimed', 'agent', $4)`,
      [inboxId, t.seed.orgId, roomId, agentId, `fail-wake-${taskId}`]
    );
    const burned = await failTaskWake(runtime, {
      org_id: t.seed.orgId, room_id: roomId, agent_id: agentId, payload: { inboxId }
    } as never, { code: "provider_error", message: "Sin credencial del modelo" });
    expect(burned).toBe(true);
    const [task] = await t.db.query<{ status: string; block_reason: string | null }>(
      "SELECT status, block_reason FROM desk_task WHERE id = $1", [taskId]
    );
    expect(task?.status).toBe("bloqueado");
    expect(task?.block_reason).toContain("Sin credencial del modelo");
    const alerts = await t.db.query<{ dedupe_key: string }>(
      "SELECT dedupe_key FROM alert WHERE task_id = $1 AND status = 'open'", [taskId]
    );
    expect(alerts.length).toBeGreaterThan(0);
  });
});
