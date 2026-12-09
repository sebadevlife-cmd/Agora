import { defineModule } from "../../lib/module.ts";
import { driveRoutes } from "./routes.ts";
import { driveSnapshot } from "./service.ts";
import "./spreadsheet.ts";
import "./tools.ts";

export { getDrive } from "./routes.ts";

export default defineModule({
  name: "drive",
  order: 110,
  routes: driveRoutes,
  roomSnapshot: (q, { room }) => driveSnapshot(q, room.id)
});
