import type { Queryable } from "../../lib/db.ts";

/**
 * Un intento `running` más viejo que esto se da por cortado. El transporte SSH del
 * despliegue corta a los 15 minutos; 20 deja margen para el respaldo y el rollback.
 */
export const DEPLOY_RUN_STALE_MS = 20 * 60_000;

export const DEPLOY_RUN_STALE_NOTE =
  "[deploy] sin resultado después de 20 minutos: el intento quedó cortado y se liberó el commit para reintentar.";

export interface ReleasedDeployRun {
  id: string;
  target_commit: string;
}

/**
 * Marca `failed` los intentos `running` vencidos. Sin esto, el índice único de
 * `deploy_run` bloquea ese commit para siempre. Es idempotente: sólo toca `running`.
 */
export async function releaseStaleDeployRuns(db: Queryable, now = new Date()): Promise<ReleasedDeployRun[]> {
  return db.query<ReleasedDeployRun>(
    `UPDATE deploy_run
        SET status = 'failed', health = 'failed', finished_at = $1,
            detail = left(detail || $2, 4000)
      WHERE status = 'running' AND created_at < $3::timestamptz
      RETURNING id, target_commit`,
    [now, `\n${DEPLOY_RUN_STALE_NOTE}`, new Date(now.getTime() - DEPLOY_RUN_STALE_MS)]
  );
}
