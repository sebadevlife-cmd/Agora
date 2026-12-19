import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { OUTBOX_CHANNEL } from "../../lib/outbox.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import type { Actor } from "../../lib/principal.ts";
import { armTimer, forgetMemory, peekMemory, remember } from "../always-on/service.ts";
import { insertAlert, responsibleHuman } from "../alerts/service.ts";
import { postMessage } from "../messages/service.ts";
import { roomReaders } from "../events/presence.ts";
import { txDb, type JobQueue } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import type { MessageDto } from "../messages/service.ts";
import { learnDecisionRule } from "../soul/service.ts";
import {
  DELEGATION_STEER, LEARN_PROPOSE, LEARN_SAVED, OBJECTIVE_STEER, OBJECTIVE_TIMER,
  followUpMinutes, isAffirmation, isCorrection, objectiveFollowUp, proposedRule, readObjective
} from "./intent.ts";
import { mentionedAgents, routeMessage, writableAgents } from "./router.ts";

export const AGENT_REPLY_JOB = "agent.reply";

const MENTION_BURST_LIMIT = 6;
const AGENT_ONLY_BURST_LIMIT = 2;

async function recentAgentMessagesSinceHuman(q: Queryable, roomId: string): Promise<number> {
  const [lastHuman] = await q.query<{ seq: string }>(
    `SELECT seq FROM message WHERE room_id = $1 AND author_type = 'human' ORDER BY seq DESC LIMIT 1`,
    [roomId]
  );
  if (!lastHuman) return Number.POSITIVE_INFINITY;
  const [count] = await q.query<{ n: number }>(
    // Los rastros de un handoff descartado no cuentan como vuelta: si contaran, cada
    // rastro haría más probable la próxima ráfaga.
    `SELECT count(*)::int AS n FROM message
      WHERE room_id = $1 AND author_type = 'agent' AND seq > $2::bigint
        AND coalesce(idempotency_key, '') NOT LIKE 'handoff-dropped:%'`,
    [roomId, lastHuman.seq]
  );
  return count?.n ?? 0;
}

async function agentHasRunningJob(q: Queryable, roomId: string, agentId: string): Promise<boolean> {
  const [row] = await q.query(
    `SELECT 1 FROM job
      WHERE room_id = $1 AND agent_id = $2 AND kind = $3 AND status = 'running'
      LIMIT 1`,
    [roomId, agentId, AGENT_REPLY_JOB]
  );
  return Boolean(row);
}

type HandoffDropReason = "burst" | "hourly" | "busy";

/** Frase del rastro, con el motivo concreto y una salida que la persona puede tomar. */
export function handoffDropText(input: {
  reason: HandoffDropReason; targetName: string; alternativeName?: string | null;
}): string {
  const alternative = input.alternativeName ? ` o pedíselo a ${input.alternativeName}` : "";
  switch (input.reason) {
    case "burst":
      return `No le pasé el pedido a ${input.targetName}: la sala ya lleva ${AGENT_ONLY_BURST_LIMIT} mensajes seguidos de agentes sin que hable una persona. Probá de nuevo en un rato${alternative}.`;
    case "hourly":
      return `No le pasé el pedido a ${input.targetName}: la sala ya usó los ${MENTION_BURST_LIMIT} pedidos entre agentes de esta hora. Probá de nuevo más tarde${alternative}.`;
    case "busy":
      return `No le pasé el pedido a ${input.targetName}: está ocupado con otro trabajo. Probá de nuevo cuando termine${alternative}.`;
  }
}

/**
 * Deja el rastro de un pedido descartado, una sola vez por mensaje y destinatario.
 * Lo escribe el agente que pidió la mano y menciona a quien tiene que verlo: la persona
 * que escribió, o el humano responsable de la sala si el pedido salió de un agente.
 * Si el motivo es «ocupado», además queda un aviso con dueño y motivo para el barrido.
 */
async function recordDroppedHandoff(db: Db, input: {
  orgId: string; roomId: string; message: MessageDto;
  drops: Array<{ target: { id: string; name: string }; reason: HandoffDropReason }>;
  agents: Array<{ id: string; name: string }>; runningIds: Set<string>;
}): Promise<void> {
  const { orgId, roomId, message, drops, agents, runningIds } = input;
  const people = await findPeople(db, orgId, [message.author]);
  const authorName = people.get(personKey(message.author))?.name;
  const responsible = message.author.type === "agent" ? await responsibleHuman(db, roomId, null) : null;
  const recipient = responsible?.name ?? authorName ?? null;

  for (const drop of drops) {
    const alternative = agents.find((agent) =>
      agent.id !== drop.target.id && agent.id !== message.author.id && !runningIds.has(agent.id)
    );
    const line = handoffDropText({ reason: drop.reason, targetName: drop.target.name, alternativeName: alternative?.name ?? null });
    const text = recipient ? `@${recipient} ${line}` : line;
    try {
      await postMessage(db, { orgId, principal: message.author }, roomId, {
        idempotencyKey: `handoff-dropped:${message.id}:${drop.target.id}`,
        text
      });
    } catch {
      // Si quien pidió ya no está en la sala, el aviso de abajo igual queda.
    }
    if (drop.reason === "busy") {
      await insertAlert(db, {
        orgId, roomId, kind: "stuck", agentId: drop.target.id,
        title: `Pedido sin entregar: ${drop.target.name}`.slice(0, 220),
        reason: line,
        needed: `Probá de nuevo cuando ${drop.target.name} termine${alternative ? ` o pedíselo a ${alternative.name}` : ""}.`,
        dedupeKey: `handoff_busy:${roomId}:${drop.target.id}`
      });
    }
  }
}

/** Una mención @agente en un mensaje de otro agente lo despierta una sola vez. */
export async function delegateMention(db: Db, queue: JobQueue, orgId: string, roomId: string, message: MessageDto): Promise<number> {
  // Un agente despertado por Roomy no encadena otro agente ni vuelve a despertar a Roomy.
  if (isUuid(message.id)) {
    const [origin] = await db.query<{ kind: string }>(
      `SELECT j.kind FROM message m JOIN job j ON m.idempotency_key = 'job:' || j.id::text || ':reply' WHERE m.id = $1`,
      [message.id]
    );
    if (origin?.kind === "roomy.wake") return 0;
  }
  const agents = await writableAgents(db, orgId, roomId);
  const mentioned = mentionedAgents(message.text, agents).filter((agent) => agent.id !== message.author.id);
  if (!mentioned.length) return 0;

  const running = await db.query<{ agent_id: string }>(
    `SELECT agent_id FROM job
      WHERE room_id = $1 AND kind = $2 AND status = 'running' AND agent_id = ANY($3::uuid[])`,
    [roomId, AGENT_REPLY_JOB, agents.map((agent) => agent.id)]
  );
  const runningIds = new Set(running.map((row) => row.agent_id));

  // Guarda de ráfaga: después de un mensaje humano se permite una sola vuelta agente-a-agente.
  // Si ya hay dos o más mensajes de agentes desde el último humano, no encolamos más.
  const agentMessagesSinceHuman = await recentAgentMessagesSinceHuman(db, roomId);
  const [recent] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM job
      WHERE room_id = $1 AND kind = $2 AND idempotency_key LIKE 'mention:%' AND created_at > now() - interval '1 hour'`,
    [roomId, AGENT_REPLY_JOB]
  );
  const burstFull = agentMessagesSinceHuman >= AGENT_ONLY_BURST_LIMIT;
  const hourlyFull = (recent?.n ?? 0) >= MENTION_BURST_LIMIT;

  const drops: Array<{ target: (typeof mentioned)[number]; reason: HandoffDropReason }> = [];
  const targets: typeof mentioned = [];
  for (const agent of mentioned) {
    if (burstFull) drops.push({ target: agent, reason: "burst" });
    else if (hourlyFull) drops.push({ target: agent, reason: "hourly" });
    else if (runningIds.has(agent.id)) drops.push({ target: agent, reason: "busy" });
    else targets.push(agent);
  }

  let enqueued = 0;
  for (const agent of targets) {
    const { created } = await queue.enqueueTx(db, {
      orgId,
      roomId,
      agentId: agent.id,
      kind: AGENT_REPLY_JOB,
      idempotencyKey: `mention:${message.id}:${agent.id}`,
      payload: { messageId: message.id, spontaneous: false, group: true, steer: DELEGATION_STEER },
      createdBy: message.author
    });
    if (created) enqueued += 1;
  }
  if (drops.length) {
    await recordDroppedHandoff(db, { orgId, roomId, message, drops, agents, runningIds });
  }
  return enqueued;
}

// Margen para eventos con id menor confirmados después (transacciones concurrentes en otras salas).
const RESCAN_SECONDS = 30;

/**
 * Convierte cada message.created de una persona en un trabajo agent.reply. Lee el outbox
 * con un cursor persistente (sin tocar el módulo de mensajes); la clave reply:<mensaje>
 * garantiza un solo trabajo por mensaje aunque un evento se lea dos veces.
 */
export class MessageTrigger {
  private timer: NodeJS.Timeout | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private running = false;
  private pending = false;
  private stopped = true;

  constructor(private readonly runtime: Runtime) {}

  async start(): Promise<void> {
    this.stopped = false;
    try {
      this.unlisten = await this.runtime.db.listen(OUTBOX_CHANNEL, () => this.wake());
    } catch (error) {
      this.runtime.log.warn({ err: error }, "El disparador de agentes no pudo escuchar el outbox; sigo con sondeo");
    }
    this.timer = setInterval(() => this.wake(), this.runtime.env.pollMs);
    this.timer.unref();
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.unlisten?.().catch(() => undefined);
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  wake(): void {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      return;
    }
    this.running = true;
    void (async () => {
      try {
        do {
          this.pending = false;
          const enqueued = await this.pollOnce();
          if (enqueued) this.runtime.queue.wake();
        } while (this.pending && !this.stopped);
      } catch (error) {
        if (!this.stopped) this.runtime.log.error({ err: error }, "Fallo en el disparador de agentes");
      } finally {
        this.running = false;
      }
    })();
  }

  /**
   * Procesa los mensajes nuevos. La primera vez sólo fija el piso: lo que ya estaba
   * en el outbox (datos sembrados, historia) nunca dispara respuestas.
   */
  async pollOnce(): Promise<number> {
    const { db, env, queue } = this.runtime;
    return db.tx(async (q) => {
      const [state] = await q.query<{ cursor: string; floor: string; initialized: boolean }>(
        "SELECT cursor, floor, initialized FROM agent_trigger_state WHERE id = 1 FOR UPDATE"
      );
      if (!state) return 0;
      if (!state.initialized) {
        await q.query(
          `UPDATE agent_trigger_state SET initialized = true,
                  cursor = (SELECT coalesce(max(id), 0) FROM event_outbox),
                  floor = (SELECT coalesce(max(id), 0) FROM event_outbox)
            WHERE id = 1`
        );
        return 0;
      }
      const rows = await q.query<{ id: string; org_id: string; room_id: string; payload: { message: MessageDto } }>(
        `SELECT id, org_id, room_id, payload FROM event_outbox
          WHERE type = 'message.created' AND actor_type IN ('human', 'agent') AND room_id IS NOT NULL AND id > $2
            AND (id > $1 OR created_at > now() - $3 * interval '1 second')
          ORDER BY id LIMIT 500`,
        [state.cursor, state.floor, RESCAN_SECONDS]
      );
      let enqueued = 0;
      let cursor = BigInt(state.cursor);
      for (const row of rows) {
        if (BigInt(row.id) > cursor) cursor = BigInt(row.id);
        const message = row.payload.message;
        if (message.author.type === "agent") {
          enqueued += await delegateMention(txDb(db, q), queue, row.org_id, row.room_id, message);
          continue;
        }
        const readers = roomReaders(db, row.room_id);
        const humanCount = new Set([...readers, message.author.id]).size;
        const [room] = await q.query<{ archived_at: Date | null }>("SELECT archived_at FROM room WHERE id = $1", [row.room_id]);
        if (!room || room.archived_at) continue;
        const [artifact] = await q.query<{ type: string }>(
          "SELECT type FROM artifact WHERE room_id = $1 AND archived_at IS NULL ORDER BY created_at LIMIT 1",
          [row.room_id]
        );
        const objective = readObjective(message.text);
        let agent = await routeMessage(q, {
          orgId: row.org_id, roomId: row.room_id, text: message.text, artifactType: artifact?.type ?? null,
          defaultModel: env.defaultModel, group: humanCount > 1
        });
        if (!agent && objective) {
          agent = await routeMessage(q, {
            orgId: row.org_id, roomId: row.room_id, text: message.text, artifactType: artifact?.type ?? null,
            defaultModel: env.defaultModel, group: false
          });
        }
        if (!agent) continue;
        // No encolar si el agente elegido ya está corriendo un trabajo en la sala (mención a sí mismo / ya en ejecución).
        if (await agentHasRunningJob(q, row.room_id, agent.id)) continue;
        const actor: Actor = { orgId: row.org_id, principal: message.author };
        const steer = await steerFor(q, actor, row.room_id, agent.id, message);
        const waitMs = agent.direct || !readers.size ? 0 : humanCount === 1
          ? 1_200 : Math.min(9_000, 2_400 + 800 * humanCount + 350 * agent.agentCount);
        const { created } = await queue.enqueueTx(q, {
          orgId: row.org_id,
          roomId: row.room_id,
          agentId: agent.id,
          kind: AGENT_REPLY_JOB,
          idempotencyKey: `reply:${message.id}`,
          payload: { messageId: message.id, spontaneous: waitMs > 0, group: humanCount > 1, ...(steer ? { steer } : {}) },
          ...(waitMs ? { runAt: new Date(new Date(message.createdAt).getTime() + waitMs) } : {}),
          createdBy: message.author
        });
        if (created) enqueued += 1;
      }
      if (cursor > BigInt(state.cursor)) {
        await q.query("UPDATE agent_trigger_state SET cursor = $1 WHERE id = 1", [cursor.toString()]);
      }
      return enqueued;
    });
  }
}

async function steerFor(q: Queryable, actor: Actor, roomId: string, agentId: string, message: MessageDto) {
  const parts: string[] = [];
  const objective = readObjective(message.text);
  if (objective) {
    parts.push(OBJECTIVE_STEER);
    await remember(q, actor, roomId, agentId, "objetivos/vigente", objective.slice(0, 4000));
    const [armed] = await q.query(
      "SELECT 1 FROM agent_timer WHERE room_id = $1 AND agent_id = $2 AND status = 'armed' AND name = $3",
      [roomId, agentId, OBJECTIVE_TIMER]
    );
    if (!armed) {
      await armTimer(q, actor, roomId, agentId, {
        name: OBJECTIVE_TIMER,
        instruction: objectiveFollowUp(objective),
        fireAt: new Date(Date.now() + followUpMinutes(objective) * 60_000),
        idempotencyKey: `objective:${message.id}`
      });
    }
  }
  if (isCorrection(message.text)) {
    const rule = proposedRule(message.text);
    await remember(q, actor, roomId, agentId, "aprendizaje/pendiente", rule ? `regla: ${rule}` : "pedir: La persona rechazó lo último y no dejó el criterio.");
    parts.push(LEARN_PROPOSE);
  } else if (isAffirmation(message.text)) {
    const pending = await peekMemory(q, roomId, agentId, "aprendizaje/pendiente");
    const rule = pending?.startsWith("regla: ") ? pending.slice("regla: ".length).trim() : "";
    if (rule && await agentAskedToLearn(q, roomId, message.id)) {
      const saved = await learnDecisionRule(q, actor, roomId, rule);
      await forgetMemory(q, roomId, agentId, "aprendizaje/pendiente");
      if (saved) parts.push(LEARN_SAVED);
    }
  }
  return parts.join("\n\n");
}

async function agentAskedToLearn(q: Queryable, roomId: string, messageId: string) {
  const [row] = await q.query<{ text: string; author_type: string }>(
    "SELECT text, author_type FROM message WHERE room_id = $1 AND id <> $2 ORDER BY seq DESC LIMIT 1",
    [roomId, messageId]
  );
  return row?.author_type === "agent" && /soul|regla|criterio de la sala/i.test(row.text);
}
