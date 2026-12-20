import { researchBatch } from "./autopilot.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { campaign, contact, lockOrg, log } from "./service.ts";
import { sender, deliver } from "./providers.ts";

export function dailyCap(c: { brief: { daily: number }; ramp_at: Date | null }, now: Date) {
  const days = c.ramp_at ? Math.max(0, Math.floor((now.getTime() - new Date(c.ramp_at).getTime()) / 86400000)) : 20;
  return Math.min(c.brief.daily, 5 * (days + 1));
}
// Claim one due step under an org lock. Never keep a DB transaction open during delivery.
export async function dispatch(rt: Runtime, now = new Date()) {
  const hour = now.getUTCHours();
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  const candidates = await rt.db.query<{ id: string; campaign_id: string; room_id: string; org_id: string }>(
    `
    SELECT p.id,p.campaign_id,c.room_id,c.org_id FROM gtm_contact p
    JOIN gtm_campaign c ON c.id=p.campaign_id JOIN room r ON r.id=c.room_id
    WHERE p.stage='queued' AND c.active AND NOT c.archived AND p.due_at<=$1 AND r.archived_at IS NULL
      AND (c.brief->>'start')::int<=$2 AND (c.brief->>'end')::int>$2
      AND (SELECT count(*) FROM gtm_event e WHERE e.campaign_id=c.id AND e.kind='attempt' AND e.created_at>=$3)<LEAST((c.brief->>'daily')::int,
        CASE WHEN c.ramp_at IS NULL THEN 100 ELSE 5*(1+GREATEST(0,floor(extract(epoch from ($1::timestamptz-c.ramp_at))/86400))) END)
    ORDER BY p.due_at,p.id LIMIT 1`,
    [now, hour, day],
  );
  const pick = candidates[0];
  if (!pick) return false;
  const claim = await rt.db.tx(async (q) => {
    await lockOrg(q, pick.org_id);
    const c = await campaign(q, pick.room_id, pick.campaign_id, true);
    const p = await contact(q, c.id, pick.id, true);
    if (
      !c.active ||
      c.archived ||
      p.stage !== "queued" ||
      !p.due_at ||
      new Date(p.due_at) > now ||
      hour < c.brief.start ||
      hour >= c.brief.end
    )
      return;
    const [count] = await q.query<{ n: number }>(
      "SELECT count(*)::int n FROM gtm_event WHERE campaign_id=$1 AND kind='attempt' AND created_at>=$2",
      [c.id, day],
    );
    if (count!.n >= dailyCap(c, now)) return;
    const [permission] = await q.query(
      `SELECT 1 FROM room_membership m JOIN room r ON m.room_id=r.id
      WHERE m.room_id=$1 AND m.principal_id=$2 AND m.principal_type='human' AND m.role='owner'
      AND r.archived_at IS NULL AND r.org_id=$3 AND NOT EXISTS
      (SELECT 1 FROM gtm_suppression WHERE org_id=$3 AND email=$4)`,
      [c.room_id, p.approved_by, c.org_id, p.email],
    );
    const [approval] = await q.query<{ detail: { sender: string; auto: boolean } }>(
      "SELECT detail FROM gtm_event WHERE contact_id=$1 AND kind='approved' ORDER BY created_at DESC LIMIT 1",
      [p.id],
    );
    // Fail closed on revocation, missing permission or missing inbound integration.
    const [keys] = await q.query<{ email: boolean; inbound: boolean }>(
      `SELECT
      bool_or(name='gtm.brevo') email,bool_or(name='gtm.inbound') inbound FROM vault_secret WHERE org_id=$1`,
      [c.org_id],
    );
    if (
      !permission ||
      p.profile.verification !== "valid" ||
      !approval ||
      !keys?.email ||
      (approval.detail.auto && !keys.inbound)
    ) {
      await q.query("UPDATE gtm_contact SET stage='draft',approved_by=NULL,due_at=NULL,version=version+1 WHERE id=$1", [
        p.id,
      ]);
      await log(q, c.id, "revoked", null, p.id);
      return;
    }
    await q.query("UPDATE gtm_contact SET stage='sending',due_at=now(),version=version+1 WHERE id=$1", [p.id]);
    await log(q, c.id, "attempt", null, p.id, { step: p.step });
    return { p, c, approval: approval.detail };
  });
  if (!claim) return false;
  const { p, c, approval } = claim;
  const config = await sender(rt, c.org_id).catch(() => null);
  const result =
    config && config.senderEmail === approval.sender
      ? await deliver(config, p.email, p.sequence[p.step]!)
      : { kind: "failed" as const };
  await rt.db.tx(async (q) => {
    await lockOrg(q, c.org_id);
    const live = await campaign(q, c.room_id, c.id, true);
    const current = await contact(q, c.id, p.id, true);
    await log(q, c.id, result.kind, null, p.id, { ...result, step: p.step, unitCost: c.brief.price });
    if (current.stage !== "sending") return; // A reply or opt-out took precedence.
    const more = result.kind === "sent" && p.step + 1 < p.sequence.length;
    const schedule = more && approval.auto && !live.archived && live.active && live.version === c.version;
    const next = schedule ? new Date(now.getTime() + (p.step === 0 ? 3 : 5) * 86400000) : null;
    await q.query(`UPDATE gtm_contact SET stage=$2,step=$3,due_at=$4,version=version+1 WHERE id=$1`, [
      p.id,
      more ? (schedule ? "queued" : "draft") : result.kind,
      more ? p.step + 1 : p.step,
      next,
    ]);
  });
  return true;
}

export function startQueue(rt: Runtime) {
  if (!rt.env.autorun) return;
  let running: Promise<void> | undefined;
  const tick = async () => {
    // An interrupted process might have reached the provider. Require reconciliation.
    await rt.db.query(`WITH stale AS (
        UPDATE gtm_contact SET stage='unknown',version=version+1
        WHERE stage='sending' AND due_at < now()-interval '10 minutes' RETURNING id,campaign_id
      ) INSERT INTO gtm_event(id,campaign_id,contact_id,kind) SELECT gen_random_uuid(),campaign_id,id,'unknown' FROM stale`);
    await Promise.all([dispatch(rt), researchBatch(rt)]);
  };
  const timer = setInterval(() => {
    if (!running)
      running = tick()
        .catch(() => {
          rt.log.error({}, "Falló la cola de prospección.");
        })
        .finally(() => {
          running = undefined;
        });
  }, 15000);
  timer.unref();
  rt.onStop(async () => {
    clearInterval(timer);
    await running;
  });
}
