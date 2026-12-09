import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "./runtime.ts";

export default defineModule({
  name: "jobs",
  order: 100,
  routes(api, ctx) {
    const runtime = runtimeOf(ctx);
    runtime.log = api.log;
    api.addHook("onReady", () => runtime.start());
    api.addHook("onClose", () => runtime.stop());
  }
});
