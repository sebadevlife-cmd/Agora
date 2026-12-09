import { defineModule } from "../../lib/module.ts";
import { roomRoutes } from "./routes.ts";
import { roomSnapshot } from "./service.ts";

export default defineModule({
  name: "rooms",
  order: 20,
  routes: roomRoutes,
  roomSnapshot: (q, { actor, room, role }) => roomSnapshot(q, actor, room, role)
});
