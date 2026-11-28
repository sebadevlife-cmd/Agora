import type { RoomRole, RoomRow } from "../../lib/access.ts";
import type { Db } from "../../lib/db.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import type { Actor } from "../../lib/principal.ts";
import * as artifacts from "../artifacts/service.ts";
import type { MessageDto } from "../messages/service.ts";
import type { AgentConfig, KnowledgeItem } from "./config.ts";

export interface ContextInput {
  db: Db;
  actor: Actor;
  room: RoomRow;
  role: RoomRole;
  agent: { id: string; name: string; role: string; slug: string };
  config: AgentConfig;
  instruction: string;
  sourceMessage: MessageDto | null;
}

export interface ContextSection {
  key: string;
  title: string;
  content: string;
  /** Datos estructurados (el proveedor local los usa; no se envían como tales a modelos externos). */
  data?: unknown;
  /** Nombres que deben seudonimizarse antes de un proveedor externo (p. ej. contactos de un CRM). */
  sensitiveNames?: string[];
  /** Fuerza la seudonimización ante un proveedor externo aunque PII_PSEUDONYMIZE esté apagado. */
  requirePseudonymization?: boolean;
}

export interface ContextProvider {
  name: string;
  /** Menor primero. Núcleo: 0–90; módulos (Soul, Drive, CRM...): 100+. */
  order?: number;
  provide(input: ContextInput): Promise<ContextSection | ContextSection[] | null>;
}

const providers = new Map<string, ContextProvider>();

/**
 * Los módulos aportan contexto a los agentes sin que el runtime los conozca: el Soul
 * de la sala, archivos de Drive, fichas de un CRM... Reemplaza si el nombre ya existe.
 */
export function registerContextProvider(provider: ContextProvider): void {
  providers.set(provider.name, provider);
}

export async function buildContext(input: ContextInput): Promise<ContextSection[]> {
  const sections: ContextSection[] = [];
  const ordered = [...providers.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.name.localeCompare(b.name));
  for (const provider of ordered) {
    const result = await provider.provide(input);
    if (!result) continue;
    sections.push(...(Array.isArray(result) ? result : [result]));
  }
  return sections;
}

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const words = (text: string) => new Set(fold(text).split(/[^a-z0-9ñ]+/).filter((word) => word.length > 2));

/** Búsqueda simple por palabras clave sobre el conocimiento del agente. */
export function searchKnowledge(items: readonly KnowledgeItem[], query: string, limit = 5) {
  const terms = words(query);
  return items
    .map((item) => {
      const haystack = words(`${item.title} ${item.content ?? ""} ${item.url ?? ""}`);
      let score = 0;
      for (const term of terms) if (haystack.has(term)) score += 1;
      if (terms.size && fold(item.title).includes(fold(query).trim())) score += 2;
      return { item, score };
    })
    .filter(({ score }) => score > 0 || !terms.size)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ item, score }) => ({
      id: item.id, title: item.title, kind: item.kind, score,
      snippet: (item.content ?? item.url ?? "").slice(0, 1200)
    }));
}

// --- Proveedores del núcleo -------------------------------------------------

registerContextProvider({
  name: "room",
  order: 10,
  async provide({ room }) {
    return {
      key: "room",
      title: "Sala",
      content: `${room.kind === "department" ? "Departamento" : "Proyecto"} «${room.name}». ${room.description}`.trim(),
      data: { id: room.id, name: room.name, kind: room.kind }
    };
  }
});

registerContextProvider({
  name: "artifact",
  order: 20,
  async provide({ db, actor, room }) {
    const [artifact] = await artifacts.listArtifacts(db, actor, room.id);
    if (!artifact) return { key: "artifact", title: "Mesa de trabajo", content: "La sala todavía no tiene una pieza.", data: null };
    const revision = artifact.currentRevision;
    return {
      key: "artifact",
      title: "Pieza en la mesa de trabajo",
      content: `«${artifact.title}» (${artifact.type}), versión vigente ${revision?.label ?? "—"} (id ${revision?.id ?? "—"}).\n` +
        `Contenido: ${JSON.stringify(revision?.content ?? {})}`,
      data: {
        id: artifact.id,
        type: artifact.type,
        title: artifact.title,
        content: revision?.content ?? {},
        revisionId: revision?.id ?? null,
        label: revision?.label ?? null
      }
    };
  }
});

registerContextProvider({
  name: "messages",
  order: 30,
  async provide({ db, room, actor }) {
    const rows = await db.query<{ author_type: "human" | "agent"; author_id: string; text: string }>(
      "SELECT author_type, author_id, text FROM message WHERE room_id = $1 ORDER BY seq DESC LIMIT 20",
      [room.id]
    );
    rows.reverse();
    const people = await findPeople(db, actor.orgId, rows.map((row) => ({ type: row.author_type, id: row.author_id })));
    const lines = rows.map((row) => `${people.get(personKey({ type: row.author_type, id: row.author_id }))?.name ?? "Alguien"}: ${row.text}`);
    return { key: "messages", title: "Conversación reciente", content: lines.join("\n") || "Sin mensajes todavía." };
  }
});

registerContextProvider({
  name: "knowledge",
  order: 40,
  async provide({ config, instruction }) {
    if (!config.knowledge.length) return null;
    const hits = searchKnowledge(config.knowledge, instruction, 5);
    const chosen = hits.length ? hits : searchKnowledge(config.knowledge, "", 3);
    return {
      key: "knowledge",
      title: "Conocimiento del agente",
      content: chosen.map((hit) => `- ${hit.title}: ${hit.snippet}`).join("\n"),
      data: chosen
    };
  }
});

registerContextProvider({
  name: "memory",
  order: 50,
  async provide({ config }) {
    if (!config.memory.preferences.length) return null;
    return { key: "memory", title: "Preferencias del equipo", content: config.memory.preferences.map((p) => `- ${p}`).join("\n") };
  }
});
