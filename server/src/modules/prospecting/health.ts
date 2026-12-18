import { Resolver } from "node:dns/promises";
import { z } from "zod";
import { registerTool } from "../tools/registry.ts";
import { scope, result } from "./guard.ts";
import { campaign } from "./service.ts";
import { sender } from "./providers.ts";
import { dailyCap } from "./queue.ts";

const resolver = new Resolver({ timeout: 2200, tries: 2 });
export async function inspectDns(
  domain: string,
  selector: string | undefined,
  resolve = (name: string) => resolver.resolveTxt(name),
) {
  async function check(host: string, pattern: RegExp) {
    try {
      const records = (await resolve(host)).map((parts) => parts.join("")).filter((record) => pattern.test(record));
      return records.length === 1 ? "present" : records.length ? "multiple" : "missing";
    } catch (e) {
      return ["ENOTFOUND", "ENODATA"].includes((e as NodeJS.ErrnoException).code ?? "") ? "missing" : "unknown";
    }
  }
  const [spf, dmarc, dkim] = await Promise.all([
    check(domain, /^v=spf1(?:\s|$)/i),
    check("_dmarc." + domain, /^v=DMARC1\s*;/i),
    selector ? check(selector + "._domainkey." + domain, /(?:^|;)\s*p=\s*[A-Za-z0-9+/]+/i) : "selector_required",
  ]);
  return { domain, spf, dmarc, dkim };
}
registerTool({
  id: "gtm.health",
  name: "Revisar entregabilidad",
  category: "gtm",
  risk: "read",
  secrets: ["gtm.brevo"],
  description:
    "Consulta señales DNS del remitente y recuentos de 24 horas. DKIM requiere selector. No certifica entrega.",
  input: scope
    .extend({
      selector: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,63}$/)
        .optional(),
    })
    .strict(),
  async handler(i, ctx) {
    const c = await campaign(ctx.db, ctx.roomId, i.campaignId);
    const counts = await ctx.db.query(
      `SELECT kind,count(*)::int n FROM gtm_event WHERE campaign_id=$1
 AND kind IN ('attempt','sent','failed','unknown','hard_bounce','complaint','blocked','auto_pause')
 AND created_at>=now()-interval '24 hours' GROUP BY kind`,
      [c.id],
    );
    const account = await sender(ctx.secret, c.org_id).catch(() => null);
    const dns = account ? await inspectDns(account.senderEmail.split("@")[1]!, i.selector) : null;
    return result(
      { counts, dailyCap: dailyCap(c, new Date()), active: c.active, dns },
      "Señales de las últimas 24 horas. DNS comprueba solo la presencia de registros.",
    );
  },
});
