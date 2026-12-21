import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import type { JobContext } from "../jobs/queue.ts";
import { LlmError } from "../llm/errors.ts";
import { complete, type CompleteInput } from "../llm/gateway.ts";
import type { ToolSpec, Usage } from "../llm/types.ts";
import type { ConsultationReport } from "../messages/repo.ts";
import type { ToolResult } from "../tools/service.ts";
import { overLimit, TurnBudget } from "./director.ts";
import type { Pseudonymizer } from "./pii.ts";

const batch = z.strictObject({
  tasks: z.array(z.strictObject({
    title: z.string().trim().min(1).max(64),
    brief: z.string().trim().min(1).max(1200)
  })).min(1).max(2)
});
const parameters = z.toJSONSchema(batch, { io: "input" });
delete parameters.$schema;

// Private to a single Director turn. Never registered as a callable room tool.
export const consultTool: ToolSpec = {
  name: "director.consult",
  description: "Una sola tanda opcional de 1–2 análisis independientes. Cada consulta recibe solo su título y consigna, sin herramientas ni historial.",
  parameters
};

type Options = Pick<CompleteInput, "refs" | "routing" | "preferredRef" | "taskType"> & {
  pii: Pseudonymizer;
  usage: Usage;
  reports: ConsultationReport[];
};

const denied = (message: string): ToolResult => ({ ok: false, error: { code: "consult_invalid", message } });
const control = /⟦(?:a2ui|secret|credencial|card|suggestions)⟧/i;

export async function consult(job: JobContext, args: unknown, options: Options): Promise<ToolResult> {
  const { runtime, db, createdBy, job: { org_id: orgId, room_id: roomId, agent_id: agentId, payload, id: jobId } } = job;
  const pilot = runtime.env.directorPilot;
  if (!roomId || !agentId || pilot?.roomId !== roomId || pilot.mode !== "adaptive" ||
      payload.directorMode !== "adaptive" || payload.directorId !== agentId ||
      createdBy?.principal.type !== "human" || createdBy.orgId !== orgId || options.reports.length) {
    return denied("Consulta no disponible. Resolvé con los datos del turno.");
  }
  const parsed = batch.safeParse(args);
  if (!parsed.success) return denied("Indicá una o dos consignas breves e independientes.");
  const tasks = options.pii.pseudonymizeDeep(parsed.data.tasks);
  if (tasks.some(t => control.test(t.title + t.brief)) ||
      new Set(tasks.map(t => t.brief.toLowerCase().replace(/\s+/g," "))).size !== tasks.length) {
    return denied("Evitá pedidos duplicados o tarjetas en las consultas.");
  }

  const check = async () => {
    await requireRoomAccess(db, createdBy, roomId, "write");
    await requireRoomAccess(db, { orgId, principal: { type: "agent", id: agentId } }, roomId, "write");
    if (await overLimit(db, orgId, roomId, agentId)) throw new TurnBudget();
  };
  const analyze = async (task: typeof tasks[number], index: number) => {
    await check();
    return job.memo("consult:" + index, async () => {
      const error = { phase: "error" as const, text: "Sin análisis verificable.", usage: { inputTokens: 0, outputTokens: 0 } };
      try {
        const { response, provider } = await complete(runtime, {
          orgId, roomId, agentId, jobId, taskType: options.taskType, routing: options.routing,
          refs: options.refs, preferredRef: options.preferredRef, forcePseudonymization: true,
          request: {
            system: "Analizá únicamente esta consigna. Devolvé una conclusión breve, razones y límites. No tenés acceso a la sala ni podés ejecutar acciones. Solo texto.",
            messages: [{ role: "user", content: task.title + "\n" + task.brief }],
            tools: [], maxTokens: 900
          }
        });
        const text = options.pii.pseudonymize(response.text.trim()).slice(0, 2400);
        if (!text || control.test(text) || response.toolCalls.length || ["rules","pybot"].includes(provider.id)) {
          return { ...error, usage: response.usage };
        }
        return { phase: "done" as const, text, usage: response.usage };
      } catch (e) {
        if (!(e instanceof LlmError)) throw e;
        if (e.kind === "budget") throw new TurnBudget();
        return error;
      }
    });
  };

  // With a ceiling, account for the first inference before starting the second.
  const [cap] = await db.query<{ limited: boolean }>(
    `SELECT max_cost IS NOT NULL OR EXISTS(
       SELECT 1 FROM llm_budget WHERE enabled AND org_id=$2 AND hard_limit_usd IS NOT NULL
       AND (scope='org' OR (scope='room' AND scope_id=$1) OR (scope='agent' AND scope_id=$3))
     ) AS limited FROM room WHERE id=$1 AND org_id=$2`, [roomId, orgId, agentId]);
  const results = [];
  if (cap?.limited === false && tasks.length > 1) {
    const settled = await Promise.allSettled(tasks.map(analyze));
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  } else {
    for (const [index, task] of tasks.entries()) results.push(await analyze(task, index));
  }
  await check();
  for (const [index, result] of results.entries()) {
    options.usage.inputTokens += result.usage.inputTokens;
    options.usage.outputTokens += result.usage.outputTokens;
    options.reports.push({ title: tasks[index]!.title, text: result.text, phase: result.phase });
  }
  return { ok: true, data: { reports: options.reports }, artifactId: null, revisionId: null,
    summary: "Consultas internas. No se ejecutaron acciones." };
}
