import { describe, expect, it, vi } from "vitest";
import { agentForSkill, humanCommitment, isCoordinatorRole, isPlaceholderPart, namedProjects, projectRemoval, serverReadEvidence, skillFor, surveyTaskTitle, syncDeskMessage, taskOwner, taskStem } from "../src/modules/desk/ownership.ts";
import { createTestContext } from "./helpers.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { executeTool, updateRoomTool } from "../src/modules/tools/service.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { updateRoomAgentConfig } from "../src/modules/agents/service.ts";
import { postMessage } from "../src/modules/messages/service.ts";
import { createRoom } from "../src/modules/rooms/service.ts";
import { seedFactoryAgents } from "../src/packs/ai-factory/seed.ts";

const tomas = { id: "tomas", slug: "tomas", name: "Tomás", role: "Automatización de marketing" };
const facundo = { id: "facundo", slug: "facundo", name: "Facundo", role: "Edición de video" };
const ines = { id: "ines", slug: "ines", name: "Inés", role: "Coordinación de marketing" };

describe("responsable de la mesa", () => {
  it("guarda cada tarea en su propio proyecto cuando un mensaje menciona varios", async () => {
    const t = await createTestContext();
    try {
      const desk = await t.db.tx(q => syncDeskMessage(q, {
        orgId: t.seed.orgId, roomId: t.seed.rooms.marketing!, author: t.actor("seba").principal,
        text: "Proyecto: Automatización comercial de prueba\nTarea: Revisar formularios\n\nProyecto: Bandeja interna de preguntas\nTarea: Definir estados de cola"
      }));
      expect(desk?.projects).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: "Automatización comercial de prueba", tasks: [expect.objectContaining({ title: "Revisar formularios" })] }),
        expect.objectContaining({ title: "Bandeja interna de preguntas", tasks: [expect.objectContaining({ title: "Definir estados de cola" })] })
      ]));
    } finally { await t.close(); }
  });

  it("mueve una tarea existente sin duplicarla y exige permiso de sala", async () => {
    const t = await createTestContext();
    try {
      const roomId = t.seed.rooms.marketing!;
      const owner = t.actor("seba");
      const agent = t.actor("ines");
      const desk = await t.db.tx(q => syncDeskMessage(q, {
        orgId: t.seed.orgId, roomId, author: owner.principal,
        text: "Proyecto: Automatización comercial de prueba\nTarea: Revisar formularios\n\nProyecto: Bandeja interna de preguntas"
      }));
      const from = desk!.projects.find(project => project.title.startsWith("Automatización"))!;
      const to = desk!.projects.find(project => project.title.startsWith("Bandeja"))!;
      const task = from.tasks[0]!;
      const toolId = "desk.move_task";
      await updateRoomTool(t.db, owner, roomId, toolId, { enabled: true, config: { allowedAgentIds: [agent.principal.id] } });
      const rt = runtimeOf(t.app.agora);
      const args = { taskId: task.id, sourceProjectId: from.id, destinationProjectId: to.id };
      const input = { toolId, roomId, args, actor: agent, agentConfig: { toolIds: [toolId] } };
      expect(await executeTool(rt, { ...input, actor: t.actor("nico") })).toMatchObject({ ok: false });
      await expect(executeTool(rt, { ...input, actor: t.actor("ana") })).rejects.toMatchObject({ statusCode: 404 });
      expect(await executeTool(rt, input)).toMatchObject({ ok: true, data: { moved: true, taskId: task.id } });
      expect(await executeTool(rt, input)).toMatchObject({ ok: true, data: { moved: false } });
      expect(await t.db.query("SELECT project_id,status FROM desk_task WHERE id=$1", [task.id])).toEqual([{ project_id: to.id, status: task.status }]);
      expect(await t.db.query("SELECT status FROM tool_audit WHERE tool_id=$1 AND actor_id=$2", [toolId, agent.principal.id])).toHaveLength(2);
    } finally { await t.close(); }
  });

  it("un agente crea, toma, asigna y cierra tareas de la mesa con herramientas", async () => {
    const t = await createTestContext();
    try {
      const roomId = t.seed.rooms.marketing!;
      const owner = t.actor("seba");
      const ines = t.actor("ines");
      const desk = await t.db.tx(q => syncDeskMessage(q, { orgId: t.seed.orgId, roomId, author: owner.principal, text: "Proyecto: Campaña de diciembre" }));
      const projectId = desk!.projects.find(project => project.title === "Campaña de diciembre")!.id;
      const rt = runtimeOf(t.app.agora);
      const run = (toolId: string, args: object) => executeTool(rt, { toolId, roomId, args, actor: ines, agentConfig: { toolIds: [toolId] } });
      const added = await run("desk.add_task", { title: "Preparar el informe semanal", projectId, owner: "yo" });
      expect(added).toMatchObject({ ok: true });
      const taskId = (added as { data: { taskId: string } }).data.taskId;
      const state = async () => (await t.db.query<{ owner_id: string; status: string; details: string | null }>(
        "SELECT owner_id, status, details FROM desk_task WHERE id = $1", [taskId]))[0];
      expect(await state()).toMatchObject({ owner_id: ines.principal.id, status: "pendiente" });
      expect(await run("desk.update_task", { taskId, owner: "Nico", status: "en curso" })).toMatchObject({ ok: true });
      expect(await state()).toMatchObject({ owner_id: t.seed.agents.nico, status: "en curso" });
      // Listo sin evidencia no pasa; con evidencia queda anotada en la tarea.
      expect(await run("desk.update_task", { taskId, status: "listo" })).toMatchObject({ ok: false });
      expect(await state()).toMatchObject({ status: "en curso" });
      expect(await run("desk.update_task", { taskId, status: "listo", evidence: "PR #12 con el informe" })).toMatchObject({ ok: true });
      expect(await state()).toMatchObject({ status: "listo", details: expect.stringContaining("Evidencia: PR #12 con el informe") });
      expect(await run("desk.update_task", { taskId, owner: "Alguien que no está" })).toMatchObject({ ok: false });
      expect(await run("desk.find_tasks", { query: "informe semanal" })).toMatchObject({
        ok: true, data: { tasks: [expect.objectContaining({ id: taskId, owner: "Nico", status: "listo" })] }
      });
    } finally { await t.close(); }
  });

  it("una mención a Dani busca y mueve la tarea, y publica el evento para la mesa", async () => {
    const t = await createTestContext();
    const rt = runtimeOf(t.app.agora);
    try {
      const owner = t.actor("seba");
      const seeded = (await seedFactoryAgents(t.db, t.seed))!;
      const agentId = seeded.agents["aifactory.devops"]!;
      const { room } = await createRoom(t.db, owner, {
        name: "AI Factory", members: [{ id: agentId, type: "agent", role: "agent" }]
      });
      const fixture = (await t.db.tx(q => syncDeskMessage(q, { orgId: t.seed.orgId, roomId: room.id, author: owner.principal,
        text: "Proyecto: Automatización comercial de prueba\nTarea: Revisar formularios\n\nProyecto: Bandeja interna de preguntas" })))!;
      const from = fixture.projects.find(p => p.title.startsWith("Automatización"))!;
      const to = fixture.projects.find(p => p.title.startsWith("Bandeja"))!;
      const task = from.tasks[0]!;
      const read = "desk.find_tasks", write = "desk.move_task";
      await updateRoomTool(t.db, owner, room.id, read, { enabled: true });
      await updateRoomTool(t.db, owner, room.id, write, { enabled: true, config: { allowedAgentIds: [agentId] } });
      await updateRoomAgentConfig(rt, owner, room.id, agentId, { toolIds: [read, write] });
      rt.env.providerEnv = { SUBQ_ENABLED: "true", GOOGLE_API_KEY: "synthetic" };
      rt.env.maxTurns = 4;
      rt.env.streaming = false;
      const reply = (part: object) => Response.json({
        candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }]
      });
      const provider = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(reply({ functionCall: { name: "desk__find_tasks", args: { query: "Revisar formularios" } } }))
        .mockResolvedValueOnce(reply({ functionCall: { name: "desk__move_task", args: {
          taskId: task.id, sourceProjectId: from.id, destinationProjectId: to.id
        } } }))
        .mockResolvedValueOnce(reply({ text: "Moví la tarea a Bandeja interna de preguntas." }));
      await triggerOf(rt).pollOnce();
      const { message } = await postMessage(t.db, owner, room.id, {
        idempotencyKey: "test-desk-move-chat", text: "@Dani, mové Revisar formularios a Bandeja interna de preguntas."
      });
      await triggerOf(rt).pollOnce();
      await rt.queue.drain({ ignoreDelay: true });
      expect(provider).toHaveBeenCalledTimes(3);
      expect(await t.db.query("SELECT project_id FROM desk_task WHERE id=$1", [task.id])).toEqual([{ project_id: to.id }]);
      expect(await t.db.query("SELECT tool_id,status FROM tool_audit WHERE actor_id=$1 AND room_id=$2 ORDER BY created_at", [agentId, room.id])).toEqual([
        { tool_id: read, status: "ok" }, { tool_id: write, status: "ok" }
      ]);
      expect(await t.db.query("SELECT 1 FROM event_outbox WHERE room_id=$1 AND type='desk.updated'", [room.id])).toHaveLength(1);
      expect(await t.db.query("SELECT text FROM message WHERE reply_to=$1", [message.id])).toEqual([{ text: "Moví la tarea a Bandeja interna de preguntas." }]);
    } finally { vi.restoreAllMocks(); await t.close(); }
  });
  it("anota lo que la persona declara que va a hacer", () => {
    expect(humanCommitment("yo buscaré los limones")).toBe("buscaré los limones");
    expect(humanCommitment("Me encargo de la prueba de WhatsApp")).toBe("la prueba de WhatsApp");
    expect(humanCommitment("Tarea: enviar el mensaje — pendiente")).toBeNull();
  });

  it("asigna la skill al especialista y no se la queda el coordinador", () => {
    expect(skillFor("Enviar el mensaje de prueba por WhatsApp")).toBe("whatsapp");
    expect(skillFor("Montar el reel con subtítulos")).toBe("video");
    expect(agentForSkill([ines, facundo, tomas], "video")?.slug).toBe("facundo");
    expect(agentForSkill([ines, facundo, tomas], "whatsapp")?.slug).toBe("tomas");
    expect(isCoordinatorRole(ines)).toBe(true);
    expect(isCoordinatorRole(facundo)).toBe(false);
    expect(isCoordinatorRole({ slug: "malena", role: "Diseño gráfico y dirección de arte" })).toBe(false);
    expect(isCoordinatorRole({ slug: "nico", role: "Estrategia" })).toBe(true);
  });

  it("reparte las tareas técnicas entre full stack y DevOps", () => {
    const fede = { id: "fede", slug: "fede", name: "Fede", role: "Full stack y backend" };
    const dani = { id: "dani", slug: "dani", name: "Dani", role: "DevOps e infraestructura" };
    const team = [dani, fede];
    expect(skillFor("Implementar el worker de recordatorios sobre Postgres")).toBe("tecnico");
    expect(skillFor("Rediseñar el encabezado en tres niveles")).toBe("tecnico");
    expect(skillFor("Ejecutar pruebas unitarias y de integración del servidor")).toBe("tecnico");
    expect(skillFor("Configurar la conexión en vivo con GitHub")).toBe("infra");
    expect(agentForSkill(team, "tecnico")?.slug).toBe("fede");
    expect(agentForSkill(team, "infra")?.slug).toBe("dani");
    expect(skillFor("Validar traslado de ficha de prueba")).toBeNull();
  });

  it("una tarea sin especialista queda a cargo de quien la escribió o del coordinador", () => {
    const agentCoordinator = { coordinator_type: "agent" as const, coordinator_id: "ines" };
    const humanCoordinator = { coordinator_type: "human" as const, coordinator_id: "seba" };
    expect(taskOwner(facundo, { type: "agent", id: "ines" }, agentCoordinator)).toEqual({ type: "agent", id: "facundo" });
    expect(taskOwner(null, { type: "agent", id: "tomas" }, agentCoordinator)).toEqual({ type: "agent", id: "tomas" });
    expect(taskOwner(null, { type: "human", id: "seba" }, agentCoordinator)).toEqual({ type: "agent", id: "ines" });
    expect(taskOwner(null, { type: "human", id: "seba" }, humanCoordinator)).toBeNull();
  });

  it("abre una ficha por cada proyecto nombrado en una lista", () => {
    expect(namedProjects(`Tenemos dos proyectos activos en este momento.
Por un lado está el proyecto de producción de los videos para la campaña de adquisición, enfocado en armar las piezas.
Por el otro está el proyecto de automatización y mensajería por WhatsApp, que abarca la API.`)).toEqual([
      "Producción de los videos para la campaña de adquisición",
      "Automatización y mensajería por WhatsApp"
    ]);
    expect(namedProjects("El proyecto de la sala sigue igual.")).toEqual([]);
    expect(namedProjects("Proyecto: Registro del número de Claudia en Meta")).toEqual(["Registro del número de Claudia en Meta"]);
    expect(namedProjects("Proyecto: Video o nos enfocamos en cerrar esto de WhatsApp?")).toEqual([]);
  });

  it("entiende cuándo una persona pide borrar un proyecto", () => {
    expect(projectRemoval("borremos este proyecto")).toBe("active");
    expect(projectRemoval("borremos el proyecto de videos")).toBe("videos");
    expect(projectRemoval("Ya saqué el proyecto de videos de la mesa.")).toBe("videos");
    expect(projectRemoval("dame la lista de proyectos")).toBeNull();
  });

  it("no cierra un relevamiento de servidor sin la salida de la lectura", () => {
    expect(surveyTaskTitle("Relevamiento del entorno de Moodle")).toBe(true);
    expect(surveyTaskTitle("Versión de PHP del servidor")).toBe(true);
    expect(surveyTaskTitle("Servicio de diseño")).toBe(false);
    expect(serverReadEvidence("ops.server_read survey: código 0. PHP 8.2.12")).toBe(true);
    expect(serverReadEvidence("confirmado, quedó listo")).toBe(false);
    expect(isPlaceholderPart("lo que falta")).toBe(true);
    expect(isPlaceholderPart("Configurar el secreto ANTHROPIC_API_KEY")).toBe(false);
  });

  it("usa el mismo tallo aunque cambie el estado", () => {
    expect(taskStem("Enviar WhatsApp — pendiente")).toBe(taskStem("Enviar WhatsApp — listo"));
  });
});
