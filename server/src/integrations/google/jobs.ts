import { registerJobHandler } from "../../modules/jobs/queue.ts";
import type { Runtime } from "../../modules/jobs/runtime.ts";
import { executeTool } from "../../modules/tools/service.ts";
import { DriveLinks } from "./drive.ts";
import { googleFor, GoogleJobs } from "./integration.ts";
import { MeetImports, runMeetSummary } from "./meet.ts";

registerJobHandler(GoogleJobs.linkSync, {
  async run(ctx) {
    const google = googleFor(ctx.runtime.env);
    return new DriveLinks(google).sync(String(ctx.job.payload.linkId ?? ""), (message) => ctx.progress(message));
  }
});

/** Sondeo incremental por conexión y persona; se reprograma mientras queden vínculos. */
registerJobHandler(GoogleJobs.driveChanges, {
  async run(ctx) {
    const google = googleFor(ctx.runtime.env);
    const links = new DriveLinks(google);
    const connectionId = String(ctx.job.payload.connectionId ?? "");
    const actingUserId = String(ctx.job.payload.actingUserId ?? "");
    const result = await links.applyChanges(connectionId, actingUserId);
    if (!("skipped" in result)) await links.scheduleChanges(ctx.job.org_id, connectionId, actingUserId);
    return result;
  }
});

/** Exportación pedida desde la API: pasa por la tool (aprobación, auditoría, idempotencia por paso). */
registerJobHandler(GoogleJobs.export, {
  run: (ctx) => executeTool(ctx.runtime, {
    toolId: "google_docs.export_artifact",
    args: ctx.job.payload.args,
    actor: ctx.createdBy!,
    roomId: ctx.job.room_id!,
    job: ctx,
    stepKey: "export"
  })
});

registerJobHandler(GoogleJobs.meetImport, {
  run: (ctx) => new MeetImports(googleFor(ctx.runtime.env)).run(ctx)
});

registerJobHandler(GoogleJobs.meetSummary, { run: runMeetSummary });

/** Al arrancar: retoma el sondeo de cambios de cada conexión con vínculos activos. */
export async function resumeChangePolling(runtime: Runtime) {
  if (!runtime.env.autorun) return;
  const google = googleFor(runtime.env);
  const rows = await runtime.db.query<{ org_id: string; connection_id: string; acting_user_id: string }>(
    `SELECT DISTINCT c.org_id, s.connection_id, s.acting_user_id FROM google_sync_state s
       JOIN google_connection c ON c.id = s.connection_id AND c.status = 'active'
       JOIN google_link l ON l.connection_id = s.connection_id AND l.acting_user_id = s.acting_user_id AND l.deleted_at IS NULL`
  );
  const links = new DriveLinks(google);
  for (const row of rows) await links.scheduleChanges(row.org_id, row.connection_id, row.acting_user_id, 5_000);
}
