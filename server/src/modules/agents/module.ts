import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { writableAgents } from "./router.ts";
import { directorFor, finishTurn, overLimit, requestText, TurnBudget } from "./director.ts";
import { JobWait, registerJobHandler } from "../jobs/queue.ts";
import { runtimeOf, type Runtime } from "../jobs/runtime.ts";
import { postMessage, toMessageDto } from "../messages/service.ts";
import type { MessageRow } from "../messages/repo.ts";
import { configLayerSchema } from "./config.ts";
import "./templates.ts";
import "./tools.ts";
import { runAgent } from "./runtime.ts";
import * as service from "./service.ts";
import { AGENT_REPLY_JOB, MessageTrigger } from "./trigger.ts";

const triggers = new WeakMap<Runtime, MessageTrigger>();

export function triggerOf(runtime: Runtime): MessageTrigger {
  let trigger = triggers.get(runtime);
  if (!trigger) {
    trigger = new MessageTrigger(runtime);
    triggers.set(runtime, trigger);
  }
  return trigger;
}

registerJobHandler(AGENT_REPLY_JOB, {
  async run(ctx) {
    const { job, runtime } = ctx;
    const messageId = String(job.payload.messageId ?? "");
    const [row] = await runtime.db.query<MessageRow>("SELECT * FROM message WHERE id = $1 AND room_id = $2", [messageId, job.room_id]);
    if (!row) return { skipped: "message_not_found" };
    const message = toMessageDto(row);
    if (job.payload.spontaneous === true) {
      const turn = await ctx.memo("conversation-turn", async () => {
        const [state] = await runtime.db.query<{ continued: boolean; busy: boolean; recent: boolean }>(
          `SELECT
             EXISTS (SELECT 1 FROM message
                       WHERE room_id = $1 AND author_type = 'human' AND seq > $2::bigint) AS continued,
             EXISTS (SELECT 1 FROM job
                       WHERE room_id = $1 AND kind = 'agent.reply' AND status = 'running'
                         AND (created_at, id) < ($3::timestamptz, $4::uuid)) AS busy,
             EXISTS (SELECT 1 FROM job
                       WHERE room_id = $1 AND agent_id = $5 AND kind = 'agent.reply' AND status = 'succeeded'
                         AND result->>'skipped' IS NULL AND finished_at > now() - interval '15 seconds') AS recent`,
          [job.room_id, message.seq, job.created_at, job.id, job.agent_id]
        );
        return { giveWay: !message.attachments.length && Boolean(state?.continued || state?.busy || (job.payload.group === true && state?.recent)) };
      });
      if (turn.giveWay) return { skipped: "conversation_turn" };
    }
    const steer = typeof job.payload.steer === "string" ? job.payload.steer : "";
    if (job.payload.directorId && message.author.type === "human") {
      const roomId = message.roomId;
      await requireRoomAccess(runtime.db, { orgId: job.org_id, principal: message.author }, roomId, "write");
      const delegated = job.payload.directorId !== job.agent_id;
      const instruction = requestText(message);
      try {
        if (await overLimit(runtime.db, job.org_id, roomId, job.agent_id!)) throw new TurnBudget();
        const result = await runAgent(runtime, ctx, {
          orgId: job.org_id, roomId, agentId: job.agent_id!, instruction, sourceMessage: { ...message, text: instruction },
          taskContext: [steer, delegated ? "Entregá al Director un informe breve con el resultado comprobado y el pendiente. No subdelegues."
            : "Sos el Director de la sala. Sintetizá acuerdos, resultado y próximo paso con responsable."].filter(Boolean).join("\n"),
          disableFollowUps: Boolean(job.payload.directorMode) || Boolean(message.direction) || Number(job.payload.workerCount) > 1
        });
        const exhausted = result.flowCapped || await overLimit(runtime.db, job.org_id, roomId, job.agent_id!);
        if (exhausted || result.approvalPending || delegated || job.payload.taskId || message.direction || !result.messageId) {
          await finishTurn(runtime.db, job, message, exhausted ? "budget" : result.approvalPending ? "approval" : result.toolCalls.length && result.toolCalls.every(c => !c.ok) ? "error" : "done", result);
        }
        return result;
      } catch (error) {
        if (error instanceof JobWait) await finishTurn(runtime.db, job, message, "approval");
        if (!(error instanceof TurnBudget)) throw error;
        await finishTurn(runtime.db, job, message, "budget");
        return { skipped: "max_cost" };
      }
    }
    return runAgent(runtime, ctx, {
      orgId: job.org_id, roomId: job.room_id!, agentId: job.agent_id!, instruction: message.text, sourceMessage: message,
      ...(steer ? { taskContext: steer } : {})
    });
  },
  async onFailed(runtime, job) {
    if (!job.payload.directorId) return;
    const [row] = await runtime.db.query<MessageRow>("SELECT * FROM message WHERE id=$1 AND room_id=$2", [job.payload.messageId, job.room_id]);
    if (row) await finishTurn(runtime.db, job, toMessageDto(row), "error");
  }
});

registerJobHandler(service.AGENT_TASK_JOB, {
  async run(ctx) {
    const { job, runtime } = ctx;
    return runAgent(runtime, ctx, {
      orgId: job.org_id,
      roomId: job.room_id!,
      agentId: job.agent_id!,
      instruction: String(job.payload.instruction ?? ""),
      model: typeof job.payload.model === "string" ? job.payload.model : null
    });
  },
  async onFailed(runtime, job, info) {
    if (!job.room_id || !job.agent_id) return;
    const msg = String(info?.message ?? "");
    const hint =
      /relation .* does not exist|column .* does not exist/i.test(msg)
        ? "Parece faltar una migración o hay un desajuste en la base de datos. Conviene correr `npm --prefix server run migrate` y revisar el último cambio."
        : /quota|rate|429|limit/i.test(msg)
          ? "El proveedor de modelos alcanzó su límite temporal o de cuota. Revisá el modelo de respaldo en Modelos."
          : "Revisá los logs del servicio (`journalctl -u agora -n 30`) para ver el detalle técnico.";
    await postMessage(
      runtime.db,
      { orgId: job.org_id, principal: { type: "agent", id: job.agent_id } },
      job.room_id,
      {
        text: `⚠️ Me tropecé con un fallo interno al procesar este pedido (\`${info?.code || "error"}\`: ${msg.slice(0, 140)}).\nPista: ${hint}`,
        idempotencyKey: `job-failed:${job.id}`
      }
    );
  }
});

const roomParams = z.object({ roomId: z.string() });
const agentParams = roomParams.extend({ agentId: z.string() });
const profileParams = z.object({ agentId: z.string() });
const putConfigBody = configLayerSchema.extend({ replace: z.boolean().optional() });
const profileBody = configLayerSchema.extend({ templateKey: z.string().max(63).nullable().optional() });
const runBody = z.object({
  instruction: z.string().trim().min(1).max(12000),
  model: z.string().max(120).optional(),
  idempotencyKey: z.string().min(1).max(200).optional()
});
const jobsQuery = z.object({ active: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

export default defineModule({
  name: "agents",
  order: 120,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    runtime.onStart(async (rt) => {
      if (rt.env.autorun) await triggerOf(rt).start();
    });
    runtime.onStop((rt) => triggerOf(rt).stop());

    api.get("/rooms/:roomId/agents", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      return { agents: await service.listRoomAgents(runtime, actorOf(request), roomId) };
    });

    api.get("/rooms/:roomId/agents/:agentId/config", async (request) => {
      const { roomId, agentId } = agentParams.parse(request.params);
      return service.getRoomAgentConfig(runtime, actorOf(request), roomId, agentId);
    });

    api.put("/rooms/:roomId/agents/:agentId/config", async (request) => {
      const { roomId, agentId } = agentParams.parse(request.params);
      const { replace, ...patch } = putConfigBody.parse(request.body ?? {});
      return service.updateRoomAgentConfig(runtime, actorOf(request), roomId, agentId, patch, { replace });
    });

    api.delete("/rooms/:roomId/agents/:agentId/config", async (request) => {
      const { roomId, agentId } = agentParams.parse(request.params);
      return service.updateRoomAgentConfig(runtime, actorOf(request), roomId, agentId, {}, { replace: true });
    });

    api.post("/rooms/:roomId/agents/:agentId/tasks", async (request, reply) => {
      const { roomId, agentId } = agentParams.parse(request.params);
      const body = runBody.parse(request.body ?? {});
      const header = request.headers["idempotency-key"];
      const result = await service.requestAgentTask(runtime, actorOf(request), roomId, agentId, {
        ...body, idempotencyKey: typeof header === "string" ? header : body.idempotencyKey
      });
      runtime.queue.wake();
      return reply.status(result.created ? 202 : 200).send({ job: result.job });
    });

    api.get("/rooms/:roomId/agent-jobs", async (request) => {
      const { roomId } = roomParams.parse(request.params);
      const query = jobsQuery.parse(request.query);
      return { jobs: await service.listRoomJobs(ctx.db, actorOf(request), roomId, { active: query.active === "true", limit: query.limit }) };
    });

    api.get("/agents/:agentId/profile", async (request) => {
      const { agentId } = profileParams.parse(request.params);
      return service.getAgentProfile(runtime, actorOf(request), agentId);
    });

    api.put("/agents/:agentId/profile", async (request) => {
      const { agentId } = profileParams.parse(request.params);
      const { templateKey, ...patch } = profileBody.parse(request.body ?? {});
      return service.updateAgentProfile(runtime, actorOf(request), agentId, patch, templateKey);
    });
  },
  roomSnapshot: async (q, { room }) => ({
    ...await service.agentJobsSnapshot(q, room.id),
    directorId: directorFor(await writableAgents(q, room.org_id, room.id), room.director_id ?? undefined)?.id ?? null
  })
});
