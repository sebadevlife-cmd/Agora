import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import type { ModuleContext } from "../../lib/module.ts";
import { SSH_ADDRESS, SSH_HOST_SLUG, SSH_SECRET, SSH_USER } from "../superadmin/ssh-hosts.ts";
import {
  addWidget,
  getPanel,
  getPanelPulse,
  registerServerFromPanel,
  removeWidget,
  resetPanel,
  setServerEnabled,
  updatePanelSettings,
  updateWidget
} from "./service.ts";

const roomParams = z.object({ roomId: z.string() });
const widgetParams = z.object({ roomId: z.string(), widgetId: z.string() });
const serverParams = z.object({ roomId: z.string(), hostId: z.string() });

const settingsBody = z.object({
  enabled: z.boolean().optional(),
  hoverPreview: z.boolean().optional()
}).strict().refine((value) => value.enabled !== undefined || value.hoverPreview !== undefined, {
  message: "Indicá enabled o hoverPreview."
});

const widgetBody = z.object({
  kind: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(80).optional(),
  size: z.enum(["sm", "md", "lg"]).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  position: z.number().int().min(0).max(1000).optional()
}).strict();

const widgetPatch = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  size: z.enum(["sm", "md", "lg"]).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  position: z.number().int().min(0).max(1000).optional()
}).strict();

const serverBody = z.object({
  host: z.string().trim().regex(SSH_HOST_SLUG, "Usá minúsculas, números y guiones (por ejemplo odoo-ised)."),
  address: z.string().trim().regex(SSH_ADDRESS, "Dirección o nombre de host inválido."),
  user: z.string().trim().regex(SSH_USER, "Usuario SSH inválido."),
  port: z.number().int().min(1).max(65535).optional(),
  label: z.string().trim().max(120).optional(),
  secretName: z.string().trim().regex(SSH_SECRET, "El secreto debe empezar con ssh. (por ejemplo ssh.odoo_ised).").optional(),
  knownHosts: z.string().trim().max(4000).optional()
}).strict();

const serverToggleBody = z.object({ enabled: z.boolean() }).strict();

/** Rutas del panel de mando por sala. Todo cuelga de /rooms/:roomId/panel. */
export async function panelRoutes(api: FastifyInstance, { db }: ModuleContext) {
  api.get("/rooms/:roomId/panel", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return getPanel(db, actorOf(request), roomId);
  });

  api.get("/rooms/:roomId/panel/pulse", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return getPanelPulse(db, actorOf(request), roomId);
  });

  api.put("/rooms/:roomId/panel", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const body = settingsBody.parse(request.body ?? {});
    await updatePanelSettings(db, actorOf(request), roomId, body);
    return getPanel(db, actorOf(request), roomId);
  });

  api.post("/rooms/:roomId/panel/widgets", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = widgetBody.parse(request.body ?? {});
    await addWidget(db, actorOf(request), roomId, body);
    return reply.status(201).send(await getPanel(db, actorOf(request), roomId));
  });

  api.put("/rooms/:roomId/panel/widgets/:widgetId", async (request) => {
    const { roomId, widgetId } = widgetParams.parse(request.params);
    const body = widgetPatch.parse(request.body ?? {});
    await updateWidget(db, actorOf(request), roomId, widgetId, body);
    return getPanel(db, actorOf(request), roomId);
  });

  api.delete("/rooms/:roomId/panel/widgets/:widgetId", async (request) => {
    const { roomId, widgetId } = widgetParams.parse(request.params);
    await removeWidget(db, actorOf(request), roomId, widgetId);
    return getPanel(db, actorOf(request), roomId);
  });

  api.post("/rooms/:roomId/panel/reset", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    await resetPanel(db, actorOf(request), roomId);
    return getPanel(db, actorOf(request), roomId);
  });

  api.post("/rooms/:roomId/panel/servers", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = serverBody.parse(request.body ?? {});
    const host = await registerServerFromPanel(db, actorOf(request), roomId, body);
    return reply.status(201).send({ ...(await getPanel(db, actorOf(request), roomId)), registeredHost: host });
  });

  api.put("/rooms/:roomId/panel/servers/:hostId", async (request) => {
    const { roomId, hostId } = serverParams.parse(request.params);
    const body = serverToggleBody.parse(request.body ?? {});
    await setServerEnabled(db, actorOf(request), roomId, hostId, body.enabled);
    return getPanel(db, actorOf(request), roomId);
  });
}
