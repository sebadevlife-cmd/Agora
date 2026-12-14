import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { onApprovalDecided } from "../tools/service.ts";
import { onSecretStored } from "../vault/service.ts";
import { actOnAlert, listAlerts, onApprovalRejected, resolveForSecret } from "./service.ts";

// Una denegación frena la tarea del agente; guardar una credencial destraba lo que la esperaba.
onApprovalDecided(onApprovalRejected);
onSecretStored(resolveForSecret);

const actionParams = z.object({
  roomId: z.string().uuid(),
  alertId: z.string().uuid(),
  action: z.enum(["resolve", "retry", "dismiss"])
});

export default defineModule({
  name: "alerts",
  order: 140,
  routes(api, ctx) {
    api.get("/alerts", async (request) => ({ alerts: await listAlerts(ctx.db, actorOf(request)) }));

    api.post("/rooms/:roomId/alerts/:alertId/:action", async (request) => {
      const { roomId, alertId, action } = actionParams.parse(request.params);
      return actOnAlert(ctx.db, actorOf(request), roomId, alertId, action);
    });
  }
});
