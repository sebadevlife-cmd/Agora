import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import "./core.ts";
import "./public-docs.ts";
import * as service from "./service.ts";

const roomParams = z.object({ roomId: z.string() });
const toolParams = roomParams.extend({ toolId: z.string().max(100) });
const approvalParams = roomParams.extend({ approvalId: z.string(), decision: z.enum(["approve", "reject"]) });
const putBody = z.object({
  enabled: z.boolean().optional(),
  requiresApproval: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional()
});
const decisionBody = z.object({ reason: z.string().max(500).optional(), comment: z.string().max(500).optional() }).optional();
const listQuery = z.object({ status: z.enum(["pending", "approved", "rejected", "expired"]).optional() });
const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

export default defineModule({
  name: "tools",
  order: 110,
  routes(api, { db }) {
    api.get("/rooms/:roomId/tools", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { tools: await service.listRoomTools(db, actorOf(request), roomId) };
    });

    api.put("/rooms/:roomId/tools/:toolId", async (request) => {
      const { roomId, toolId } = toolParams.parse(request.params);
      return { tool: await service.updateRoomTool(db, actorOf(request), roomId, toolId, putBody.parse(request.body ?? {})) };
    });

    api.get("/rooms/:roomId/approvals", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      const { status } = listQuery.parse(request.query);
      return { approvals: await service.listApprovals(db, actorOf(request), roomId, status) };
    });

    api.post("/rooms/:roomId/approvals/:approvalId/:decision", async (request) => {
      const { roomId, approvalId, decision } = approvalParams.parse(request.params);
      const body = decisionBody.parse(request.body ?? undefined);
      const approval = await service.decideApproval(db, actorOf(request), roomId, approvalId,
        decision === "approve" ? "approved" : "rejected", body?.reason ?? body?.comment ?? "");
      return { approval };
    });

    api.get("/rooms/:roomId/tool-audit", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      const { limit } = auditQuery.parse(request.query);
      const { room } = await requireRoomAccess(db, actorOf(request), roomId, "manage", { allowArchived: true });
      const rows = await db.query<Record<string, unknown>>(
        `SELECT id, actor_type, actor_id, tool_id, artifact_id, revision_id, args_hash, status, error_code, job_id, step_key, created_at
           FROM tool_audit WHERE room_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [room.id, limit]
      );
      return {
        entries: rows.map((row) => ({
          id: row.id,
          actor: { type: row.actor_type, id: row.actor_id },
          toolId: row.tool_id,
          artifactId: row.artifact_id,
          revisionId: row.revision_id,
          argsHash: row.args_hash,
          status: row.status,
          errorCode: row.error_code,
          jobId: row.job_id,
          createdAt: new Date(row.created_at as string).toISOString()
        }))
      };
    });
  }
});
