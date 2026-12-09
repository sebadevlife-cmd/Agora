import type { FastifyInstance } from "fastify";
import type { Db } from "../src/lib/db.ts";
import { enqueueTx } from "../src/modules/jobs/queue.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { JOB_ADVANCE } from "../src/modules/workflows/engine.ts";
import type { RuntimeClient } from "./runtime-support.ts";

export interface StepView {
  id: string;
  type: string;
  status: string;
  agentId: string | null;
  approvalId: string | null;
  input: any;
  output: any;
  error: any;
}

export interface RunView {
  id: string;
  status: string;
  vars: Record<string, unknown>;
  error: unknown;
  steps: StepView[];
}

export const drain = (app: FastifyInstance) => runtimeOf(app.agora).queue.drain({ ignoreDelay: true });

export const getRun = async (api: RuntimeClient, roomId: string, runId: string): Promise<RunView> =>
  (await api.get(`/rooms/${roomId}/runs/${runId}`)).json().run;

export const step = (run: RunView, id: string) => run.steps.find((s) => s.id === id)!;

/**
 * Lleva una ejecución hasta el final: procesa la cola, adelanta las esperas y decide cada
 * aprobación (pasos human_approval y tools con aprobación). Devuelve el orden de las decisiones.
 */
export async function runToEnd(
  app: FastifyInstance, db: Db, api: RuntimeClient, roomId: string, runId: string,
  options: { reject?: string[]; max?: number } = {}
): Promise<{ run: RunView; decisions: string[]; waits: string[] }> {
  const decisions: string[] = [];
  const waits: string[] = [];
  let run = await getRun(api, roomId, runId);
  for (let round = 0; round < (options.max ?? 40); round += 1) {
    await drain(app);
    run = await getRun(api, roomId, runId);
    if (!["running", "waiting"].includes(run.status)) break;
    const pending = run.steps.filter((s) => s.status === "waiting" && s.type !== "parallel");
    if (!pending.length) continue;
    for (const s of pending) {
      if (s.type === "wait") {
        waits.push(s.id);
        await db.query("UPDATE workflow_run_step SET wake_at = now() - interval '1 second' WHERE run_id = $1 AND step_id = $2", [runId, s.id]);
        const [owner] = await db.query<{ org_id: string; room_id: string }>("SELECT org_id, room_id FROM workflow_run WHERE id = $1", [runId]);
        await enqueueTx(db, {
          orgId: owner!.org_id, roomId: owner!.room_id, kind: JOB_ADVANCE,
          idempotencyKey: `test:${runId}:${s.id}:wake:${round}`, payload: { runId }
        });
        continue;
      }
      const decision = options.reject?.includes(s.id) ? "reject" : "approve";
      const res = await api.post(`/rooms/${roomId}/runs/${runId}/steps/${s.id}/${decision}`, { comment: decision === "approve" ? "Va" : "No" });
      if (res.statusCode !== 200) throw new Error(`No pude decidir ${s.id}: ${res.body}`);
      decisions.push(`${s.id}:${decision}`);
    }
  }
  return { run, decisions, waits };
}
