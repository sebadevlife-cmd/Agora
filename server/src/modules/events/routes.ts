import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf, resolveSession, SESSION_COOKIE } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import type { StoredEvent } from "../../lib/outbox.ts";
import { samePrincipal, type Principal } from "../../lib/principal.ts";
import { RoomEvents } from "../rooms/events.ts";
import { trackRoomReader } from "./presence.ts";
import { buildSnapshot, planResume, type RoomSnapshot } from "./service.ts";

const roomParams = z.object({ roomId: z.string() });
const eventsQuery = z.object({ lastEventId: z.string().max(40).optional() });

const frame = (id: string | null, event: string, data: unknown): string =>
  `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export async function eventRoutes(api: FastifyInstance, { db, config, dispatcher, modules }: ModuleContext) {
  const openStreams = new Set<() => void>();
  api.addHook("preClose", async () => {
    for (const close of [...openStreams]) close();
  });

  api.get("/rooms/:roomId/snapshot", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { snapshot: await buildSnapshot(db, modules, actorOf(request), roomId) };
  });

  /**
   * SSE de la sala. Cada evento lleva id = cursor del outbox; el navegador lo reenvía
   * como Last-Event-ID al reconectar (también se acepta ?lastEventId=). Si no se puede
   * reanudar, el primer evento es "snapshot" con el estado completo y su cursor.
   */
  api.get("/rooms/:roomId/events", async (request, reply) => {
    const actor = actorOf(request);
    const { roomId } = roomParams.parse(request.params);
    const query = eventsQuery.parse(request.query);
    await requireRoomAccess(db, actor, roomId);

    const header = request.headers["last-event-id"];
    const lastEventId = (typeof header === "string" ? header : undefined) ?? query.lastEventId;
    const plan = await planResume(db, roomId, lastEventId?.trim(), config.sseMaxReplay);
    let snapshot: (RoomSnapshot & { reason: string }) | null = null;
    let cursor: bigint;
    if (plan.kind === "snapshot") {
      snapshot = { reason: plan.reason, ...(await buildSnapshot(db, modules, actor, roomId)) };
      cursor = BigInt(snapshot.cursor);
    } else {
      cursor = plan.cursor;
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write("retry: 3000\n\n");
    if (snapshot) res.write(frame(snapshot.cursor, "snapshot", snapshot));

    const untrack = actor.principal.type === "human" ? trackRoomReader(db, roomId, actor.principal.id) : undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      untrack?.();
      unsubscribe();
      openStreams.delete(close);
      res.end();
    };
    const send = (event: StoredEvent) => {
      if (closed) return;
      res.write(frame(event.id, event.type, event));
      if (event.type === RoomEvents.memberRemoved) {
        const removed = (event.payload as { principal?: Principal }).principal;
        if (removed && samePrincipal(removed, actor.principal)) close();
      }
    };
    const unsubscribe = dispatcher.subscribe(roomId, cursor, send);

    // El latido también revalida sesión y membresía: un logout o una baja cierra el stream.
    const token = request.cookies[SESSION_COOKIE] ?? "";
    const heartbeat = setInterval(async () => {
      if (closed) return;
      try {
        const session = await resolveSession(db, token);
        if (!session) return close();
        await requireRoomAccess(db, actor, roomId);
        if (!closed) res.write(": ping\n\n");
      } catch {
        close();
      }
    }, config.sseHeartbeatMs);
    heartbeat.unref();

    openStreams.add(close);
    res.on("close", close);
  });
}
