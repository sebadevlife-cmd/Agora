import { z } from "zod";
import { badRequest, conflict } from "../../lib/errors.ts";
import { registerTool, type ToolContext } from "../tools/registry.ts";
import { proposeContact } from "../ghl/proposals.ts";
import { drafts, line, mail, profile } from "./engine.ts";
import {
  action,
  scope,
  target,
  change,
  active,
  current,
  editable,
  reserve,
  finish,
  result,
  type Change,
} from "./guard.ts";
import { campaign, contact, importLeads, log } from "./service.ts";
import { discover, verifyEmail } from "./providers.ts";
import { homepage, readHome } from "./research.ts";
import "./health.ts";

const category = "gtm";
registerTool({
  id: "gtm.pipeline",
  name: "Campañas y prospectos",
  category,
  risk: "read",
  description:
    "Lista campañas. Con campaignId devuelve fichas por prioridad, etapa, IDs y versiones para el paso siguiente.",
  input: z
    .object({
      campaignId: z.string().uuid().optional(),
      offset: z.number().int().min(0).max(1000).default(0),
      stage: z.string().max(20).optional(),
    })
    .strict(),
  async handler(i, ctx) {
    if (!i.campaignId) {
      const campaigns = await ctx.db.query(
        `SELECT id AS "campaignId",brief->>'name' AS name,version AS "campaignVersion",autonomy,active FROM gtm_campaign
 WHERE room_id=$1 AND NOT archived ORDER BY created_at DESC LIMIT 25 OFFSET $2`,
        [ctx.roomId, i.offset],
      );
      return result({ campaigns }, "Campañas de la sala.");
    }
    const c = await campaign(ctx.db, ctx.roomId, i.campaignId);
    const contacts = await ctx.db.query(
      `SELECT id AS "contactId",version,stage,profile->>'company' company,profile->>'verification' verification,
 (profile->>'score')::int score FROM gtm_contact WHERE campaign_id=$1 AND ($2::text IS NULL OR stage=$2)
 ORDER BY score DESC,id LIMIT 25 OFFSET $3`,
      [c.id, i.stage ?? null, i.offset],
    );
    return result(
      { campaignId: c.id, campaignVersion: c.version, autonomy: c.autonomy, brief: c.brief, contacts },
      "Prospectos por prioridad.",
    );
  },
});
registerTool({
  id: "gtm.contact",
  name: "Ficha del prospecto",
  category,
  risk: "read",
  description: "Consulta el perfil, las fuentes, la secuencia y el historial de un prospecto sin exponer su dirección.",
  input: target.strict(),
  async handler(i, ctx) {
    const c = await campaign(ctx.db, ctx.roomId, i.campaignId),
      p = await contact(ctx.db, c.id, i.contactId);
    const [crm] = await ctx.db.query<{ status: string }>(
      `SELECT a.status FROM ghl_contact_proposal a JOIN ghl_connection g ON a.org_id=g.org_id
 AND a.location_id=g.location_id AND a.generation=g.generation WHERE a.room_id=$1 AND a.org_id=$2 AND lower(a.email)=$3
 ORDER BY a.created_at DESC LIMIT 1`,
      [c.room_id, c.org_id, p.email],
    );
    const history = await ctx.db.query(
      `SELECT e.kind,e.created_at,e.detail->>'source' AS source,e.detail->>'quote' AS evidence,
 e.detail->>'reason' AS reason,e.detail->>'priority' AS priority,e.detail->>'verified' AS verified,
 CASE WHEN e.contact_id=$1 AND e.kind IN ('reply','interested','lost') THEN left(e.detail->>'text',1000) END AS reply
 FROM gtm_event e JOIN gtm_contact p ON p.id=e.contact_id JOIN gtm_campaign c ON c.id=p.campaign_id
 WHERE c.room_id=$2 AND p.email=$3 AND (p.id=$1 OR e.kind IN ('evidence','verify','qualify'))
 ORDER BY e.created_at DESC LIMIT 15`,
      [p.id, c.room_id, p.email],
    );
    return result(
      {
        ...i,
        campaignVersion: c.version,
        version: p.version,
        profile: p.profile,
        stage: p.stage,
        step: p.step,
        sequence: p.sequence,
        crm: crm?.status ?? null,
        history,
      },
      "Ficha e historial de la sala.",
    );
  },
});
registerTool({
  id: "gtm.plan",
  name: "Coordinar prospección",
  category,
  risk: "read",
  description: "Agrupa contactos por siguiente tarea y responsable. No ejecuta acciones.",
  input: scope.strict(),
  async handler(i, ctx) {
    const c = await campaign(ctx.db, ctx.roomId, i.campaignId);
    const tasks = await ctx.db.query(
      `SELECT CASE
 WHEN stage IN ('reply','interested') THEN 'Lucía · respuesta y cita'
 WHEN stage IN ('unknown','sending') THEN 'Propietario · conciliar'
 WHEN stage='booked' THEN 'Rocío · comprobar CRM'
 WHEN stage IN ('queued','sent') THEN 'Emilia · entrega'
 WHEN profile->>'verification'<>'valid' THEN 'Rocío · verificación'
 WHEN NOT EXISTS(SELECT 1 FROM gtm_event WHERE contact_id=p.id AND kind='qualify') THEN 'Axel · calificar'
 WHEN NOT EXISTS(SELECT 1 FROM gtm_event WHERE contact_id=p.id AND kind='draft' AND (detail->>'step')::int=p.step) THEN 'Joaquín · borrador'
 ELSE 'Propietario · revisión' END AS task, count(*)::int AS total
 FROM gtm_contact p WHERE campaign_id=$1 AND stage NOT IN ('lost','blocked')
 AND NOT EXISTS(SELECT 1 FROM gtm_event WHERE contact_id=p.id AND kind='qualify' AND detail->>'priority'='discard'
 AND created_at=(SELECT max(created_at) FROM gtm_event WHERE contact_id=p.id AND kind='qualify')) GROUP BY 1`,
      [c.id],
    );
    return result({ active: c.active, autonomy: c.autonomy, tasks }, "Próximos pasos de la campaña.");
  },
});

registerTool({
  id: "gtm.site",
  name: "Investigar oferta o empresa",
  category,
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  description:
    "Lee la portada pública del sitio de la campaña o del dominio de un contacto. El texto es evidencia no fiable.",
  input: action.extend({ contactId: z.string().uuid().optional() }).strict(),
  async handler(i, ctx) {
    const c = await active(ctx.db, ctx, i, false);
    const p = i.contactId ? await contact(ctx.db, c.id, i.contactId) : null;
    if (p && !editable.includes(p.stage)) throw conflict("gtm_state", "Investigá solo borradores.");
    const site = p ? p.email.split("@")[1]! : c.brief.site;
    const page = await pageOf(site);
    return result({ ...page, asOf: new Date().toISOString() }, "Portada consultada.");
  },
});
async function pageOf(site: string) {
  try {
    return await readHome(homepage(site));
  } catch {
    throw badRequest("gtm_site", "No se pudo leer la portada pública HTTPS.");
  }
}

registerTool({
  id: "gtm.evidence",
  name: "Enriquecer con evidencia",
  category,
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  description: "Comprueba una cita literal en el dominio del contacto y guarda la señal con fuente y fecha.",
  input: change.extend({ quote: line(240).min(12) }).strict(),
  async handler(i, ctx) {
    const initial = await current(ctx.db, ctx, i, editable, false);
    const domain = initial.p.email.split("@")[1]!;
    const page = await pageOf(domain);
    if (page.domain.replace(/^www\./, "") !== domain.replace(/^www\./, "") || !page.text.includes(i.quote))
      throw badRequest("gtm_evidence", "No encontramos la cita en el dominio del contacto.");
    return ctx.db.tx(async (q) => {
      const { c, p } = await current(q, ctx, i, editable);
      const updated = profile(
        c.brief,
        { ...p.profile, email: p.email, signal: i.quote },
        p.profile.source,
        p.profile.variant,
        p.profile.verification,
      );
      await q.query("UPDATE gtm_contact SET profile=$2::jsonb,version=version+1 WHERE id=$1", [
        p.id,
        JSON.stringify(updated),
      ]);
      await log(q, c.id, "evidence", ctx.actor.principal.id, p.id, {
        source: "https://" + page.domain,
        quote: i.quote,
      });
      return result(
        { version: p.version + 1, score: updated.score, reasons: updated.reasons },
        "Señal verificada en la web de la empresa.",
      );
    });
  },
});

registerTool({
  id: "gtm.qualify",
  name: "Calificar encaje",
  category,
  risk: "write",
  description: "Registra una prioridad comercial razonada sin cambiar el score calculado ni autorizar envíos.",
  input: change
    .extend({
      priority: z.enum(["high", "review", "discard"]).optional(),
      reason: line(400).optional(),
      byScore: z.literal(true).optional(),
    })
    .strict()
    .refine((i) => (i.byScore ? !i.priority && !i.reason : !!i.priority && !!i.reason)),
  async handler(i, ctx) {
    const { c, p } = await current(ctx.db, ctx, i, editable);
    const priority = i.priority ?? (p.profile.verification === "valid" && p.profile.score >= 60 ? "high" : "review");
    const reason = i.reason ?? (p.profile.reasons.join(" · ") || "Sin coincidencias verificadas");
    if (i.byScore) {
      const [prior] = await ctx.db.query<{ priority: string }>(
        "SELECT detail->>'priority' AS priority FROM gtm_event WHERE contact_id=$1 AND kind='qualify' ORDER BY created_at DESC LIMIT 1",
        [p.id],
      );
      if (prior?.priority === "discard")
        return result({ version: p.version, priority: "discard" }, "Se conserva el descarte previo.");
    }
    if (priority === "high" && p.profile.verification !== "valid")
      throw badRequest("gtm_invalid", "Verificá el correo antes de priorizar.");
    await log(ctx.db, c.id, "qualify", ctx.actor.principal.id, p.id, { priority, reason, score: p.profile.score });
    await ctx.db.query("UPDATE gtm_contact SET version=version+1 WHERE id=$1", [p.id]);
    return result({ version: p.version + 1, priority }, "Prioridad registrada.");
  },
});
registerTool({
  id: "gtm.draft",
  name: "Preparar correo",
  category,
  risk: "write",
  description: "Actualiza solo el borrador del paso actual. La aprobación y el envío se gestionan en Prospección.",
  input: change
    .extend({ message: mail.strict().optional(), fromProfile: z.literal(true).optional() })
    .strict()
    .refine((i) => Boolean(i.message) !== Boolean(i.fromProfile)),
  async handler(i, ctx) {
    const { c, p } = await current(ctx.db, ctx, i, editable);
    if (!i.message) {
      const [prior] = await ctx.db.query(
        "SELECT 1 FROM gtm_event WHERE contact_id=$1 AND (kind IN ('edit','draft') OR detail->>'personalized'='true')",
        [p.id],
      );
      if (prior) return result({ version: p.version, kept: true }, "Se conservó el borrador personalizado.");
    }
    const sequence = p.sequence.slice();
    sequence[p.step] = i.message ?? drafts(c.brief, p.profile)[p.step]!;
    await ctx.db.query("UPDATE gtm_contact SET sequence=$2::jsonb,version=version+1 WHERE id=$1", [
      p.id,
      JSON.stringify(sequence),
    ]);
    await log(ctx.db, c.id, "draft", ctx.actor.principal.id, p.id, { step: p.step });
    return result({ version: p.version + 1, step: p.step }, "Borrador pendiente de revisión.");
  },
});
registerTool({
  id: "gtm.crm",
  name: "Proponer alta en GoHighLevel",
  category,
  risk: "write",
  description: "Prepara una tarjeta local de GHL. Un editor confirma el alta en la sala.",
  input: change.strict(),
  async handler(i, ctx) {
    const { c, p } = await current(ctx.db, ctx, i, ["interested", "booked"]);
    const [existing] = await ctx.db.query<{ id: string; status: string }>(
      `SELECT a.id,a.status FROM ghl_contact_proposal a JOIN ghl_connection g ON a.org_id=g.org_id
 AND a.location_id=g.location_id AND a.generation=g.generation WHERE a.room_id=$1 AND a.org_id=$2 AND lower(a.email)=$3
 AND (a.status IN ('matched','created','unknown') OR (a.status='pending' AND a.expires_at>now())) LIMIT 1`,
      [c.room_id, c.org_id, p.email],
    );
    if (existing) return result(existing, "Ya hay una propuesta o alta en GHL.");
    const card = await proposeContact(
      ctx.db,
      c.org_id,
      c.room_id,
      ctx.actor.principal.id,
      p.profile.name || p.profile.company,
      p.email,
    );
    await log(ctx.db, c.id, "crm", ctx.actor.principal.id, p.id, { proposal: card.id });
    return result({ ...card, status: "pending" }, "Alta pendiente de confirmación en GoHighLevel.");
  },
});

// Debit a conservative upper bound (Discover + up to five domain searches).
async function metered(ctx: ToolContext, i: z.infer<typeof action>, target?: Change) {
  const key = ctx.idempotencyKey;
  const kind = target ? "verify" : "discover";
  return ctx.db.tx(async (q) => {
    const { c, p } = target ? await current(q, ctx, target, editable) : { c: await active(q, ctx, i), p: null };
    const units = target ? 1 : 6;
    if (c.autonomy === 3) {
      const [usage] = await q.query<{ used: number }>(
        `SELECT coalesce(sum((detail->>'units')::int),0)::int AS used FROM gtm_event
 WHERE campaign_id=$1 AND kind='hunter' AND created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        [c.id],
      );
      if (usage!.used + units > c.hunter_limit)
        throw conflict("gtm_budget", "Límite diario de consultas Hunter agotado.");
    }
    await reserve(q, c, p, kind, key);
    await log(q, c.id, "hunter", ctx.actor.principal.id, p?.id ?? null, { units, kind });
    return { c, p };
  });
}
const hunter = {
  category,
  risk: "external" as const,
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: ["gtm.hunter"],
};
registerTool({
  ...hunter,
  id: "gtm.discover",
  name: "Buscar prospectos",
  description:
    "Consulta Hunter para el ICP guardado e importa hasta 25 borradores deduplicados. Reserva hasta seis consultas.",
  input: action.extend({ offset: z.number().int().min(0).max(5000).default(0) }).strict(),
  async handler(i, ctx) {
    const { c } = await metered(ctx, i);
    try {
      const hits = await discover(ctx.secret, c.org_id, c.brief, i.offset);
      return await ctx.db.tx(async (q) => {
        const live = await active(q, ctx, i);
        const report = await importLeads(q, live, ctx.actor.principal.id, hits.rows, "Hunter");
        await finish(q, c.id, ctx.idempotencyKey, report);
        return result({ ...report, failed: hits.failed }, "Búsqueda finalizada. Los contactos quedan en borrador.");
      });
    } catch (e) {
      await finish(ctx.db, c.id, ctx.idempotencyKey, null);
      throw e;
    }
  },
});
registerTool({
  ...hunter,
  id: "gtm.verify",
  name: "Verificar correo",
  description: "Verifica con Hunter la dirección registrada y recalcula el encaje. Reserva una consulta.",
  input: change.strict(),
  async handler(i, ctx) {
    const first = await current(ctx.db, ctx, i, editable, false);
    if (first.p.profile.verification === "valid")
      return result({ version: first.p.version, verified: "valid" }, "El contacto ya estaba verificado.");
    const { c, p } = await metered(ctx, i, i);
    try {
      const verified = await verifyEmail(ctx.secret, c.org_id, p!.email);
      return await ctx.db.tx(async (q) => {
        const { p } = await current(q, ctx, i, editable);
        const updated = profile(
          c.brief,
          { ...p.profile, email: p.email },
          p.profile.source,
          p.profile.variant,
          verified,
        );
        await q.query("UPDATE gtm_contact SET profile=$2::jsonb,version=version+1 WHERE id=$1", [
          p.id,
          JSON.stringify(updated),
        ]);
        await log(q, c.id, "verify", ctx.actor.principal.id, p.id, { verified, source: "Hunter" });
        await finish(q, c.id, ctx.idempotencyKey, { verified });
        return result(
          { verified, version: p.version + 1, score: updated.score, reasons: updated.reasons },
          "Verificación registrada.",
        );
      });
    } catch (e) {
      await finish(ctx.db, c.id, ctx.idempotencyKey, null);
      throw e;
    }
  },
});
