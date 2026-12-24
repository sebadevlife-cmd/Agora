import { defineModule } from "../../lib/module.ts";
import { panelRoutes } from "./routes.ts";
import "./tools.ts";

export default defineModule({ name: "panels", order: 150, routes: panelRoutes });
