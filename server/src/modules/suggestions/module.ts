import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { roomSuggestions } from "./service.ts";

const params = z.object({ roomId: z.string() });

export default defineModule({
  name: "suggestions",
  order: 135,
  routes(api, { db }) {
    api.get("/rooms/:roomId/suggestions", async (request) => {
      const { roomId } = params.parse(request.params);
      return roomSuggestions(db, actorOf(request), roomId);
    });
  }
});
