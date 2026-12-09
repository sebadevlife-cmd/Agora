import { defineModule } from "../../lib/module.ts";
import "../../integrations/google/context.ts";
import { initGoogle } from "../../integrations/google/integration.ts";
import { resumeChangePolling } from "../../integrations/google/jobs.ts";
import { googleRoutes, googleSnapshot } from "../../integrations/google/routes.ts";
import "../../integrations/google/tools.ts";
import { runtimeOf } from "../jobs/runtime.ts";

export { googleFor } from "../../integrations/google/integration.ts";

/** Conector de Google Workspace. El código vive en src/integrations/google/. */
export default defineModule({
  name: "google",
  order: 130,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    const google = initGoogle(runtime);
    runtime.onStart((rt) => resumeChangePolling(rt).catch((error) => rt.log.warn({ err: error }, "No pudimos retomar el sondeo de Google Drive")));
    googleRoutes(api, ctx, google);
  },
  roomSnapshot: (q, { room }) => googleSnapshot(q, room.id)
});
