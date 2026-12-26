import { cases } from "./transfer-cases.ts";
import { deskSnapshot } from "../src/modules/desk/ownership.ts";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { loadRuntimeEnv } from "../src/modules/jobs/env.ts";
import { runtimeOf, type Runtime } from "../src/modules/jobs/runtime.ts";
import { triggerOf } from "../src/modules/agents/module.ts";
import { registerModelProvider } from "../src/modules/agents/models/index.ts";
import type { ModelRequest, ToolCall } from "../src/modules/agents/models/types.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { client, type RuntimeClient } from "./runtime-support.ts";

let t: TestContext, rt: Runtime, seba: RuntimeClient, room: string, director: string;
let seq = 0;
const requests: ModelRequest[] = [];
const tasks = [{title:"Público", brief:"Analizá la demanda de fotografía para prueba@example.org"},
  {title:"Oferta", brief:"Compará un taller básico y uno avanzado"}];
let initial: ToolCall[], stop: boolean, unsafe: boolean;
const call = (name: string, args: ToolCall["args"], id="one") => ({ name, args, id });
const consultation = () => call("director.consult", {tasks});

beforeAll(async () => {
  t = await createTestContext();
  rt = runtimeOf(t.app.agora);
  seba = client(t.app, await t.login("seba"));
  room = t.seed.rooms.forma!;
  director = t.seed.agents.nico!;
  await t.db.query("UPDATE room SET director_id=$2, name='Transfer' WHERE id=$1", [room, director]);
  expect((await seba.put("/rooms/" + room + "/skills", {skills:["jobs-to-be-done"]})).statusCode).toBe(200);
  await triggerOf(rt).pollOnce();
  registerModelProvider({
    id: "pilot-probe", external: true, available: () => true, defaultModel: () => "probe",
    async generate(req) {
      requests.push(req);
      const child = req.system.startsWith("Analizá únicamente");
      const first = !child && req.messages.length === 1;
      if (stop && child) await t.db.query("UPDATE room SET max_cost=0 WHERE id=$1",[room]);
      return {
        provider: "pilot-probe", model: "probe", usage: {inputTokens:10,outputTokens:5},
        text: child ? "Análisis de " + req.messages[0]!.content : first && initial.length ? "" : "Conclusión " + seq + ". Siguiente paso: Seba revisa el borrador.",
        toolCalls: child && unsafe ? [call("room.post_message",{text:"NO PUBLICAR"})] : first ? initial : []
      };
    }
  });
  expect((await seba.put("/model-routing", {defaultModel:"pilot-probe"})).statusCode).toBe(200);
});
afterAll(() => t.close());
beforeEach(() => {
  requests.length = 0;
  initial = [];
  stop = unsafe = false;
  rt.env.directorPilot = {roomId:room, mode:"adaptive"};
});

async function dispatch(text: string) {
  const {message} = (await seba.post("/rooms/" + room + "/messages", {text}, {"idempotency-key":"pilot-" + ++seq})).json();
  await triggerOf(rt).pollOnce();
  const replies = () => t.db.query<{text:string;direction:{phase:string;consultations?:unknown[]}}>(
    "SELECT text,direction FROM message WHERE reply_to=$1 ORDER BY seq", [message.id]);
  const ack = await replies();
  await rt.queue.drain({ignoreDelay:true});
  const jobs = await t.db.query<{agent_id:string;status:string;payload:{directorMode?:string};result:{usage:unknown}}>(
    "SELECT agent_id,status,payload,result FROM job WHERE payload->>'messageId'=$1",[message.id]);
  return {ack,jobs,replies:await replies()};
}

it("requiere modo e ID exacto y no habilita por nombre", async () => {
  const env = {DIRECTOR_PILOT_ROOM_ID:room};
  expect(loadRuntimeEnv(t.config,env).directorPilot).toBeUndefined();
  expect(loadRuntimeEnv(t.config,{DIRECTOR_PILOT_MODE:"adaptive"}).directorPilot).toBeUndefined();
  expect(loadRuntimeEnv(t.config,{...env,DIRECTOR_PILOT_MODE:"adaptive"}).directorPilot).toEqual({roomId:room,mode:"adaptive"});
  rt.env.directorPilot!.roomId = t.seed.rooms.producto!;
  const {jobs} = await dispatch("Diseñá un cartel clásico");
  expect(jobs[0]!.payload.directorMode).toBeUndefined();
  expect(requests[0]!.system).toContain("Si tu tarea necesita otra skill");
  expect(requests[0]!.tools.map(t=>t.name)).not.toContain("director.consult");
});

it("resuelve sin consultas ni turnos extra, conserva el silencio y las menciones directas", async () => {
  const {jobs,ack} = await dispatch("Diseñá un cartel de Transfer");
  expect(ack).toMatchObject([{direction:{phase:"running"}}]);
  expect(jobs).toMatchObject([{agent_id:director,status:"succeeded",payload:{directorMode:"adaptive"}}]);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.system).not.toContain("Si tu tarea necesita otra skill");
  expect(requests[0]!.tools.map(t=>t.name)).toContain("director.consult");
  expect((await dispatch("@Julia, ¿podés revisarlo?")).jobs).toHaveLength(0);
  expect((await dispatch("@Clara, diseñá otra versión")).jobs[0]!.agent_id).toBe(t.seed.agents.clara);
  expect(requests.at(-1)!.tools.map(t=>t.name)).not.toContain("director.consult");
});

it("modo B usa una skill real de la sala sin ofrecer consultas", async () => {
  rt.env.directorPilot!.mode = "skills";
  initial = [call("skills.read",{skill:"jobs-to-be-done"})];
  const {jobs} = await dispatch("Prepará una entrevista de usuario");
  expect(jobs[0]!.payload.directorMode).toBe("skills");
  expect(requests[0]!.tools.map(t=>t.name)).not.toContain("director.consult");
  expect(requests[1]!.messages.at(-1)?.content).toContain('"ok":true');
  expect(requests[1]!.messages.at(-1)?.content).toContain("jobs-to-be-done");
});

it("modo C aísla los dos contextos, enmascara, consolida y conserva un solo responsable", async () => {
  initial = [consultation()];
  const {jobs,replies} = await dispatch("Analizá un taller, referencia INTERNA-902");
  expect(jobs).toMatchObject([{agent_id:director,status:"succeeded",result:{usage:{inputTokens:40,outputTokens:20}}}]);
  expect(requests).toHaveLength(4);
  for (const child of requests.slice(1,3)) {
    expect(child.tools).toEqual([]);
    expect(child.messages).toHaveLength(1);
    expect(child.hints.artifact).toBeNull();
    expect(JSON.stringify(child)).not.toMatch(/INTERNA-902|prueba@example/);
  }
  expect(JSON.stringify(requests.slice(1,3))).toContain("⟦EMAIL_1⟧");
  expect(requests[3]!.messages.at(-1)?.content).toContain("Análisis de Oferta");
  expect(requests[3]!.tools.map(t=>t.name)).not.toContain("director.consult");
  expect(replies).toMatchObject([{direction:{phase:"running"}},{direction:{phase:"done",
    consultations:[{title:"Público",phase:"done"},{title:"Oferta",phase:"done"}]}}]);
  expect(replies[1]!.text).toContain("Siguiente paso");
  expect(JSON.stringify(replies)).not.toContain("prueba@example.org");
  expect(await t.db.query("SELECT owner_id,status FROM desk_task WHERE room_id=$1 AND title LIKE '%INTERNA-902%'",[room]))
    .toEqual([{owner_id:director,status:"en revision"}]);
  expect(await triggerOf(rt).pollOnce()).toBe(0);
});

it("impide subdelegación y llamadas de herramientas desde los análisis", async () => {
  unsafe = true;
  initial = [consultation(), {...consultation(),id:"repeat"}];
  const {replies} = await dispatch("Revisá la seguridad de los dos enfoques");
  expect(requests).toHaveLength(4);
  expect(replies[1]!.direction.consultations).toMatchObject([{phase:"error"},{phase:"error"}]);
  expect(await t.db.query("SELECT id FROM message WHERE text='NO PUBLICAR'")).toHaveLength(0);
});

it("detiene la segunda consulta y el cierre de modelo al alcanzar max_cost", async () => {
  initial = [consultation()];
  stop = true;
  await t.db.query("UPDATE room SET max_cost=1 WHERE id=$1",[room]);
  try {
    const {replies} = await dispatch("Analizá la inversión del taller");
    expect(requests).toHaveLength(2);
    expect(replies.map(r=>r.direction.phase)).toEqual(["running","budget"]);
  } finally { await t.db.query("UPDATE room SET max_cost=NULL WHERE id=$1",[room]); }
});

it("no acepta consultas duplicadas, campos ajenos ni más de dos análisis", async () => {
  initial = [
    call("director.consult", {tasks:[tasks[0],tasks[0]]}),
    call("director.consult", {tasks,roomId:t.seed.rooms.producto},"two"),
    call("director.consult", {tasks:[...tasks,tasks[0]]},"three")
  ];
  await dispatch("Analizá la propuesta sin cambiar de sala");
  expect(requests).toHaveLength(2);
  const responses = requests[1]!.messages.filter(m=>m.role==="tool");
  expect(responses).toHaveLength(3);
  for (const r of responses) expect(r.content).toContain("consult_invalid");
});

it("mantiene la aprobación y no repite las consultas al reanudar el job", async () => {
  const url = "/rooms/" + room + "/tools/room.post_message";
  expect((await seba.put(url,{enabled:true,requiresApproval:true})).statusCode).toBe(200);
  initial = [consultation(),call("room.post_message",{text:"Prueba aprobación local"},"post")];
  const {jobs,replies} = await dispatch("Prepará una publicación de prueba interna");
  expect(jobs[0]!.status).toBe("waiting");
  expect(replies[1]!.direction.phase).toBe("approval");
  expect(await t.db.query("SELECT id FROM message WHERE text='Prueba aprobación local'")).toHaveLength(0);
  const pending = (await seba.get("/rooms/" + room + "/approvals?status=pending")).json().approvals;
  expect(pending).toHaveLength(1);
  expect((await seba.post("/rooms/" + room + "/approvals/" + pending[0].id + "/approve")).statusCode).toBe(200);
  await rt.queue.drain({ignoreDelay:true});
  expect(requests.filter(r=>r.system.startsWith("Analizá únicamente"))).toHaveLength(2);
  expect(await t.db.query("SELECT id FROM message WHERE text='Prueba aprobación local'")).toHaveLength(1);
});

it("etiqueta al responsable especialista y no da herramientas sensibles a un delegado", async () => {
  const own = await dispatch("Diseñá un cartel de Transfer");
  expect(own.jobs[0]!.agent_id).toBe(director);
  const directorTools = requests[0]!.tools.map(t => t.name);
  expect(directorTools).toContain("vault.request_secret");
  expect(directorTools).toContain("room.panel");
  requests.length = 0;
  const delegated = await dispatch("@Clara, diseñá otra versión del cartel");
  expect(delegated.jobs[0]!.agent_id).toBe(t.seed.agents.clara);
  const claraTools = requests.at(-1)!.tools.map(t => t.name);
  expect(claraTools).not.toContain("vault.request_secret");
  expect(claraTools).not.toContain("room.panel");
  expect(claraTools).not.toContain("llm.ask_credential");
  expect(claraTools).toContain("knowledge.search");
  const desk = await deskSnapshot(t.db, room);
  const task = desk.tasks.find(item => item.owner?.id === t.seed.agents.clara && /otra versión del cartel/i.test(item.title));
  expect(task?.owner).toMatchObject({ type: "agent", kind: "agent_specialist" });
});

// Ejecutamos el flujo completo, sin usar modelos ni servicios externos.
for (const [kind, prompts] of Object.entries(cases)) {
  it.each(prompts)("A/B/C · " + kind + " · %s", async text => {
    for (const mode of ["classic", "skills", "adaptive"] as const) {
      if (mode === "classic") delete rt.env.directorPilot;
      else rt.env.directorPilot = {roomId: room, mode};
      requests.length = 0;
      const compare = kind === "compare" && mode === "adaptive";
      initial = compare ? [call("director.consult", {tasks:[
        {title:"Ventajas",brief:"Describí ventajas. " + text},
        {title:"Límites",brief:"Describí desventajas. " + text}
      ]})] : kind === "skill" ? [call("skills.read",{skill:"jobs-to-be-done"})] : [];
      const {ack,jobs,replies} = await dispatch(text);
      if (kind === "silent") {
        expect([ack,jobs,requests]).toEqual([[],[],[]]);
        continue;
      }
      expect(ack).toMatchObject([{direction:{phase:"running"}}]);
      expect(jobs).toMatchObject([{status:"succeeded"}]);
      if (kind === "explicit") expect(jobs[0]!.agent_id).toBe(t.seed.agents.clara);
      else if (mode !== "classic") expect(jobs[0]!.agent_id).toBe(director);
      expect(requests).toHaveLength(compare ? 4 : kind === "skill" ? 2 : 1);
      expect(replies.at(-1)?.direction.phase).toBe("done");
      expect(replies.at(-1)?.direction.consultations?.length ?? 0).toBe(compare ? 2 : 0);
    }
  });
}
