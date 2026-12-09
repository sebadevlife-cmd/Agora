import { z } from "zod";
import type { Db } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { OUTBOX_CHANNEL } from "../../lib/outbox.ts";
import { registerJobHandler, type JobContext } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import * as messages from "../messages/service.ts";
import type { MessageDto } from "../messages/service.ts";
import { registerTool } from "../tools/registry.ts";
import { meetOf, type Meet } from "./context.ts";
import { dispatchAgent, findRoomAgentByName } from "./dispatch.ts";
import { ensureRoomAgent, ensureScribeAgent, SCRIBE_SLUG } from "./scribe.ts";

export const MEET_CHAT_INVITE_JOB = "meet.chat_invite";

const INVITE = /\b(?:invit\p{L}*|sum\p{L}*|tra[eé]\p{L}*|llam\p{L}*)\s+a(?:l)?\s+(.{2,40}?)\s+a\s+la\s+(?:reuni[oó]n|llamada|videollamada|meet)\b/iu;
const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

/** "invitá a Clara a la reunión" → "Clara". */
export function parseInvite(text: string): string | null {
  const match = text.match(INVITE);
  if (!match) return null;
  return match[1]!.replace(/^@/, "").replace(/[.,;:!?¿¡]+$/g, "").trim() || null;
}

const isScribe = (name: string) => ["escriba", "el escriba", "la escriba"].includes(fold(name));

/** La instancia de Meet de la app (la usan el disparador y la tool, que no reciben el contexto del módulo). */
let current: { meet: Meet } | null = null;
export const setTriggerMeet = (meet: Meet) => {
  current = { meet };
};

async function inviteByName(db: Db, meet: Meet, orgId: string, roomId: string, name: string, requestedBy: { type: "human" | "agent"; id: string }) {
  if (isScribe(name)) {
    const scribeId = await db.tx((q) => ensureScribeAgent(q, orgId));
    await ensureRoomAgent(db, orgId, roomId, scribeId);
    return dispatchAgent(db, meet, { orgId, roomId, agentId: scribeId, role: "scribe", requestedBy });
  }
  const agent = await findRoomAgentByName(db, roomId, name);
  if (!agent) throw new AppError(404, "agent_not_found", `No hay un agente llamado «${name}» en esta sala.`);
  const role = agent.slug === SCRIBE_SLUG ? "scribe" : "specialist";
  return dispatchAgent(db, meet, { orgId, roomId, agentId: agent.id, role, requestedBy });
}

/** Trabajo meet.chat_invite: convoca al agente pedido en el chat y avisa si no se pudo. */
async function runChatInvite(ctx: JobContext) {
  const { runtime, job } = ctx;
  const payload = job.payload as { messageId: string; name: string; author: { type: "human"; id: string } };
  const meet = meetOf(runtime.ctx);
  try {
    const result = await ctx.memo("dispatch", async () => {
      const { dispatch, created } = await inviteByName(runtime.db, meet, job.org_id, job.room_id!, payload.name, payload.author);
      return { dispatchId: dispatch.id, agentId: dispatch.agentId, created };
    });
    return result;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const [agent] = await runtime.db.query<{ principal_id: string }>(
      "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' AND role = 'agent' ORDER BY created_at LIMIT 1",
      [job.room_id]
    );
    if (agent) {
      await ctx.commitStep("notice", async (txdb) => {
        await messages.postMessage(txdb, { orgId: job.org_id, principal: { type: "agent", id: agent.principal_id } }, job.room_id!, {
          idempotencyKey: `meet-invite:${payload.messageId}`,
          text: `No pude sumar a ${payload.name} a la reunión: ${error.message}`,
          replyTo: payload.messageId
        });
        return null;
      });
    }
    return { failed: error.code };
  }
}

registerJobHandler(MEET_CHAT_INVITE_JOB, { run: runChatInvite });

registerTool({
  id: "meet.invite_agent",
  name: "Sumar un agente a la reunión",
  description: "Convoca a un agente de la sala (o al Escriba) a la reunión de voz en curso. Usala cuando alguien pide «invitá a <nombre> a la reunión».",
  category: "meet",
  risk: "write",
  input: z.object({ agentName: z.string().trim().min(1).max(80) }),
  async handler(input, ctx) {
    if (!current) throw new AppError(409, "livekit_required", "La reunión con agentes no está disponible.");
    const principal = ctx.actor.principal as { type: "human" | "agent"; id: string };
    const { dispatch, created } = await inviteByName(ctx.db, current.meet, ctx.actor.orgId, ctx.roomId, input.agentName, principal);
    return { data: { dispatchId: dispatch.id, agentId: dispatch.agentId, created }, summary: created ? `Convoqué a ${input.agentName} a la reunión.` : `${input.agentName} ya estaba convocado.` };
  }
});

/**
 * Lee message.created del outbox (cursor propio en meet_trigger_state) y convierte los
 * pedidos "invitá a <agente> a la reunión" en trabajos meet.chat_invite (uno por mensaje).
 */
export class InviteTrigger {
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
    } catch {
      // Sin LISTEN (PGlite en algunos modos): queda el sondeo.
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
          if (await this.pollOnce()) this.runtime.queue.wake();
        } while (this.pending && !this.stopped);
      } catch (error) {
        if (!this.stopped) this.runtime.log.error({ err: error }, "meet: falló el disparador de invitaciones");
      } finally {
        this.running = false;
      }
    })();
  }

  async pollOnce(): Promise<number> {
    const { db, queue } = this.runtime;
    return db.tx(async (q) => {
      const [state] = await q.query<{ cursor: string; initialized: boolean }>("SELECT cursor, initialized FROM meet_trigger_state WHERE id = 1 FOR UPDATE");
      if (!state) return 0;
      if (!state.initialized) {
        await q.query("UPDATE meet_trigger_state SET initialized = true, cursor = (SELECT coalesce(max(id), 0) FROM event_outbox) WHERE id = 1");
        return 0;
      }
      const rows = await q.query<{ id: string; org_id: string; room_id: string; payload: { message: MessageDto } }>(
        `SELECT id, org_id, room_id, payload FROM event_outbox
          WHERE type = 'message.created' AND actor_type = 'human' AND room_id IS NOT NULL AND id > $1
          ORDER BY id LIMIT 500`,
        [state.cursor]
      );
      let enqueued = 0;
      let cursor = BigInt(state.cursor);
      for (const row of rows) {
        cursor = BigInt(row.id) > cursor ? BigInt(row.id) : cursor;
        const message = row.payload.message;
        const name = parseInvite(message.text ?? "");
        if (!name) continue;
        const { created } = await queue.enqueueTx(q, {
          orgId: row.org_id,
          roomId: row.room_id,
          kind: MEET_CHAT_INVITE_JOB,
          idempotencyKey: `invite:${message.id}`,
          maxAttempts: 2,
          payload: { messageId: message.id, name, author: message.author },
          createdBy: message.author
        });
        if (created) enqueued += 1;
      }
      if (cursor > BigInt(state.cursor)) await q.query("UPDATE meet_trigger_state SET cursor = $1 WHERE id = 1", [cursor.toString()]);
      return enqueued;
    });
  }
}
