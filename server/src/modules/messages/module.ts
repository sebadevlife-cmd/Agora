import { defineModule } from "../../lib/module.ts";
import { messageRoutes } from "./routes.ts";
import { messagesSnapshot } from "./service.ts";

export default defineModule({
  name: "messages",
  order: 40,
  routes: messageRoutes,
  roomSnapshot: async (q, { room }) => {
    const page = await messagesSnapshot(q, room.id);
    return { messages: page.messages, messagesCursor: page.nextCursor };
  }
});
