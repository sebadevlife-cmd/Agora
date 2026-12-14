import { registerContextProvider } from "../../modules/agents/context.ts";
import { formatCitations, searchIndex } from "./drive.ts";

/**
 * Conocimiento de Google Drive para los agentes: los fragmentos indexados de la sala más
 * afines al pedido, numerados para citarlos. Sólo ve vínculos de la sala del agente.
 */
registerContextProvider({
  name: "google_drive",
  order: 110,
  async provide({ db, room, instruction }) {
    const [any] = await db.query("SELECT 1 FROM google_chunk WHERE room_id = $1 LIMIT 1", [room.id]);
    if (!any || !instruction.trim()) return null;
    const citations = await searchIndex(db, room.id, instruction, 4);
    if (!citations.length) return null;
    return {
      key: "google_drive",
      title: "Google Drive vinculado (citá la fuente con [n] y su enlace)",
      content: formatCitations(citations),
      data: { source: "google_drive", citations }
    };
  }
});
