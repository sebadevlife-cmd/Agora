import { z } from "zod";
import { conflict } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { open, masterKey } from "../vault/crypto.ts";
import { ghlRequest } from "./client.ts";

async function query(ctx: ToolContext, path: (location: string) => string) {
  const [account] = await ctx.db.query<{ location_id: string; token_ciphertext: string }>(
    "SELECT location_id,token_ciphertext FROM ghl_connection WHERE org_id=$1", [ctx.actor.orgId]);
  if (!account) throw conflict("ghl_disconnected", "Conectá primero una subcuenta de GoHighLevel.");
  const { location_id: location, token_ciphertext: ciphertext } = account;
  const token = open(masterKey(ctx.env.vaultMasterKey, ctx.env.production), ctx.actor.orgId, "ghl." + location, ciphertext);
  return z.record(z.string(), z.unknown()).parse(await ghlRequest(token, path(encodeURIComponent(location))));
}

const row = z.object({ id: z.string().optional(), name: z.string().optional(), status: z.string().optional(),
  type: z.string().optional(), stages: z.array(z.object({ id: z.string(), name: z.string() })).optional() });

const resources = [
  ["workflows", "Workflows", "workflows", (id: string) => "/workflows/?locationId=" + id],
  ["forms", "Formularios", "forms", (id: string) => "/forms/?limit=50&locationId=" + id],
  ["funnels", "Embudos", "funnels", (id: string) => "/funnels/funnel/list?limit=50&locationId=" + id],
  ["calendars", "Calendarios", "calendars", (id: string) => "/calendars/?locationId=" + id],
  ["pipelines", "Pipelines y etapas", "pipelines", (id: string) => "/opportunities/pipelines?locationId=" + id],
  ["tags", "Etiquetas de contactos", "tags", (id: string) => "/locations/" + id + "/tags"],
  ["campaigns", "Campañas del CRM", "campaigns", (id: string) => "/campaigns/?locationId=" + id]
] as const;

for (const [key, name, field, path] of resources) {
  registerTool({
    id: "ghl.list_" + key, name: "GHL · " + name,
    description: "Consulta " + name.toLowerCase() + " de la subcuenta de GoHighLevel en vivo. Sólo lectura.",
    category: "ghl", risk: "read", defaultEnabled: false, input: z.object({}).strict(),
    async handler(_input, ctx) {
      const data = await query(ctx, path);
      const items = z.array(row).parse(data[field]).slice(0, 50);
      return { data: { items, source: "live" }, summary: `${name}: ${items.length} resultado(s) de GHL.` };
    }
  });
}

registerTool({
  id: "ghl.list_templates", name: "GHL · Plantillas", category: "ghl", risk: "read", defaultEnabled: false,
  description: "Lista los nombres y los IDs de las plantillas SMS, email o WhatsApp de la subcuenta. Sólo lectura.",
  input: z.object({ channel: z.enum(["sms", "email", "whatsapp"]) }).strict(),
  async handler({ channel }, ctx) {
    const data = await query(ctx, id => "/locations/" + id + "/templates?limit=25&type=" + channel);
    const items = z.array(row).parse(data.templates);
    return { data: { items, source: "live", channel }, summary: `GHL devolvió ${items.length} plantillas de ${channel}.` };
  }
});

export const MARKETING_GHL_ACCESS: Record<string, readonly string[]> = {
  ines: ["templates", "workflows", "forms"],
  nico: ["pipelines", "workflows", "funnels", "campaigns"],
  "mkt-media-buyer": ["forms", "funnels", "pipelines"],
  "mkt-creative-tech": ["templates", "forms", "funnels"],
  "mkt-content-architect": ["templates", "forms", "funnels"],
  "mkt-lifecycle": ["templates", "workflows", "tags", "campaigns", "calendars"],
  "mkt-automation": ["templates", "workflows", "forms", "tags", "calendars", "pipelines"],
  "mkt-revops": ["pipelines", "tags", "workflows", "forms", "calendars"],
  "mkt-brand-guardian": ["templates", "forms"],
  "mkt-copy": ["templates", "forms", "funnels"],
  "mkt-art-director": ["templates", "funnels"],
  "mkt-video": ["funnels"],
  "mkt-growth-paid": ["forms", "funnels", "pipelines", "campaigns"],
  "mkt-seo": ["funnels", "forms"],
  "mkt-social": ["templates", "forms", "funnels"],
  "mkt-mailing": ["templates", "workflows", "tags", "campaigns"],
  "mkt-webmaster": ["forms", "funnels", "calendars"]
};
