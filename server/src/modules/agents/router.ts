import type { Queryable } from "../../lib/db.ts";
import { loadAgentConfigs } from "./config.ts";
import { isContinuation } from "./turn-input.ts";

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface RoomAgent {
  id: string;
  slug: string;
  name: string;
  role: string;
}

interface RoutedAgent {
  id: string;
  direct: boolean;
  agentCount: number;
}

/** Agentes de la sala que pueden escribir (rol "agent"), en orden de incorporación. */
export async function writableAgents(q: Queryable, orgId: string, roomId: string): Promise<RoomAgent[]> {
  return q.query<RoomAgent>(
    `SELECT a.id, a.slug, a.name, a.role
       FROM room_membership m JOIN agent a ON a.id = m.principal_id AND a.org_id = $2
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.role = 'agent' AND a.archived_at IS NULL
      ORDER BY m.created_at, a.name, a.id`,
    [roomId, orgId]
  );
}

/**
 * Elige qué agente responde, de forma determinista:
 * 1. mención (@slug o el nombre), 2. palabras clave de su ruteo, 3. afinidad con el tipo
 * de pieza (p. ej. dirección de arte para carteles), 4. el primero en modo "auto".
 */
export async function routeMessage(
  q: Queryable,
  input: { orgId: string; roomId: string; text: string; artifactType: string | null; defaultModel: string; group?: boolean }
): Promise<RoutedAgent | null> {
  const agents = await writableAgents(q, input.orgId, input.roomId);
  if (!agents.length) return null;
  const text = fold(input.text);
  const selected = (agent: RoomAgent, direct = false) => ({ id: agent.id, direct, agentCount: agents.length });
  const mentioned = agents.find((agent) => {
    const name = `(?:${escapeRegExp(fold(agent.name))}|${escapeRegExp(fold(agent.slug))})`;
    return new RegExp(`(?:^|[\\s(¿¡,.;:])@${name}(?![\\w-])`).test(text)
      || new RegExp(`^\\s*${name}\\s*[, :!?¿]`).test(text);
  });
  if (mentioned) return selected(mentioned, true);
  if (/(?:^|[\s(¿¡,.;:])@[\w-]+/.test(text)) return null;

  if (isContinuation(input.text)) {
    const [last] = await q.query<{ id: string }>(
      `SELECT m.author_id AS id
         FROM message m
         JOIN room_membership mb ON mb.room_id = m.room_id AND mb.principal_type = 'agent'
           AND mb.principal_id = m.author_id AND mb.role = 'agent'
         JOIN agent a ON a.id = m.author_id AND a.org_id = $2 AND a.archived_at IS NULL
        WHERE m.room_id = $1 AND m.author_type = 'agent'
        ORDER BY m.seq DESC
        LIMIT 1`,
      [input.roomId, input.orgId]
    );
    if (last) return selected({ id: last.id, slug: "", name: "", role: "" });
  }

  const configs = await loadAgentConfigs(q, input.orgId, input.roomId, agents.map((agent) => agent.id), input.defaultModel);
  const auto = agents.filter((agent) => configs.get(agent.id)?.config.routing.mode !== "mention");
  if (!auto.length) return null;

  let best: RoomAgent | null = null;
  let bestScore = 0;
  for (const agent of auto) {
    const keywords = configs.get(agent.id)?.config.routing.keywords ?? [];
    const score = keywords.filter((keyword) => new RegExp(`\\b${escapeRegExp(fold(keyword))}`).test(text)).length;
    if (score > bestScore) {
      best = agent;
      bestScore = score;
    }
  }
  if (best) return selected(best);
  if (input.artifactType && (!input.group || /\b(pieza|cartel|documento|reescrib|edit|cambi|agreg|actualiz)/.test(text))) {
    const affinity = auto.find((agent) => configs.get(agent.id)?.config.routing.artifactTypes.includes(input.artifactType!));
    if (affinity) return selected(affinity);
  }
  return input.group ? null : selected(auto[0]!);
}

/** Menciones explícitas (@nombre o @slug) a otros agentes de la sala. */
export function mentionedAgents(text: string, agents: RoomAgent[]): RoomAgent[] {
  const folded = fold(text);
  return agents.filter((agent) => {
    const name = `(?:${escapeRegExp(fold(agent.name))}|${escapeRegExp(fold(agent.slug))})`;
    return new RegExp(`(?:^|[\\s(¿¡,.;:])@${name}(?![\\w-])`).test(folded);
  });
}
