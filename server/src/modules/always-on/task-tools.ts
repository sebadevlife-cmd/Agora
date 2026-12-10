import type { Queryable } from "../../lib/db.ts";
import { loadAgentConfigs } from "../agents/config.ts";
import { skillFor } from "../desk/ownership.ts";

/** Herramienta representativa que la tarea necesita, según su skill. */
const SKILL_TOOLS: Record<string, string[]> = {
  tecnico: ["github.commit_files"],
  infra: ["ops.server_read"],
  legal: ["legal.draft_review"],
  contenido: ["artifact.propose_revision"],
  video: ["artifact.propose_revision"],
  whatsapp: ["whatsapp.send_text"],
  llamadas: ["whatsapp.send_text"]
};

export function toolsForTask(title: string): string[] {
  const skill = skillFor(title);
  return skill ? SKILL_TOOLS[skill] ?? [] : [];
}

export async function agentHasTools(
  q: Queryable, orgId: string, roomId: string, agentId: string, tools: string[], defaultModel: string
): Promise<boolean> {
  if (!tools.length) return true;
  const config = await loadAgentConfigs(q, orgId, roomId, [agentId], defaultModel);
  const owned = config.get(agentId)?.config.toolIds ?? [];
  return tools.every((tool) => owned.includes(tool));
}

/** Agente de la sala, distinto del excluido, que tiene todas las herramientas pedidas. */
export async function holderOfTools(
  q: Queryable, orgId: string, roomId: string, excludeId: string, tools: string[], defaultModel: string
): Promise<{ id: string; name: string } | null> {
  const agents = await q.query<{ id: string; name: string }>(
    `SELECT a.id, a.name FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND a.id <> $2
      ORDER BY a.name`,
    [roomId, excludeId]
  );
  if (!agents.length) return null;
  const configs = await loadAgentConfigs(q, orgId, roomId, agents.map((agent) => agent.id), defaultModel);
  return agents.find((agent) => tools.every((tool) => (configs.get(agent.id)?.config.toolIds ?? []).includes(tool))) ?? null;
}
