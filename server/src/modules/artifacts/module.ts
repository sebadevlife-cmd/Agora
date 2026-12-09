import { defineModule } from "../../lib/module.ts";
import { artifactRoutes } from "./routes.ts";
import { artifactsSnapshot } from "./service.ts";

export default defineModule({
  name: "artifacts",
  order: 30,
  routes: artifactRoutes,
  roomSnapshot: (q, { room }) => artifactsSnapshot(q, room.id)
});
