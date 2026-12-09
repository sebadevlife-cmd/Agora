import { defineModule } from "../../lib/module.ts";
import { authRoutes } from "./routes.ts";

export default defineModule({
  name: "auth",
  order: 0,
  routes: authRoutes
});
