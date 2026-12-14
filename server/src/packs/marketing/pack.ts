import { defineModule } from "../../lib/module.ts";
import "./artifacts.ts";
import "./pii.ts";
import "./connectors/odoo.ts";
import "./connectors/ads.ts";
import "./connectors/outreach.ts";
import "./connectors/automation.ts";
import "./brand-qa.ts";
import "./tools.ts";
import "./agents.ts";
import "./workflows.ts";
import "./seed.ts";
import { marketingWebhookRoutes } from "./webhooks.ts";

/**
 * Pack Marketing & Growth: Growth Squads (plantillas de agentes), piezas tipadas, conectores
 * (Odoo, Meta, Google Ads, WhatsApp, Retell, n8n, mailing, GA4) en modo simulado por defecto,
 * flujos con aprobaciones humanas y webhooks entrantes firmados.
 */
export default defineModule({
  name: "marketing",
  order: 1000,
  routes: (api, ctx) => marketingWebhookRoutes(api, ctx)
});
