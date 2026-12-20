import type { Queryable } from "../../lib/db.ts";
import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import {
  arm,
  preferred,
  type Arm,
  classify,
  drafts,
  leadSchema,
  profile,
  type Brief,
  type Mail,
  type Profile,
} from "./engine.ts";

export type Campaign = {
  id: string;
  org_id: string;
  room_id: string;
  brief: Brief;
  autonomy: number;
  hunter_limit: number;
  skill_owner: string | null;
  ramp_at: Date | null;
  research_offset: number;
  research_ai: boolean;
  version: number;
  active: boolean;
  archived: boolean;
};
export type Contact = {
  id: string;
  campaign_id: string;
  email: string;
  profile: Profile;
  sequence: Mail[];
  step: number;
  stage: string;
  due_at: Date | null;
  approved_by: string | null;
  version: number;
};
export async function log(
  q: Queryable,
  campaign: string,
  kind: string,
  actor: string | null,
  contact: string | null = null,
  detail: object = {},
) {
  await q.query(
    "INSERT INTO gtm_event(id,campaign_id,contact_id,actor_id,kind,detail) VALUES($1,$2,$3,$4,$5,$6::jsonb)",
    [newId(), campaign, contact, actor, kind, JSON.stringify(detail)],
  );
}
export function checkVersion(row: { version: number }, version: number) {
  if (row.version !== version) throw conflict("gtm_changed", "Los datos cambiaron. Actualizá antes de continuar.");
}
export async function campaign(q: Queryable, room: string, id: string, lock = false) {
  const [c] = await q.query<Campaign>(
    "SELECT * FROM gtm_campaign WHERE room_id=$1 AND id=$2" + (lock ? " FOR UPDATE" : ""),
    [room, id],
  );
  if (!c) throw notFound();
  return c;
}
export async function contact(q: Queryable, campaignId: string, id: string, lock = false) {
  const [p] = await q.query<Contact>(
    "SELECT * FROM gtm_contact WHERE campaign_id=$1 AND id=$2" + (lock ? " FOR UPDATE" : ""),
    [campaignId, id],
  );
  if (!p) throw notFound();
  return p;
}
export async function lockOrg(q: Queryable, org: string) {
  await q.query("SELECT id FROM organization WHERE id=$1 FOR UPDATE", [org]);
}
export async function getAllocation(q: Queryable, campaignId: string) {
  const rows = await q.query<Arm>(
    `SELECT profile->>'variant' AS variant,count(*)::int AS reached,
      count(*) FILTER(WHERE stage IN ('interested','booked'))::int AS positive
      FROM gtm_contact p WHERE campaign_id=$1 AND EXISTS(
        SELECT 1 FROM gtm_event e WHERE e.contact_id=p.id AND e.kind='sent' AND e.detail->>'step'='0')
      GROUP BY 1`,
    [campaignId],
  );
  return preferred(rows);
}
export async function importLeads(q: Queryable, c: Campaign, actor: string | null, rows: unknown[], source: string) {
  if (c.archived) throw badRequest("gtm_archive", "Restaurá la campaña para importar.");
  const report = { added: 0, invalid: 0, duplicates: 0, blocked: 0 };
  const created: string[] = [];
  const items = new Map<string, ReturnType<typeof leadSchema.parse>>();
  for (const row of rows) {
    const value = leadSchema.safeParse(row);
    if (!value.success) report.invalid++;
    else if (items.has(value.data.email)) report.duplicates++;
    else items.set(value.data.email, value.data);
  }
  const list = [...items.keys()];
  const exclusions = await q.query<{ email: string; blocked: boolean }>(
    `SELECT email,true AS blocked FROM gtm_suppression WHERE org_id=$1 AND email=ANY($2::text[])
    UNION ALL SELECT p.email,false FROM gtm_contact p JOIN gtm_campaign c ON c.id=p.campaign_id WHERE c.org_id=$1 AND p.email=ANY($2::text[])
    AND (c.id=$3 OR p.stage IN ('queued','sending','sent','unknown','interested','reply','booked','lost')
      OR EXISTS(SELECT 1 FROM gtm_event e WHERE e.contact_id=p.id AND e.kind='sent'))`,
    [c.org_id, list, c.id],
  );
  const [total] = await q.query<{ n: number }>("SELECT count(*)::int n FROM gtm_contact WHERE campaign_id=$1", [c.id]);
  const count = total!.n;
  const winner = await getAllocation(q, c.id);
  for (const item of items.values()) {
    const existing = exclusions.filter((e) => e.email === item.email);
    if (existing.length) {
      if (existing.some((e) => e.blocked)) report.blocked++;
      else report.duplicates++;
      continue;
    }
    if (count + report.added >= 1000) throw badRequest("gtm_limit", "Esta campaña admite hasta 1.000 contactos.");
    const p = profile(c.brief, item, source, arm(count + report.added, winner));
    const id = newId();
    created.push(id);
    await q.query(
      `INSERT INTO gtm_contact(id,campaign_id,email,profile,sequence) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)`,
      [id, c.id, item.email, JSON.stringify(p), JSON.stringify(drafts(c.brief, p))],
    );
    report.added++;
  }
  await log(q, c.id, "import", actor, null, { source, winner, ...report });
  return { ...report, created };
}
export async function outcome(
  q: Queryable,
  c: Campaign,
  p: Contact,
  actor: string | null,
  kind: string,
  text = "",
  receipt?: string,
) {
  const stage = kind === "message" ? classify(text) : kind;
  if (stage === "blocked") {
    await q.query("INSERT INTO gtm_suppression(org_id,email) VALUES($1,$2) ON CONFLICT DO NOTHING", [
      c.org_id,
      p.email,
    ]);
    // Cancel only pending cards generated by Prospección. Already submitted actions require reconciliation.
    await q.query(
      `UPDATE ghl_contact_proposal a SET status='cancelled',decided_at=now(),issue='Baja en Prospección'
       WHERE a.org_id=$1 AND lower(a.email)=$2 AND a.status='pending'
       AND EXISTS (SELECT 1 FROM gtm_event e WHERE e.kind='crm' AND e.detail->>'proposal'=a.id::text)`,
      [c.org_id, p.email],
    );
    await q.query(
      `UPDATE gtm_contact SET stage='blocked', due_at=NULL,approved_by=NULL,version=version+1
      WHERE email=$1 AND campaign_id IN (SELECT id FROM gtm_campaign WHERE org_id=$2)`,
      [p.email, c.org_id],
    );
  } else {
    if (p.stage === "blocked") throw conflict("gtm_blocked", "El correo está en la lista de bajas.");
    await q.query("UPDATE gtm_contact SET stage=$2,due_at=NULL,approved_by=NULL,version=version+1 WHERE id=$1", [
      p.id,
      p.stage === "booked" && kind === "message" ? "booked" : stage,
    ]);
  }
  await log(q, c.id, stage, actor, p.id, { text, receipt });
  return stage;
}
export async function approve(
  q: Queryable,
  c: Campaign,
  p: Contact,
  actor: string,
  due: string,
  sender: string,
  auto: boolean,
) {
  if (!["draft", "failed"].includes(p.stage) || c.archived)
    throw conflict("gtm_draft", "Revisá el estado del borrador.");
  if (p.profile.verification !== "valid") throw badRequest("gtm_invalid", "Verificá el correo antes de aprobar.");
  const duplicate = await q.query(
    `SELECT 1 FROM gtm_contact t JOIN gtm_campaign g ON t.campaign_id=g.id
    WHERE g.org_id=$1 AND t.email=$2 AND t.id<>$3 AND (t.stage NOT IN ('draft','failed') OR
    EXISTS(SELECT 1 FROM gtm_event WHERE contact_id=t.id AND kind='sent'))
    UNION ALL SELECT 1 FROM gtm_suppression WHERE org_id=$1 AND email=$2`,
    [c.org_id, p.email, p.id],
  );
  if (duplicate.length) throw conflict("gtm_duplicate", "Ese correo está en otra secuencia o en la lista de bajas.");
  await q.query("UPDATE gtm_contact SET stage='queued',approved_by=$2,due_at=$3,version=version+1 WHERE id=$1", [
    p.id,
    actor,
    due,
  ]);
  await log(q, c.id, "approved", actor, p.id, {
    step: p.step,
    due,
    sender,
    auto,
    sequence: auto ? p.sequence.slice(p.step) : [p.sequence[p.step]],
  });
}
