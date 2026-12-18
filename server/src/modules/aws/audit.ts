import type { Queryable } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { AwsScope } from "./types.ts";

// Auditoría por llamada. Guarda qué se hizo, con qué latencia y con qué correlación;
// nunca el payload ni la credencial.

export interface AwsAuditEntry {
  id: string;
  correlationId: string;
  service: string;
  operation: string;
  resource: string;
  status: "ok" | "error";
  errorCode: string | null;
  latencyMs: number;
  createdAt: string;
}

export interface AwsAuditCall {
  service: string;
  operation: string;
  resource: string;
}

export async function recordAwsCall(
  q: Queryable,
  scope: AwsScope,
  call: AwsAuditCall,
  outcome: { status: "ok" | "error"; errorCode?: string | null; latencyMs: number }
): Promise<void> {
  await q.query(
    `INSERT INTO aws_call_audit (id, org_id, room_id, run_id, connection_id, correlation_id, actor_type, actor_id,
       service, operation, resource, status, error_code, latency_ms)
     VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [newId(), scope.orgId, scope.roomId, scope.runId, scope.correlationId, scope.principal.type, scope.principal.id,
      call.service, call.operation, call.resource.slice(0, 300), outcome.status, outcome.errorCode ?? null, Math.max(0, Math.round(outcome.latencyMs))]
  );
}

/** Envuelve una llamada: mide, audita y deja pasar el error tal cual. */
export async function withAwsCall<T>(scope: AwsScope, call: AwsAuditCall, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    const value = await fn();
    await recordAwsCall(scope.db, scope, call, { status: "ok", latencyMs: Date.now() - started });
    return value;
  } catch (error) {
    const code = error instanceof AppError ? error.code : "aws_call_failed";
    await recordAwsCall(scope.db, scope, call, { status: "error", errorCode: code, latencyMs: Date.now() - started });
    throw error;
  }
}

interface AuditRow {
  id: string;
  service: string;
  operation: string;
  resource: string;
  status: string;
  error_code: string | null;
  latency_ms: number;
  correlation_id: string;
  actor_type: string;
  actor_id: string;
  created_at: Date;
}

export async function listAwsAudit(q: Queryable, orgId: string, runId: string): Promise<AwsAuditEntry[]> {
  const rows = await q.query<AuditRow>(
    `SELECT * FROM aws_call_audit WHERE org_id = $1 AND run_id = $2 ORDER BY created_at, id`,
    [orgId, runId]
  );
  return rows.map((row) => ({
    id: row.id,
    correlationId: row.correlation_id,
    service: row.service,
    operation: row.operation,
    resource: row.resource,
    status: row.status === "ok" ? "ok" : "error",
    errorCode: row.error_code,
    latencyMs: Number(row.latency_ms),
    createdAt: new Date(row.created_at).toISOString()
  }));
}
