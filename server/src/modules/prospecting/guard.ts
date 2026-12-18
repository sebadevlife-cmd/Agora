import { z } from "zod";
import type { Queryable } from "../../lib/db.ts";
import { conflict, forbidden } from "../../lib/errors.ts";
import { loadAgentConfig } from "../agents/config.ts";
import { registerToolPolicy } from "../tools/service.ts";
import type { ToolContext } from "../tools/registry.ts";
import { campaign, contact, checkVersion, lockOrg, type Campaign, type Contact } from "./service.ts";
import { skillIds } from "./skills.ts";

export const scope = z.object({ campaignId: z.string().uuid() });
export const target = scope.extend({ contactId: z.string().uuid() });
export const action = scope.extend({ campaignVersion: z.number().int().positive() });
export const change = action.extend({ contactId: z.string().uuid(), version: z.number().int().positive() });
export type Change = z.infer<typeof change>;
export const result = (data: unknown, summary: string) => ({ data, summary });

const deny = (code: string, message: string) => ({ deny: { code, message } });
const google = new Set(["gtm.sync_replies", "gtm.reply_draft", "gtm.slots", "gtm.book"]);
const metered = new Set(["gtm.discover", "gtm.verify"]);
registerToolPolicy(async ({ actor, db, roomId, role, tool, args }) => {
  if (!tool.id.startsWith("gtm.")) return null;
  const blocked = deny("gtm_scope", "Esta habilidad pertenece a otro especialista o sala.");
  if (actor.principal.type !== "agent" || role === "viewer") return blocked;
  const [room] = await db.query(
    "SELECT 1 FROM room WHERE id=$1 AND org_id=$2 AND kind='department' AND slug='marketing' AND archived_at IS NULL",
    [roomId, actor.orgId],
  );
  if (!room) return blocked;
  const agent = await loadAgentConfig(db, actor.orgId, roomId, actor.principal.id, "rules");
  if (!agent?.templateKey || !skillIds(agent.templateKey).includes(tool.id) || !agent.config.toolIds.includes(tool.id))
    return blocked;
  if (tool.risk === "read") return null;
  const input = action.safeParse(args);
  if (!input.success) return deny("invalid_args", "Indicá la campaña y su versión.");
  const [c] = await db.query<Campaign>(
    "SELECT * FROM gtm_campaign WHERE room_id=$1 AND org_id=$2 AND id=$3 AND NOT archived",
    [roomId, actor.orgId, input.data.campaignId],
  );
  if (!c) return blocked;
  if (c.version !== input.data.campaignVersion) return deny("gtm_changed", "Actualizá el estado de la campaña.");
  if (!c.autonomy) return deny("gtm_read_only", "El propietario dejó esta campaña en modo consulta.");
  if (google.has(tool.id) || c.autonomy === 1 || (metered.has(tool.id) && c.autonomy < 3))
    return { requireApproval: true };
  return null;
});

// Revalidate under lock immediately before each mutation and external reservation.
export async function active(q: Queryable, ctx: ToolContext, input: z.infer<typeof action>, lock = true) {
  if (lock) await lockOrg(q, ctx.actor.orgId);
  const c = await campaign(q, ctx.roomId, input.campaignId, lock);
  checkVersion(c, input.campaignVersion);
  if (!c.autonomy || c.archived || c.org_id !== ctx.actor.orgId) throw forbidden();
  const [owner] = await q.query(
    `SELECT 1 FROM room_membership m JOIN room r ON r.id=m.room_id
  WHERE m.room_id=$1 AND m.principal_id=$2 AND m.principal_type='human' AND m.role='owner' AND r.archived_at IS NULL`,
    [c.room_id, c.skill_owner],
  );
  if (!owner) throw forbidden("El propietario debe renovar la autorización de la campaña.");
  return c;
}
export async function current(q: Queryable, ctx: ToolContext, input: Change, allowed: string[], lock = true) {
  const c = await active(q, ctx, input, lock),
    p = await contact(q, c.id, input.contactId, lock);
  checkVersion(p, input.version);
  if (
    !allowed.includes(p.stage) ||
    (await q.query("SELECT 1 FROM gtm_suppression WHERE org_id=$1 AND email=$2", [c.org_id, p.email])).length
  )
    throw conflict("gtm_state", "La etapa o la baja del contacto impiden esta acción.");
  return { c, p };
}
export const editable = ["draft", "failed"];
export async function reserve(q: Queryable, c: Campaign, p: Contact | null, kind: string, key: string) {
  const rows = await q.query(
    `INSERT INTO gtm_action(campaign_id,contact_id,kind,action_key) VALUES($1,$2,$3,$4)
 ON CONFLICT DO NOTHING RETURNING action_key`,
    [c.id, p?.id ?? null, kind, key],
  );
  if (!rows.length) throw conflict("gtm_attempt", "Ya se intentó esta acción. Revisá su resultado antes de repetirla.");
}
export async function finish(q: Queryable, cid: string, key: string, data: object | null) {
  await q.query("UPDATE gtm_action SET state=$3,result=$4::jsonb WHERE campaign_id=$1 AND action_key=$2", [
    cid,
    key,
    data ? "done" : "uncertain",
    JSON.stringify(data),
  ]);
}
