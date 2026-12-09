import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { getWorkflowTemplate } from "../src/modules/workflows/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext;
let app: FastifyInstance;
let sebaCookie: string;
let seba: RuntimeClient;
let forma: string;

const TEMPLATE = "revision-con-aprobacion";

async function restart() {
  await app.close();
  app = await buildApp({ config: t.config, db: t.db });
  await app.ready();
  seba = client(app, sebaCookie);
}

const drain = () => runtimeOf(app.agora).queue.drain();

beforeAll(async () => {
  t = await createTestContext();
  app = t.app;
  sebaCookie = await t.login("seba");
  seba = client(app, sebaCookie);
  forma = t.seed.rooms.forma!;
});
afterAll(async () => {
  await app.close();
  await t.db.close();
});

describe("definiciones de flujos", () => {
  it("lista la plantilla del núcleo y la devuelve con su definición", async () => {
    const list = await seba.get(`/rooms/${forma}/workflows`);
    expect(list.statusCode).toBe(200);
    expect(list.json().workflows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: TEMPLATE, source: "template", stepCount: 3, hasTemplate: true })
    ]));
    const one = (await seba.get(`/rooms/${forma}/workflows/${TEMPLATE}`)).json().workflow;
    expect(one.definition.steps.map((s: { id: string }) => s.id)).toEqual(["borrador", "aprobacion", "aviso"]);
  });

  it("la sala personaliza su copia sin tocar la plantilla ni las otras salas, y puede volver a la plantilla", async () => {
    const base = (await seba.get(`/rooms/${forma}/workflows/${TEMPLATE}`)).json().workflow.definition;
    const marca = t.seed.rooms.marca!;
    const custom = { ...base, name: "Revisión de Marca", steps: base.steps.slice(0, 2) };
    const put = await seba.put(`/rooms/${marca}/workflows/${TEMPLATE}`, { definition: custom });
    expect(put.statusCode).toBe(200);
    expect(put.json().workflow).toMatchObject({ source: "room", version: 1, name: "Revisión de Marca", stepCount: 2 });
    expect((await seba.put(`/rooms/${marca}/workflows/${TEMPLATE}`, custom)).json().workflow.version).toBe(2);

    expect((await seba.get(`/rooms/${forma}/workflows/${TEMPLATE}`)).json().workflow).toMatchObject({ source: "template", stepCount: 3 });
    expect(getWorkflowTemplate(TEMPLATE)!.steps).toHaveLength(3);

    const reset = await seba.delete(`/rooms/${marca}/workflows/${TEMPLATE}`);
    expect(reset.json().workflow).toMatchObject({ source: "template", stepCount: 3 });
  });

  it("rechaza definiciones inválidas y a quien no edita la sala", async () => {
    const marca = t.seed.rooms.marca!;
    const backwards = await seba.put(`/rooms/${marca}/workflows/flujo-roto`, {
      name: "Roto",
      steps: [
        { id: "uno", type: "wait", name: "Esperar", durationMs: 0 },
        { id: "dos", type: "condition", name: "Volver", when: { path: "run.inputs.x", op: "exists" }, then: "uno" }
      ]
    });
    expect(backwards.statusCode).toBe(400);
    expect(backwards.json().error.code).toBe("invalid_workflow");
    const unknownTool = await seba.put(`/rooms/${marca}/workflows/flujo-roto`, {
      name: "Roto", steps: [{ id: "uno", type: "tool_call", name: "Nada", tool: "no.existe" }]
    });
    expect(unknownTool.statusCode).toBe(400);
    const vale = client(app, await t.login("vale"));
    expect((await vale.get(`/rooms/${marca}/workflows`)).statusCode).toBe(404);
  });
});

describe("ejecución de flujos", () => {
  it("exige las entradas requeridas", async () => {
    const res = await seba.post(`/rooms/${forma}/workflows/${TEMPLATE}/runs`, { inputs: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: "missing_inputs", details: { missing: ["pedido"] } });
  });

  it("agente → aprobación humana → aviso, y se reanuda después de reiniciar el motor", async () => {
    const started = await seba.post(`/rooms/${forma}/workflows/${TEMPLATE}/runs`,
      { inputs: { pedido: "Pasalo a verde" } }, { "idempotency-key": "run-1" });
    expect(started.statusCode).toBe(201);
    const runId = started.json().run.id as string;
    expect(started.json().run).toMatchObject({ status: "running", steps: [{ id: "borrador", status: "running" }, { status: "pending" }, { status: "pending" }] });
    const again = await seba.post(`/rooms/${forma}/workflows/${TEMPLATE}/runs`, { inputs: { pedido: "Pasalo a verde" } }, { "idempotency-key": "run-1" });
    expect(again.statusCode).toBe(200);
    expect(again.json().run.id).toBe(runId);

    await drain();
    let run = (await seba.get(`/rooms/${forma}/runs/${runId}`)).json().run;
    expect(run.status).toBe("waiting");
    expect(run.vars).toEqual({ version: "v1.3", resumen: "Actualicé el color. Ya podés ver la versión v1.3 en la mesa de trabajo." });
    expect(run.steps[1]).toMatchObject({ id: "aprobacion", status: "waiting", input: { message: "Revisá la propuesta (v1.3) y aprobala para cerrar el ciclo." } });
    expect((await seba.get("/workflow-decisions")).json().decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId, roomId: forma, stepId: "aprobacion", canDecide: true, message: run.steps[1].input.message })
    ]));
    const agentId = run.steps[0].agentId as string;

    // Reinicio con el paso esperando: la aprobación se toma en la instancia nueva.
    const juliaCookie = await t.login("julia");
    await restart();
    const julia = client(app, juliaCookie);
    const approved = await julia.post(`/rooms/${forma}/workflows/${TEMPLATE}/runs/${runId}/steps/aprobacion/approve`, { comment: "Va" });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().run.steps[1]).toMatchObject({ status: "succeeded", output: { approved: true, comment: "Va" }, decidedBy: { type: "human" } });
    expect(approved.json().run.steps[2]).toMatchObject({ id: "aviso", status: "running" });
    expect((await julia.get("/workflow-decisions")).json().decisions.some((item: { runId: string }) => item.runId === runId)).toBe(false);
    expect((await julia.post(`/rooms/${forma}/runs/${runId}/steps/aprobacion/approve`)).statusCode).toBe(409);

    // Otro reinicio antes de que el worker tome el aviso: el trabajo encolado sobrevive.
    await restart();
    await drain();
    run = (await seba.get(`/rooms/${forma}/runs/${runId}`)).json().run;
    expect(run.status).toBe("succeeded");
    expect(run.finishedAt).not.toBeNull();
    const messages = (await seba.get(`/rooms/${forma}/messages?limit=200`)).json().messages;
    expect(messages.at(-1)).toMatchObject({
      author: { type: "agent", id: agentId },
      text: "Propuesta aprobada: Actualicé el color. Ya podés ver la versión v1.3 en la mesa de trabajo."
    });

    const types = (await t.db.query<{ type: string }>(
      "SELECT DISTINCT type FROM event_outbox WHERE room_id = $1 AND type LIKE 'workflow.%'", [forma]
    )).map((row) => row.type);
    expect(types).toEqual(expect.arrayContaining(["workflow.run_started", "workflow.step_updated", "workflow.run_finished"]));
  });

  it("si rechazan la aprobación, la ejecución falla sin avisar", async () => {
    const marketing = t.seed.rooms.marketing!;
    const runId = (await seba.post(`/rooms/${marketing}/workflows/${TEMPLATE}/runs`, { inputs: { pedido: "Agregá un punto: revisar el presupuesto" } })).json().run.id;
    await drain();
    const rejected = await seba.post(`/rooms/${marketing}/runs/${runId}/steps/aprobacion/reject`, { reason: "Falta contexto" });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().run).toMatchObject({
      status: "failed",
      error: { code: "step_rejected" },
      steps: [{ status: "succeeded" }, { status: "rejected", output: { approved: false, comment: "Falta contexto" } }, { status: "pending" }]
    });
    await drain();
    expect((await seba.get(`/rooms/${marketing}/runs/${runId}`)).json().run.steps[2].status).toBe("pending");
  });

  it("condiciones, ramas en paralelo y tools con aprobación dentro del flujo", async () => {
    const producto = t.seed.rooms.producto!;
    const definition = {
      name: "Aviso doble",
      inputs: { urgente: { type: "boolean", default: false } },
      steps: [
        { id: "decidir", type: "condition", name: "¿Es urgente?", when: { path: "run.inputs.urgente", op: "eq", value: true }, then: "avisos", else: "end" },
        { id: "pausa", type: "wait", name: "Pausa", durationMs: 60_000 },
        {
          id: "avisos", type: "parallel", name: "Avisos",
          branches: [
            { name: "Personas", steps: [{ id: "aviso_a", type: "tool_call", name: "Aviso A", tool: "room.post_message", args: { text: "Rama A" } }] },
            { name: "Agente", steps: [{ id: "aviso_b", type: "tool_call", name: "Aviso B", agent: "teo", tool: "room.post_message", args: { text: "Rama B" } }] }
          ]
        },
        { id: "fin", type: "condition", name: "Cierre", when: { path: "steps.aviso_a.status", op: "eq", value: "succeeded" }, then: "next", else: "fail" }
      ]
    };
    expect((await seba.put(`/rooms/${producto}/workflows/aviso-doble`, definition)).statusCode).toBe(200);

    const quiet = (await seba.post(`/rooms/${producto}/workflows/aviso-doble/runs`, { inputs: {} })).json().run;
    expect(quiet.status).toBe("succeeded");
    expect(quiet.steps.find((s: { id: string }) => s.id === "pausa").status).toBe("skipped");

    // La sala exige aprobación para publicar mensajes: la rama B queda esperando.
    await seba.put(`/rooms/${producto}/tools/room.post_message`, { requiresApproval: true });
    const urgent = (await seba.post(`/rooms/${producto}/workflows/aviso-doble/runs`, { inputs: { urgente: true } })).json().run;
    expect(urgent.steps.find((s: { id: string }) => s.id === "pausa").status).toBe("skipped");
    await drain();
    let run = (await seba.get(`/rooms/${producto}/runs/${urgent.id}`)).json().run;
    expect(run.status).toBe("waiting");
    const waiting = run.steps.filter((s: { status: string }) => s.status === "waiting").map((s: { id: string }) => s.id).sort();
    expect(waiting).toEqual(["aviso_a", "aviso_b"]);
    const approvalEvents = await t.db.query("SELECT id FROM event_outbox WHERE room_id = $1 AND type = 'tool.approval_requested'", [producto]);
    expect(approvalEvents).toHaveLength(2);

    await seba.post(`/rooms/${producto}/runs/${urgent.id}/steps/aviso_a/approve`);
    await seba.post(`/rooms/${producto}/runs/${urgent.id}/steps/aviso_b/approve`);
    await drain();
    run = (await seba.get(`/rooms/${producto}/runs/${urgent.id}`)).json().run;
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((s: { id: string; status: string }) => `${s.id}:${s.status}`)).toEqual([
      "decidir:succeeded", "pausa:skipped", "avisos:succeeded", "aviso_a:succeeded", "aviso_b:succeeded", "fin:succeeded"
    ]);
    const texts = (await seba.get(`/rooms/${producto}/messages?limit=200`)).json().messages.map((m: { text: string }) => m.text);
    expect(texts.filter((text: string) => text.startsWith("Rama"))).toHaveLength(2);
    await seba.put(`/rooms/${producto}/tools/room.post_message`, { requiresApproval: false });
  });
});
