import { defineModule } from "../../lib/module.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { registerMaintenance } from "../schedules/module.ts";
import { createMeetProvider, type MeetProvider } from "./providers.ts";
import { meetOf } from "./context.ts";
import "./finalize.ts";
import { meetRoutes } from "./routes.ts";
import { meetSnapshot } from "./service.ts";
import { InviteTrigger } from "./trigger.ts";
import "./worker.ts";

const triggers = new WeakMap<Runtime, InviteTrigger>();
export function inviteTriggerOf(runtime: Runtime): InviteTrigger {
  let trigger = triggers.get(runtime);
  if (!trigger) {
    trigger = new InviteTrigger(runtime);
    triggers.set(runtime, trigger);
  }
  return trigger;
}

/** Retención: borra segmentos de transcripción más viejos que lo que fija cada sala. */
registerMaintenance("meet.retention", async (runtime) => {
  await runtime.db.query(
    `DELETE FROM meet_transcript_segment s
      USING meet_session m
      LEFT JOIN meet_room_setting st ON st.room_id = m.room_id
      WHERE s.session_id = m.id AND m.status = 'finished'
        AND m.finished_at < now() - make_interval(days => coalesce(st.retention_days, 90))`
  );
  await runtime.db.query("DELETE FROM meet_webhook_event WHERE received_at < now() - interval '7 days'");
  await runtime.db.query("DELETE FROM service_token WHERE expires_at < now() - interval '1 day'");
  await runtime.db.query("DELETE FROM meet_guest_link WHERE expires_at < now() - interval '30 days'");
});

let snapshotProvider: MeetProvider | null = null;

export default defineModule({
  name: "meet",
  order: 120,
  async routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    snapshotProvider = meetOf(ctx).provider;
    runtime.onStart(async (rt) => {
      if (rt.env.autorun) await inviteTriggerOf(rt).start();
    });
    runtime.onStop((rt) => inviteTriggerOf(rt).stop());
    await meetRoutes(api, ctx);
  },
  roomSnapshot: (q, { actor, room }) => meetSnapshot(q, snapshotProvider ?? createMeetProvider(process.env), actor.orgId, room.id)
});
