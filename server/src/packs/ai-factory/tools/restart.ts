import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { isUuid } from "../../../lib/db.ts";
import { badRequest, forbidden } from "../../../lib/errors.ts";
import { registerTool } from "../../../modules/packs/index.ts";
import { requireHumanApproval } from "../mode.ts";

const run = promisify(execFile);

registerTool({
  id: "ops.restart_agora",
  name: "Reiniciar el servicio Ágora",
  description: "Solicita aprobación humana para reiniciar únicamente agora.service en el Hetzner de Ágora.",
  category: "ops", risk: "external", defaultEnabled: false, defaultRequiresApproval: true,
  input: z.object({}).strict(),
  async handler(_input, ctx) {
    const directory = process.env.AIFACTORY_AGORA_RESTART_DIR;
    if (directory !== "/var/lib/agora-ops-restart" || !ctx.job || !isUuid(ctx.job.id)) {
      throw forbidden("El reinicio aprobado sólo está disponible en el host configurado de Ágora y dentro de un trabajo.");
    }
    if (ctx.actor.principal.type !== "agent" || !Array.isArray(ctx.config.allowedAgentIds) ||
        !ctx.config.allowedAgentIds.includes(ctx.actor.principal.id)) {
      throw forbidden("Esta herramienta requiere la asignación de AI Factory.");
    }
    const { approvedBy } = await requireHumanApproval(ctx, "Reiniciar Ágora");
    const marker = `${directory}/${ctx.job.id}`;
    const unit = `agora-restart-${ctx.job.id}`;
    try {
      await writeFile(marker, "pending\n", { flag: "wx", mode: 0o600, flush: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if ((await readFile(marker, "utf8")).trim() === "scheduled") {
        return { data: { unit, approvedBy, scheduled: true }, summary: "El reinicio ya fue programado. Verificá la salud del servicio." };
      }
      throw badRequest("restart_unconfirmed", "Ya se intentó programar. Verificá el estado del servicio antes de pedir otro reinicio.");
    }
    try {
      await run("/usr/bin/systemd-run", ["--quiet", `--unit=${unit}`, "--on-active=15s", "/usr/bin/systemctl", "restart", "agora.service"],
        { timeout: 5000 });
    } catch {
      throw badRequest("restart_unconfirmed", "Systemd no confirmó la programación. Verificá el estado del servicio.");
    }
    await writeFile(marker, "scheduled\n", { mode: 0o600, flush: true });
    return { data: { unit, approvedBy, scheduled: true }, summary: "Reinicio aprobado y programado en 15 segundos." };
  }
});
