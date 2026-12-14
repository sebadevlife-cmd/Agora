import { z } from "zod";
import { newId } from "../../../lib/ids.ts";
import { AppError, badRequest } from "../../../lib/errors.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import {
  AGORA_CODE_PATH, AGORA_DEPLOY_HOST, AGORA_DEPLOY_SECRET,
  deployScript, preflightScript, runDeployTransport
} from "../connectors/agora-deploy.ts";
import { requireHumanApproval, setting } from "../mode.ts";
import { DEPLOY_RUN_STALE_MS, releaseStaleDeployRuns } from "../deploy-runs.ts";

interface DeployRow {
  id: string;
  start_commit: string | null;
  deployed_commit: string | null;
  migrations: string[];
  backup_path: string | null;
  health: string | null;
  status: string;
  created_at: Date;
  approved_by: string | null;
}

const SHA = /^[0-9a-f]{40}$/;

function markers(output: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^::([A-Z_]+)(?:=(.*))?$/);
    if (match && !found.has(match[1]!)) found.set(match[1]!, match[2] ?? "");
  }
  return found;
}

function dirtyLines(output: string): string {
  const lines = output.split(/\r?\n/);
  const at = lines.indexOf("::DIRTY");
  return lines.slice(at + 1, at + 6).filter((line) => line.trim()).join(" · ").slice(0, 400);
}

function short(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "—";
}

async function evidence(ctx: ToolContext, taskId: string | undefined, text: string): Promise<void> {
  if (!taskId) return;
  const [task] = await ctx.db.query<{ id: string }>(
    "SELECT id FROM desk_task WHERE id = $1 AND room_id = $2", [taskId, ctx.roomId]);
  if (!task) throw badRequest("task_not_found", "La tarea indicada no existe en esta sala.");
  await ctx.db.query(
    "UPDATE desk_task SET details = left(details || $2, 20000) WHERE id = $1",
    [taskId, `\n${text}`.slice(0, 4000)]
  );
}

async function knownHostsFor(ctx: ToolContext): Promise<string> {
  const own = typeof ctx.config.knownHosts === "string" ? ctx.config.knownHosts.trim() : "";
  if (own) return own;
  const rows = await ctx.db.query<{ config: { knownHosts?: unknown } | null }>(
    "SELECT config FROM room_tool_setting WHERE room_id = $1 AND tool_id LIKE 'ops.%' AND config IS NOT NULL",
    [ctx.roomId]
  ).catch(() => []);
  for (const row of rows) {
    const value = row.config?.knownHosts;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

async function finish(
  ctx: ToolContext, id: string, patch: {
    status: "succeeded" | "failed"; start?: string | null; deployed?: string | null;
    migrations?: string[]; backup?: string | null; health?: string | null; detail: string;
  }
): Promise<void> {
  await ctx.db.query(
    `UPDATE deploy_run SET status = $2, start_commit = COALESCE($3, start_commit),
            deployed_commit = COALESCE($4, deployed_commit), migrations = string_to_array($5, ','),
            backup_path = COALESCE($6, backup_path), health = COALESCE($7, health),
            detail = $8, finished_at = now()
      WHERE id = $1`,
    [id, patch.status, patch.start ?? null, patch.deployed ?? null,
      patch.migrations?.join(",") ?? "", patch.backup ?? null, patch.health ?? null, patch.detail.slice(0, 4000)]
  );
}

function pastRun(row: DeployRow, reused: boolean, approvedBy: string) {
  return {
    data: {
      reused, status: row.status, startCommit: row.start_commit, deployedCommit: row.deployed_commit,
      migrations: row.migrations, backupPath: row.backup_path, health: row.health, approvedBy,
      host: AGORA_DEPLOY_HOST, codePath: AGORA_CODE_PATH
    },
    summary: reused
      ? `El commit ${short(row.deployed_commit)} ya estaba desplegado desde ${new Date(row.created_at).toISOString().slice(0, 16).replace("T", " ")} UTC. No repetí el despliegue.`
      : `El despliegue de ${short(row.deployed_commit)} ya está en curso.`
  };
}

registerTool({
  id: "ops.deploy",
  name: "Ops: desplegar Ágora de punta a punta",
  description: "Despliega origin/main en el servidor de producción con respaldo previo, typecheck, migraciones, reinicio y health con rollback. Siempre requiere aprobación humana y el secreto dedicado ssh.agora_deploy.",
  category: "deploy",
  risk: "publish",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  secrets: [AGORA_DEPLOY_SECRET],
  input: z.object({
    commit: z.string().regex(/^[0-9a-f]{7,40}$/i, "Commit inválido.").optional(),
    taskId: z.string().uuid().optional()
  }),
  async handler(input, ctx) {
    const { approvedBy } = await requireHumanApproval(ctx, "Un despliegue a producción");
    // Limpieza por si el barrido todavía no pasó: un intento vencido no bloquea el reintento.
    const released = await releaseStaleDeployRuns(ctx.db).catch(() => []);

    let key: string;
    try {
      key = await ctx.secret(AGORA_DEPLOY_SECRET);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) {
        throw badRequest("ssh_unconfigured",
          "Falta el secreto ssh.agora_deploy en la bóveda. Cargá una clave SSH dedicada con permiso para desplegar en el servidor de producción y reiniciá Ágora. No se reutiliza ssh.agora_read, que es de sólo lectura.");
      }
      throw error;
    }

    const knownHosts = await knownHostsFor(ctx);
    if (!knownHosts) {
      throw badRequest("ssh_unconfigured", "Falta knownHosts en la configuración de la tool para verificar la identidad del servidor.");
    }
    const options = {
      key,
      user: setting(ctx, "user", "AIFACTORY_DEPLOY_SSH_USER", "agora"),
      port: Number(setting(ctx, "port", "AIFACTORY_DEPLOY_SSH_PORT", "22")),
      knownHosts,
      timeoutMs: 120_000
    };

    const preflight = await runDeployTransport(options, preflightScript()).catch(() => {
      throw badRequest("deploy_ssh_failed", `No pude conectar por SSH a ${AGORA_DEPLOY_HOST} con ssh.agora_deploy. Revisá la clave, el usuario y knownHosts. No se tocó nada.`);
    });
    const before = markers(preflight.output);
    if (before.has("DIRTY") || preflight.exitCode === 10) {
      throw badRequest("deploy_local_changes",
        `Hay archivos modificados sin commitear en ${AGORA_CODE_PATH}. No se bajó nada.${dirtyLines(preflight.output) ? ` Archivos: ${dirtyLines(preflight.output)}` : ""} Registralos en un commit o descartalos, y volvé a pedir el despliegue.`);
    }
    const branch = before.get("BRANCH") ?? "";
    const startCommit = before.get("HEAD") ?? "";
    const target = before.get("TARGET") ?? "";
    if (preflight.exitCode !== 0 || !SHA.test(startCommit) || !SHA.test(target)) {
      throw badRequest("deploy_preflight_failed",
        `No pude leer el estado del servidor (${before.get("FAIL") ?? `código ${preflight.exitCode}`}). No se tocó nada.`);
    }
    if (branch !== "main") {
      throw badRequest("deploy_branch", `El servidor está en la rama «${branch || "detached"}», no en main. No se desplegó.`);
    }
    if (input.commit && !target.startsWith(input.commit.toLowerCase())) {
      throw badRequest("deploy_commit_changed",
        `origin/main está en ${short(target)}, no en ${input.commit}. Actualizá el pedido o desplegá el commit actual.`);
    }

    const [prior] = await ctx.db.query<DeployRow>(
      `SELECT id, start_commit, deployed_commit, migrations, backup_path, health, status, created_at, approved_by
         FROM deploy_run WHERE org_id = $1 AND target_commit = $2 AND status IN ('running', 'succeeded')
        ORDER BY created_at DESC LIMIT 1`,
      [ctx.actor.orgId, target]
    );
    if (prior) {
      if (prior.status === "succeeded") return pastRun(prior, true, approvedBy);
      const minutes = Math.max(1, Math.floor((Date.now() - new Date(prior.created_at).getTime()) / 60_000));
      throw badRequest("deploy_in_progress",
        `El despliegue de ${short(target)} está en curso desde hace ${minutes} ${minutes === 1 ? "minuto" : "minutos"}. Esperá el resultado; si el intento queda cortado, se libera solo a los ${DEPLOY_RUN_STALE_MS / 60_000} minutos.`);
    }

    const runId = newId();
    try {
      await ctx.db.query(
        `INSERT INTO deploy_run (id, org_id, room_id, job_id, task_id, requested_by_type, requested_by_id,
                                 approved_by, host, code_path, branch, start_commit, target_commit)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [runId, ctx.actor.orgId, ctx.roomId, ctx.job?.id ?? null, input.taskId ?? null,
          ctx.actor.principal.type, ctx.actor.principal.id, approvedBy, AGORA_DEPLOY_HOST,
          AGORA_CODE_PATH, branch, startCommit, target]
      );
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const [existing] = await ctx.db.query<DeployRow>(
        `SELECT id, start_commit, deployed_commit, migrations, backup_path, health, status, created_at, approved_by
           FROM deploy_run WHERE org_id = $1 AND target_commit = $2 AND status IN ('running', 'succeeded')
          ORDER BY created_at DESC LIMIT 1`,
        [ctx.actor.orgId, target]
      );
      if (existing?.status === "succeeded") return pastRun(existing, true, approvedBy);
      const minutes = existing ? Math.max(1, Math.floor((Date.now() - new Date(existing.created_at).getTime()) / 60_000)) : 1;
      throw badRequest("deploy_in_progress",
        `El despliegue de ${short(target)} está en curso desde hace ${minutes} ${minutes === 1 ? "minuto" : "minutos"}. Esperá el resultado; si el intento queda cortado, se libera solo a los ${DEPLOY_RUN_STALE_MS / 60_000} minutos.`);
    }

    const result = await runDeployTransport({ ...options, timeoutMs: 900_000 }, deployScript(target)).catch(async (error: unknown) => {
      const detail = `[deploy] se cortó la conexión SSH durante el despliegue: ${(error as Error)?.message ?? "sin detalle"}. Revisá el respaldo y el estado del servicio antes de reintentar.`.slice(0, 1000);
      await finish(ctx, runId, { status: "failed", start: startCommit, health: "failed", detail });
      await evidence(ctx, input.taskId, detail).catch(() => undefined);
      throw badRequest("deploy_ssh_failed", detail);
    });
    const after = markers(result.output);
    const migrations = (after.get("MIGRATIONS") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
    const backup = after.get("BACKUP") ?? null;
    const deployed = after.get("DEPLOYED") ?? null;
    const rolledBack = after.get("ROLLED_BACK") ?? null;
    const fail = after.get("FAIL") ?? "";
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");

    if (result.exitCode !== 0) {
      const detail = [
        `[deploy ${stamp} UTC] falló en ${fail || `código ${result.exitCode}`}.`,
        `Partida ${short(after.get("START") ?? startCommit)}; objetivo ${short(target)}.`,
        backup ? `Respaldo: ${backup}.` : "Sin respaldo confirmado.",
        rolledBack ? `Rollback a ${short(rolledBack)}.` : "",
        fail === "typecheck" ? "El servicio no se reinició; el código volvió al commit de partida." : ""
      ].filter(Boolean).join(" ");
      await finish(ctx, runId, {
        status: "failed", start: after.get("START") ?? startCommit, deployed: rolledBack, migrations,
        backup, health: after.get("HEALTH") ?? "failed", detail
      });
      await evidence(ctx, input.taskId, detail).catch(() => undefined);

      if (fail === "typecheck") {
        throw badRequest("deploy_typecheck_failed",
          `${detail} Revisá el log de typecheck en el respaldo y corregí el commit.`);
      }
      if (fail === "health") {
        throw badRequest("deploy_health_failed",
          `${detail} El health no respondió 200 con el commit esperado. Revisá el servicio y el respaldo antes de reintentar.`);
      }
      if (fail === "local_changes") {
        throw badRequest("deploy_local_changes", `${detail} No se desplegó.`);
      }
      throw badRequest("deploy_failed", `${detail} Revisá el detalle antes de reintentar.`);
    }

    if (after.get("HEALTH") !== "ok" || deployed !== target) {
      const detail = `[deploy ${stamp} UTC] el health no confirmó ${short(target)} (corre ${short(deployed)}).`;
      await finish(ctx, runId, {
        status: "failed", start: after.get("START") ?? startCommit, deployed, migrations,
        backup, health: "failed", detail
      });
      await evidence(ctx, input.taskId, detail).catch(() => undefined);
      throw badRequest("deploy_health_failed", `${detail} No se confirmó el despliegue.`);
    }

    const finished = [
      `[deploy ${stamp} UTC] ${short(startCommit)} → ${short(target)}; health OK.`,
      `Migraciones: ${migrations.length ? migrations.join(", ") : "ninguna nueva"}.`,
      backup ? `Respaldo: ${backup}.` : "",
      released.some((row) => row.target_commit === target) ? "Se liberó un intento anterior cortado del mismo commit." : ""
    ].filter(Boolean).join(" ");
    await finish(ctx, runId, {
      status: "succeeded", start: after.get("START") ?? startCommit, deployed: target, migrations,
      backup, health: "ok", detail: finished
    });
    await evidence(ctx, input.taskId, finished).catch(() => undefined);

    return {
      data: {
        reused: false, status: "succeeded", approvedBy, host: AGORA_DEPLOY_HOST, codePath: AGORA_CODE_PATH,
        branch, startCommit: after.get("START") ?? startCommit, targetCommit: target, deployedCommit: target,
        migrations, backupPath: backup, health: "ok"
      },
      summary: `Desplegué ${short(target)} en producción (antes ${short(after.get("START") ?? startCommit)}). ${migrations.length ? `${migrations.length} migración(es). ` : ""}Health OK. Respaldo: ${backup ?? "—"}.${released.some((row) => row.target_commit === target) ? " Se liberó un intento anterior cortado del mismo commit." : ""}`
    };
  }
});
