import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { badRequest } from "../../lib/errors.ts";
import { registerTool } from "../tools/registry.ts";
import { listToolWidgets } from "./summary.ts";
import {
  addWidget,
  getPanel,
  removeWidget,
  resetPanel,
  updatePanelSettings,
  updateWidget
} from "./service.ts";

/**
 * Panel de mando de la sala: el agente agrega, cambia o quita widgets desde el
 * chat. Sólo toca la configuración de esta sala; los datos de cada widget se
 * calculan en vivo y no se pueden editar por acá.
 */
registerTool({
  id: "room.panel",
  name: "Configurar el panel de mando de la sala",
  description:
    "Configura el panel de mando de esta sala (la pestaña junto a Conversación). Acciones: list (ver widgets actuales y disponibles), add (agregar o actualizar un widget por kind), update (cambiar título, tamaño o config de un widget existente), remove (quitar un widget), reset (volver a la plantilla de la sala) y settings (activar/desactivar el panel o la vista previa al pasar el puntero). Kinds: status, tasks, alerts, approvals, artifacts, activity, agents, usage, servers, cti.findings, cti.rules, prospecting. Para cti.rules podés pasar config con health, network, audit, forensic, inApp, email, webhook y diskPct (por defecto 92).",
  category: "room",
  risk: "write",
  input: z.object({
    action: z.enum(["list", "add", "update", "remove", "reset", "settings"]),
    widget: z.string().trim().min(1).max(60).optional().describe("kind o id del widget (por ejemplo servers, tasks, cti.rules)."),
    title: z.string().trim().min(1).max(80).optional(),
    size: z.enum(["sm", "md", "lg"]).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    enabled: z.boolean().optional(),
    hoverPreview: z.boolean().optional()
  }).strict(),
  async handler(input, ctx) {
    await requireRoomAccess(ctx.db, ctx.actor, ctx.roomId, "write");
    switch (input.action) {
      case "list": {
        const panel = await getPanel(ctx.db, ctx.actor, ctx.roomId);
        return {
          data: {
            panel: panel.panel,
            widgets: panel.widgets.map((widget) => ({
              id: widget.id,
              kind: widget.kind,
              title: widget.title,
              size: widget.size,
              position: widget.position,
              config: widget.config
            })),
            catalog: panel.catalog
          },
          summary: panel.widgets.length
            ? `El panel de ${panel.room.name} tiene ${panel.widgets.length} widget(s): ${panel.widgets.map((widget) => `${widget.kind} («${widget.title}»)`).join(", ")}.`
            : `El panel de ${panel.room.name} está vacío. Podés agregar: ${panel.catalog.map((item) => item.kind).join(", ")}.`
        };
      }
      case "add": {
        if (!input.widget) throw badRequest("panel_widget_required", "Indicá el kind del widget que querés agregar (por ejemplo servers o tasks).");
        const widget = await addWidget(ctx.db, ctx.actor, ctx.roomId, {
          kind: input.widget,
          title: input.title,
          size: input.size,
          config: input.config
        });
        return {
          data: { widget },
          summary: `Dejé el widget «${widget.title}» (${widget.kind}) en el panel de la sala.`
        };
      }
      case "update": {
        if (!input.widget) throw badRequest("panel_widget_required", "Indicá el kind del widget que querés actualizar.");
        const widget = await updateWidget(ctx.db, ctx.actor, ctx.roomId, input.widget, {
          title: input.title,
          size: input.size,
          config: input.config
        });
        return {
          data: { widget },
          summary: `Actualicé el widget «${widget.title}» (${widget.kind}).`
        };
      }
      case "remove": {
        if (!input.widget) throw badRequest("panel_widget_required", "Indicá el kind del widget que querés quitar.");
        const removed = await removeWidget(ctx.db, ctx.actor, ctx.roomId, input.widget);
        const remaining = await listToolWidgets(ctx.db, ctx.actor, ctx.roomId);
        return {
          data: { removed, widgets: remaining },
          summary: `Quité el widget ${removed.kind} del panel. Quedan: ${remaining.length ? remaining.map((item) => item.kind).join(", ") : "ninguno"}.`
        };
      }
      case "reset": {
        await resetPanel(ctx.db, ctx.actor, ctx.roomId);
        const widgets = await listToolWidgets(ctx.db, ctx.actor, ctx.roomId);
        return {
          data: { widgets },
          summary: `Restablecí el panel a la plantilla de la sala: ${widgets.map((item) => item.kind).join(", ")}.`
        };
      }
      case "settings": {
        if (input.enabled === undefined && input.hoverPreview === undefined) {
          throw badRequest("panel_settings_required", "Indicá enabled o hoverPreview.");
        }
        const panel = await updatePanelSettings(ctx.db, ctx.actor, ctx.roomId, {
          enabled: input.enabled,
          hoverPreview: input.hoverPreview
        });
        return {
          data: { panel },
          summary: `Panel ${panel.enabled ? "activo" : "inactivo"}; vista previa al pasar el puntero ${panel.hoverPreview ? "activa" : "inactiva"}.`
        };
      }
    }
  }
});
