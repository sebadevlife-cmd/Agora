import type { FastifyInstance } from "fastify";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import { isUuid, type Db } from "../../lib/db.ts";
import { badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { decideCti, getBaseline, listDecisions, saveBaseline, snapshotRoom } from "./service.ts";

/** Rutas del piloto: línea base aprobada y decisiones de la tarjeta. */
export function registerCtiRoutes(scope: FastifyInstance, runtime: { db: Db }): void {
  scope.get<{ Params: { roomId: string }; Querystring: { targetRoomId?: string } }>("/rooms/:roomId/cti/baseline", async (request) => {
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(runtime.db, actor, request.params.roomId);
    const targetRoomId = request.query.targetRoomId;
    if (!targetRoomId || !isUuid(targetRoomId)) return { baseline: null };
    const [target] = await runtime.db.query<{ id: string; name: string }>("SELECT id, name FROM room WHERE id = $1 AND org_id = $2", [targetRoomId, actor.orgId]);
    if (!target) throw notFound("No encontramos la sala a vigilar.");
    const baseline = await getBaseline(runtime.db, target.id);
    return {
      baseline: baseline
        ? { targetRoomId: target.id, targetRoomName: target.name, fingerprint: baseline.fingerprint, approvedAt: baseline.approvedAt }
        : null
    };
  });

  scope.put<{ Params: { roomId: string }; Body: { targetRoomId?: string } }>("/rooms/:roomId/cti/baseline", async (request) => {
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(runtime.db, actor, request.params.roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona autorizada aprueba la línea base.");
    const targetRoomId = request.body?.targetRoomId;
    if (!targetRoomId || !isUuid(targetRoomId)) throw badRequest("invalid_target", "Indicá la sala a vigilar.");
    const target = await requireRoomAccess(runtime.db, actor, targetRoomId);
    const snapshot = await snapshotRoom(runtime.db, target.room.id);
    const baseline = await saveBaseline(runtime.db, { orgId: actor.orgId, roomId: target.room.id, snapshot, by: actor.principal });
    return {
      baseline: { targetRoomId: target.room.id, targetRoomName: target.room.name, fingerprint: baseline.fingerprint, approvedAt: baseline.approvedAt }
    };
  });

  scope.get<{ Params: { roomId: string }; Querystring: { status?: string } }>("/rooms/:roomId/cti/decisions", async (request) => {
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(runtime.db, actor, request.params.roomId);
    const status = request.query.status as "pending" | "approved" | "evidence_requested" | "dismissed" | "stale" | undefined;
    return { decisions: await listDecisions(runtime.db, room.id, status) };
  });

  scope.post<{ Params: { roomId: string; decisionId: string }; Body: { decision?: "approve" | "evidence" | "dismiss"; reason?: string } }>(
    "/rooms/:roomId/cti/decisions/:decisionId/decide",
    async (request) => {
      const actor = actorOf(request);
      const decision = request.body?.decision;
      if (decision !== "approve" && decision !== "evidence" && decision !== "dismiss") {
        throw badRequest("invalid_decision", "La decisión tiene que ser approve, evidence o dismiss.");
      }
      return { decision: await decideCti(runtime.db, actor, request.params.roomId, request.params.decisionId, decision, request.body?.reason ?? "") };
    }
  );
}
