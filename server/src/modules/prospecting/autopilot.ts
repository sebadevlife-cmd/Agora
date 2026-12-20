import type { Runtime } from "../jobs/runtime.ts";
import { campaign, importLeads, lockOrg, log, type Campaign } from "./service.ts";
import { discover, verifyEmail } from "./providers.ts";
import { writeMail } from "./research.ts";
import { profile, type Profile } from "./engine.ts";

// Reserve a paid discovery before leaving the transaction. An interruption costs one
// batch, never an unbounded retry. Discovery can create drafts only.
export async function researchBatch(rt: Runtime, now = new Date()) {
  const batch = await rt.db.tx(async (q) => {
    const [c] = await q.query<Campaign>(
      `SELECT c.* FROM gtm_campaign c JOIN room r ON c.room_id=r.id
      JOIN room_membership m ON m.room_id=r.id AND m.principal_id=c.research_owner
      WHERE r.archived_at IS NULL AND c.active AND NOT c.archived AND c.runs_left>0
      AND c.research_at<=$1 AND m.principal_type='human' AND m.role='owner'
      AND (SELECT count(*) FROM gtm_contact p WHERE p.campaign_id=c.id)<=975
      ORDER BY c.research_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
      [now],
    );
    if (!c) return;
    await q.query(
      `UPDATE gtm_campaign SET runs_left=runs_left-1, research_offset=research_offset+5,
      research_at=$2,version=version+1 WHERE id=$1`,
      [c.id, new Date(now.getTime() + 86400000)],
    );
    await log(q, c.id, "research", null, null, { offset: c.research_offset });
    return c;
  });
  if (!batch) return false;
  const c = batch;
  try {
    const { rows, domains, failed } = await discover(rt, c.org_id, c.brief, c.research_offset);
    const added = await rt.db.tx(async (q) => {
      await lockOrg(q, c.org_id);
      const current = await campaign(q, c.room_id, c.id, true);
      if (!current.active || current.archived || current.version !== c.version + 1) return [];
      const report = await importLeads(q, current, null, rows, "Hunter");
      await log(q, c.id, "discovered", null, null, { domains, failed, added: report.added });
      return report.created;
    });
    if (!added.length) return true;
    const [best] = await rt.db.query<{ id: string; email: string; profile: Profile }>(
      `SELECT id,email,profile FROM gtm_contact
      WHERE id=ANY($1::uuid[]) AND stage='draft' ORDER BY (profile->>'score')::int DESC,id LIMIT 1`,
      [added],
    );
    if (!best) return true;
    const verification = await verifyEmail(rt, c.org_id, best.email);
    const updated = profile(
      c.brief,
      { ...best.profile, email: best.email },
      "Hunter",
      best.profile.variant,
      verification,
    );
    const mail =
      verification === "valid" && c.research_ai
        ? await writeMail(rt, c.org_id, c.room_id, c.brief, updated, 0).catch(() => null)
        : null;
    await rt.db.tx(async (q) => {
      const current = await campaign(q, c.room_id, c.id, true);
      if (!current.active || current.version !== c.version + 1) return;
      const changed = await q.query(
        `UPDATE gtm_contact SET profile=$2::jsonb,
        sequence=CASE WHEN $3::jsonb IS NULL THEN sequence ELSE jsonb_set(sequence,'{0}',$3::jsonb) END,version=version+1
        WHERE id=$1 AND stage='draft' AND version=1 RETURNING id`,
        [best.id, JSON.stringify(updated), mail ? JSON.stringify(mail) : null],
      );
      if (changed.length) await log(q, c.id, "verify", null, best.id, { verification, personalized: !!mail });
    });
  } catch {
    await rt.db.tx(async (q) => {
      await q.query("UPDATE gtm_campaign SET runs_left=0,version=version+1 WHERE id=$1 AND version=$2", [
        c.id,
        c.version + 1,
      ]);
      await log(q, c.id, "research_failed", null);
    });
  }
  return true;
}
