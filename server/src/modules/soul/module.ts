import { defineModule } from "../../lib/module.ts";
import { registerContextProvider } from "../agents/context.ts";
import { soulRoutes } from "./routes.ts";
import { getSoulContext, soulSnapshot } from "./service.ts";

export { getSoulContext } from "./service.ts";

registerContextProvider({
  name: "soul",
  order: 100,
  async provide({ db, actor, room, agent }) {
    const content = await getSoulContext(db, { orgId: actor.orgId, roomId: room.id });
    if (!content) return null;
    const voice = `Cuando el Soul nombra a ${agent.name}, habla de vos. Respondé en primera persona.`;
    return { key: "soul", title: "Soul de la sala", content: `${voice}\n\n${content}` };
  }
});

export default defineModule({
  name: "soul",
  order: 100,
  routes: soulRoutes,
  roomSnapshot: (q, { actor, room }) => soulSnapshot(q, actor.orgId, room.id)
});
