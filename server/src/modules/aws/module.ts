import { defineModule } from "../../lib/module.ts";
import { awsRoutes } from "./routes.ts";
import "./tools.ts";
import "./flow.ts";

export default defineModule({ name: "aws", order: 124, routes: awsRoutes });
