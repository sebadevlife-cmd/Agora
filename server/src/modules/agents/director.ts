import { requireRoomAccess } from "../../lib/access.ts";
import type { Db } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";
import { assignDirectedTask, humanCommitment, isCoordinatorRole, publishDesk } from "../desk/ownership.ts";
import type { JobRow } from "../jobs/queue.ts";
import { txDb } from "../jobs/queue.ts";
import { budgetState } from "../llm/usage.ts";
import type { Direction } from "../messages/repo.ts";
import { postMessage, type MessageDto } from "../messages/service.ts";
import { appendMessage, requireRoomyFeature } from "../roomy/service.ts";
import { mentionedAgents, writableAgents, type RoomAgent } from "./router.ts";
import { Pseudonymizer } from "./pii.ts";
import type { AgentRunResult } from "./runtime.ts";

const normalize = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
const work = /\b(prepar|arm|redact|crea|busc|investig|analiz|revis|gener|hac[eé]|diseñ|implement|asign|correg|actualiz|envi|draft|build|create|write|prepare|review|send|design|update)\p{L}*/iu;
export function directorFor(agents: RoomAgent[], preferred?: string) {
  return agents.find(a => a.id === preferred) ?? agents.find(a => /\bdirector(a)?\b/i.test(a.role))
    ?? agents.find(isCoordinatorRole) ?? agents[0];
}

export function humanExchange(text: string, agents: RoomAgent[], humans: string[], replyHuman: boolean, group: boolean) {
  const line = normalize(text);
  if (mentionedAgents(text, agents).length || /^(?:director[a]?|equipo|ia|assistant)\b/.test(line)) return false;
  if (/^(?:asigna(?:le|r)?|assign)\s+(?:a\s+|to\s+)?@/.test(line)) return false;
  if (/(?:^|\s)@[\p{L}\d_-]+/u.test(line) || replyHuman) return true;
  if (/^(?:gracias|thanks|perfecto|buen dia|buenos dias|hasta luego|nos vemos)[!. ]*$/.test(line)) return true;
  if (humans.some(n => [normalize(n), normalize(n).split(" ")[0]!].some(name =>
    name && [",", ":", " ", "?"].some(sep => line.startsWith(name + sep) || line.startsWith("hola " + name + sep))))) return true;
  return group && !work.test(text) && !/\b(proyecto|tarea|objetivo|estado|avance|status|task|project|pendientes)\b/.test(line);
}

export class TurnBudget extends Error {}

export async function overLimit(db: Db, orgId: string, roomId: string, agentId: string) {
  const budget = await budgetState(db, { orgId, roomId, agentId });
  if (budget.block || budget.hard?.scope === "room") return true;
  // Optional absolute room ceiling in the same USD units as llm_usage.
  const [cap] = await db.query<{ limit_usd: string | null }>("SELECT max_cost AS limit_usd FROM room WHERE id=$1 AND org_id=$2", [roomId, orgId]);
  if (cap?.limit_usd == null) return false;
  const [usage] = await db.query<{ spent: string }>("SELECT coalesce(sum(cost_usd),0) AS spent FROM llm_usage WHERE org_id=$1 AND room_id=$2", [orgId, roomId]);
  return !(Number(usage?.spent) < Number(cap.limit_usd));
}

const budgetText = "Alcanzamos el tope de coste. Detuve la delegación. Siguiente paso: administración debe revisar el presupuesto.";
const brief = (text: string) => new Pseudonymizer().pseudonymize(text.split(/⟦(?:a2ui|secret|credencial|card|suggestions)⟧/)[0]!
  .replace(/\s+/g, " ").trim().slice(0, 600));

async function report(db: Db, orgId: string, source: MessageDto, directorId: string, phase: Direction["phase"], text: string, taskId?: string, directReply?: string | null) {
  const roomId = source.roomId;
  if (directReply && source.direction?.role !== "handoff") return;
  if (directReply && (await db.query("SELECT 1 FROM roomy_message WHERE org_id=$1 AND user_id=$2 AND metadata->>'replyId'=$3", [orgId, source.author.id, directReply])).length) return;
  const posted = directReply ? { created: true, message: { id: directReply } } : await postMessage(db, { orgId, principal: { type: "agent", id: directorId } }, roomId, {
    text, replyTo: source.id, idempotencyKey: "director:" + source.id + ":" + phase,
    direction: { role: "director", directorId, phase, taskId }
  });
  if (!posted.created || source.direction?.role !== "handoff") return;
  const [bridge] = await db.query<{ name: string; room_id: string; handoff_id: string; request_id: string | null }>(
    `SELECT r.name, r.id AS room_id, h.id AS handoff_id, h.request_id
       FROM roomy_handoff h JOIN room r ON r.id=h.to_room_id AND r.org_id=h.org_id
      WHERE h.message_id=$1 AND h.org_id=$2 AND h.user_id=$3 AND h.to_room_id=$4`,
    [source.id, orgId, source.author.id, roomId]);
  if (!bridge) return;
  const summary = brief(text).replace(/\s+/g, " ").slice(0, 240);
  await db.query("UPDATE roomy_handoff SET status=$2, result_summary=$3 WHERE id=$1",
    [bridge.handoff_id, phase, summary]);
  let owner: { kind: "human" | "agent_specialist"; name: string } | undefined;
  if (taskId) {
    const [task] = await db.query<{ owner_type: "human" | "agent" | null; name: string | null }>(
      `SELECT t.owner_type, COALESCE(a.name, u.name) AS name
         FROM desk_task t
         LEFT JOIN agent a ON t.owner_type='agent' AND a.id=t.owner_id
         LEFT JOIN app_user u ON t.owner_type='human' AND u.id=t.owner_id
        WHERE t.id=$1 AND t.room_id=$2`, [taskId, roomId]);
    if (task?.owner_type && task.name) owner = { kind: task.owner_type === "human" ? "human" : "agent_specialist", name: task.name };
  }
  const dispatch = {
    requestId: bridge.request_id, roomId: bridge.room_id, roomName: bridge.name, state: phase,
    ...(taskId ? { taskId } : {}), ...(owner ? { owner } : {}), summary
  };
  const user = { orgId, principal: source.author };
  try {
    await requireRoomyFeature(db, user, "read");
    await appendMessage(db, user, { role: "event", contextRoomId: roomId, body: bridge.name + " · " + brief(text).slice(0, 600),
      metadata: { sourceId: source.id, directorId, phase, taskId, replyId: posted.message.id, requestId: bridge.request_id, dispatch } });
  } catch (e) {
    if (!(e instanceof AppError && [403,404].includes(e.statusCode))) throw e;
  }
}

export async function planTurn(db: Db, actor: Actor, source: MessageDto, group: boolean,
  routed: { id: string; direct: boolean } | null, mode?: "skills" | "adaptive") {
  const roomId = source.roomId;
  const orgId = actor.orgId;
  const [room] = await db.query<{ preferred: string; human_reply: boolean }>(
    `SELECT r.director_id AS preferred, EXISTS(SELECT 1 FROM message WHERE id=$3 AND room_id=r.id AND author_type='human') AS human_reply
     FROM room r JOIN room_membership m ON m.room_id=r.id AND m.principal_type='human'
     JOIN message src ON src.id=$5 AND src.room_id=r.id AND src.author_type='human' AND src.author_id=m.principal_id
     WHERE r.id=$1 AND m.principal_id=$2 AND m.role IN ('owner','editor') AND r.org_id=$4 AND r.archived_at IS NULL
     FOR KEY SHARE OF src`,
    [roomId, source.author.id, source.replyTo, orgId, source.id]);
  if (!room) return;
  const agents = await writableAgents(db, orgId, roomId);
  const director = directorFor(agents, room.preferred);
  if (!director) {
    if (source.direction?.role === "handoff") {
      const [bridge] = await db.query("SELECT 1 FROM roomy_handoff WHERE org_id=$1 AND user_id=$2 AND message_id=$3 AND to_room_id=$4",
        [orgId, source.author.id, source.id, roomId]);
      if (bridge && !(await db.query("SELECT 1 FROM roomy_message WHERE org_id=$1 AND user_id=$2 AND metadata->>'sourceId'=$3",
        [orgId, source.author.id, source.id])).length) {
        try {
          await requireRoomyFeature(db, actor, "read");
          await appendMessage(db, actor, { role:"event", contextRoomId:roomId,
            body:"El pedido llegó a la sala, pero falta un agente con permiso de escritura. Pedí que incorporen uno.",
            metadata: {sourceId:source.id,phase:"error"} });
        } catch(e) { if (!(e instanceof AppError && [403,404].includes(e.statusCode))) throw e; }
      }
    }
    return;
  }
  const humans = await db.query<{ id: string; name: string; role: string }>(`SELECT u.id, u.name, m.role FROM room_membership m JOIN app_user u ON u.id=m.principal_id
    WHERE m.room_id=$1 AND m.principal_type='human' AND u.org_id=$2 AND u.id<>$3`, [roomId, orgId, source.author.id]);
  const handoff = source.direction?.role === "handoff";
  if (!handoff && humanExchange(source.text, agents, humans.map(h=>h.name), room.human_reply, group && !routed)) return;
  const text = requestText(source);
  if (room.preferred !== director.id) await db.query("UPDATE room SET director_id=$2 WHERE id=$1", [roomId,director.id]);
  // Un encargo explícito al Director es distinto de hablarle directamente a una persona.
  const assignment = text.match(/^(?:director[a]?,?\s+)?(?:asign[aá](?:le|r)?|assign)\s+(?:a\s+|to\s+)?@([\p{L}\d._-]+)[:,]?\s+(.+)$/iu);
  if (assignment) {
    const matches = humans.filter(h => ["owner","editor"].includes(h.role) && normalize(h.name).split(" ")[0] === normalize(assignment[1]!));
    const owner = matches.length === 1 ? matches[0] : null;
    if (owner) {
      const taskId = await assignDirectedTask(db, {orgId,principal:{type:"agent",id:director.id}}, roomId,
        brief(assignment[2]!), {type:"human",id:owner.id});
      await report(db, orgId, source, director.id, "done", taskId
        ? "Asignada a " + owner.name + " (persona). Siguiente paso: " + owner.name + " debe confirmar el inicio en la Mesa."
        : "No se creó otra tarea. Siguiente paso: revisá el título y el responsable en la Mesa.", taskId);
      return;
    }
    if (!mentionedAgents(text,agents).length) {
      await report(db, orgId, source, director.id, "error", "Necesito identificar a una única persona de la sala con permiso de escritura.");
      return;
    }
  }
  const mentions = mentionedAgents(text, agents).filter(a => a.id !== director.id);
  const target = mode && !routed?.direct ? director : agents.find(a => a.id === routed?.id);
  const workers = mentions.length > 1 ? mentions.slice(0, 3) : [mentions[0] ?? target ?? director];
  for (const id of new Set([director.id, ...workers.map(w => w.id)])) {
    if (await overLimit(db, orgId, roomId, id)) {
      await report(db, orgId, source, director.id, "budget", budgetText);
      return;
    }
  }
  const assignments = [];
  for (const worker of workers) {
    const title = brief(text).replace(/^(?:@[\p{L}\d._-]+[, ]*)+/u, "");
    const taskId = !humanCommitment(text) && (handoff || work.test(text)) && !/^\s*(tarea|proyecto):/i.test(text)
      ? await assignDirectedTask(db, { orgId, principal: { type: "agent", id: director.id } }, roomId,
        workers.length > 1 ? worker.name + " · " + title : title, { type: "agent", id: worker.id }) : undefined;
    assignments.push({ directorId: director.id, workerId: worker.id, taskId, workerCount: workers.length,
      ...(mode && worker.id === director.id ? { directorMode: mode } : {}) });
  }
  const topic = brief(text).replace(/^(?:@[\p{L}\d._-]+[:, ]*)+/u, "").replace(/^(?:tarea|proyecto)\s*:\s*/i, "").slice(0, 140);
  const lead = workers[0] === director ? "Me ocupo del pedido." : "Coordino el pedido con " + workers.map(w=>w.name).join(", ") + ".";
  await report(db, orgId, source, director.id, "running",
    lead + (topic ? ` Recibí: «${topic}».` : "") + (assignments.some(a=>a.taskId) ? " Ya figura en la Mesa de Trabajo." : ""), assignments[0]?.taskId);
  return assignments;
}

export function requestText(message: MessageDto) {
  return message.direction?.role === "handoff" ? message.text.slice(message.text.indexOf("\n") + 1) : message.text;
}

export async function finishTurn(db: Db, job: JobRow, source: MessageDto, phase: Direction["phase"], result?: AgentRunResult) {
  const directorId = String(job.payload.directorId);
  const roomId = source.roomId;
  const orgId = job.org_id;
  const taskId = typeof job.payload.taskId === "string" ? job.payload.taskId : undefined;
  const actor: Actor = { orgId, principal: { type: "agent", id: directorId } };
  await db.tx(async q => {
    await requireRoomAccess(q, actor, roomId, "write");
    const error = phase === "error" || phase === "budget";
    const status = error || phase === "approval" ? "bloqueado" : result?.revisionId ? "listo" : "en revision";
    if (taskId) {
      const updated = await q.query(`UPDATE desk_task SET status=$1 WHERE id=$2 AND room_id=$3 AND owner_type='agent'
        AND owner_id=$4 AND status IN ('en curso','bloqueado') RETURNING id`, [status, taskId, roomId, job.agent_id]);
      if (updated.length) await publishDesk(q, actor, roomId);
    }
    let summary = brief(result?.text ?? "").slice(0, 220);
    if (Number(job.payload.workerCount) > 1 && phase !== "approval") {
      // Serialize just the barrier, never model or provider calls.
      await q.query("SELECT id FROM message WHERE id=$1 AND room_id=$2 FOR UPDATE", [source.id, roomId]);
      await q.query(`INSERT INTO director_receipt(request_id, agent_id, phase, summary)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [source.id, job.agent_id, phase, summary]);
      const rows = await q.query<{ name: string; phase: string; summary: string }>(
        `SELECT a.name, r.phase, r.summary FROM director_receipt r JOIN agent a ON a.id=r.agent_id
          WHERE r.request_id=$1 AND a.org_id=$2 ORDER BY a.name, a.id`, [source.id, orgId]);
      if (rows.length < Number(job.payload.workerCount)) return;
      phase = rows.some(r => r.phase === "budget") ? "budget" : rows.some(r => r.phase === "error") ? "error" : "done";
      summary = rows.map(r => r.name + ": " + (r.summary.slice(0,115) || "sin resultado")).join(" · ");
    }
    const inputs = await q.query<{ text: string }>(
      `SELECT text FROM message WHERE room_id=$1 AND reply_to=$2 AND author_type='human'
       ORDER BY seq DESC LIMIT 2`, [roomId, source.id]);
    if (inputs.length) summary += " · Equipo: " + inputs.map(r=>brief(r.text).slice(0,80)).join(" / ");
    const text = phase === "budget" ? budgetText : phase === "approval"
      ? "Se requiere aprobación A2UI. Siguiente paso: la persona autorizada debe revisar la acción antes de continuar."
      : phase === "error" ? (summary ? summary + "\n" : "") + "El pedido quedó bloqueado. Siguiente paso: revisemos el error antes de reintentar."
      : (summary || "No recibí un informe verificable.") + "\nSiguiente paso: " +
        (result?.revisionId ? "revisá la nueva versión en la Mesa de Trabajo." : "revisá el resultado y confirmame si avanzamos.");
    const directReply = directorId === job.agent_id && phase === "done" ? result?.messageId : null;
    await report(txDb(db, q), orgId, source, directorId, phase, text, taskId, directReply);
  });
}
