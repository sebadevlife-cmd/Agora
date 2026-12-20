import { defineModule } from "../../lib/module.ts";
import { roomSkillsSnapshot } from "./assignments.ts";
import "./context.ts";
import { skillRoutes } from "./routes.ts";

export default defineModule({
  name: "skills",
  order: 145,
  routes: skillRoutes,
  roomSnapshot: (q, { actor, room }) => roomSkillsSnapshot(q, actor.orgId, room.id)
});
