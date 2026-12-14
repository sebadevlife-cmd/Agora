import { z } from "zod";
import { requireRoomAccess, roomRoles } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import { isUuid } from "../../lib/db.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { defineModule } from "../../lib/module.ts";
import { principalSchema } from "../../lib/principal.ts";
import { getTool } from "../tools/registry.ts";
import { registerApprovalGate, registerToolPolicy } from "../tools/service.ts";
import { capabilitiesFor, CAPABILITY_PATTERN } from "./capabilities.ts";
import * as service from "./service.ts";

registerToolPolicy(async ({ db, actor, roomId, role, tool }) => {
  const ctx = await service.subjectContext(db, actor.orgId, actor.principal, roomId, role);
  const denied = (await service.evaluate(db, ctx, capabilitiesFor(tool))).find((result) => !result.allowed);
  if (denied) {
    return { deny: { code: "capability_denied", message: `No tenés el permiso «${denied.capability}» que exige «${tool.name}».` } };
  }
  const policy = await service.approvalPolicyFor(db, actor.orgId, tool.id);
  return policy?.requireApproval ? { requireApproval: true } : null;
});

registerApprovalGate(service.approvalGate);

const capability = z.string().max(120).regex(CAPABILITY_PATTERN);
const matrixBody = z.object({
  grants: z.array(z.object({
    roomId: z.string().uuid().nullable().optional(),
    subjectType: z.enum(service.subjectTypes),
    subjectId: z.string().max(64).optional(),
    capability,
    effect: z.enum(["allow", "deny"])
  })).max(500).optional(),
  approvalPolicies: z.array(z.object({
    target: z.string().min(1).max(120),
    requireApproval: z.boolean().optional(),
    approverRole: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/).nullable().optional(),
    minApprovals: z.number().int().min(1).max(10).optional()
  })).max(200).optional(),
  approverRoles: z.array(z.object({ userId: z.string().uuid(), role: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/) })).max(500).optional()
});
const checkBody = z.object({
  principal: principalSchema,
  roomId: z.string().uuid().nullable().optional(),
  roomRole: z.enum(roomRoles).nullable().optional(),
  capability: capability.optional(),
  toolId: z.string().max(100).optional()
});
const auditQuery = z.object({
  roomId: z.string().uuid().optional(),
  toolId: z.string().max(100).optional(),
  actorType: z.enum(["human", "agent"]).optional(),
  actorId: z.string().uuid().optional(),
  status: z.enum(["ok", "error", "denied", "pending_approval", "rejected"]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(100),
  format: z.enum(["json", "csv"]).default("json")
});
const voteParams = z.object({ roomId: z.string(), approvalId: z.string() });

export default defineModule({
  name: "permissions",
  order: 140,
  routes(api, { db }) {
    api.get("/permissions", async (request) => ({ permissions: await service.getMatrix(db, actorOf(request)) }));

    api.put("/permissions", async (request) => ({
      permissions: await service.putMatrix(db, actorOf(request), matrixBody.parse(request.body ?? {}))
    }));

    /** Simula la evaluación: qué regla decide para un principal, sala y capacidad (o tool). */
    api.post("/permissions/check", async (request) => {
      const actor = actorOf(request);
      await service.requireOrgAdmin(db, actor);
      const body = checkBody.parse(request.body ?? {});
      const tool = body.toolId ? getTool(body.toolId) : undefined;
      if (body.toolId && !tool) throw notFound("No encontramos esa herramienta.");
      const capabilities = tool ? capabilitiesFor(tool) : body.capability ? [body.capability] : [];
      if (!capabilities.length) throw badRequest("missing_capability", "Indicá una capacidad o una herramienta.");
      let roomRole = body.roomRole ?? null;
      if (body.roomId && !roomRole) {
        const [member] = await db.query<{ role: (typeof roomRoles)[number] }>(
          "SELECT m.role FROM room_membership m JOIN room r ON r.id = m.room_id AND r.org_id = $4 WHERE m.room_id = $1 AND m.principal_type = $2 AND m.principal_id = $3",
          [body.roomId, body.principal.type, body.principal.id, actor.orgId]
        );
        roomRole = member?.role ?? null;
      }
      const ctx = await service.subjectContext(db, actor.orgId, body.principal, body.roomId ?? null, roomRole);
      const results = await service.evaluate(db, ctx, capabilities);
      const policy = tool ? await service.approvalPolicyFor(db, actor.orgId, tool.id) : null;
      return { allowed: results.every((result) => result.allowed), results, approvalPolicy: policy };
    });

    api.get("/audit", async (request, reply) => {
      const { format, ...filters } = auditQuery.parse(request.query);
      const result = await service.queryAudit(db, actorOf(request), filters);
      if (format === "csv") {
        const stamp = new Date().toISOString().slice(0, 10);
        return reply
          .header("Content-Type", "text/csv; charset=utf-8")
          .header("Content-Disposition", `attachment; filename="auditoria-${stamp}.csv"`)
          .send(service.auditCsv(result.entries));
      }
      return result;
    });

    api.get("/rooms/:roomId/approvals/:approvalId/votes", async (request) => {
      const { roomId, approvalId } = voteParams.parse(request.params);
      const { room } = await requireRoomAccess(db, actorOf(request), roomId);
      const [approval] = isUuid(approvalId)
        ? await db.query<{ id: string; tool_id: string; org_id: string }>("SELECT id, tool_id, org_id FROM tool_approval WHERE id = $1 AND room_id = $2", [approvalId, room.id])
        : [];
      if (!approval) throw notFound("No encontramos esa solicitud de aprobación.");
      return {
        votes: await service.votesFor(db, approval.id),
        policy: await service.approvalPolicyFor(db, approval.org_id, approval.tool_id)
      };
    });
  }
});
