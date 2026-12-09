import { defineModule } from "../../lib/module.ts";
import { spaceRoutes } from "./routes.ts";

export default defineModule({
  name: "spaces",
  order: 10,
  routes: spaceRoutes
});
