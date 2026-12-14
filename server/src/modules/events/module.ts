import { defineModule } from "../../lib/module.ts";
import { eventRoutes } from "./routes.ts";

export default defineModule({
  name: "events",
  order: 90,
  routes: eventRoutes
});
