import { z } from "zod";
import { canDo } from "../../lib/access.ts";
import { getTool, registerTool } from "../tools/registry.ts";
import { listRoomTools } from "../tools/service.ts";
import { loadAgentConfigs, type KnowledgeItem } from "./config.ts";
import { searchKnowledge } from "./context.ts";
import { searchOrgKnowledge } from "../organization/service.ts";
import { roomAgents } from "./service.ts";
import type { Queryable } from "../../lib/db.ts";
import { CONNECTOR_CATALOG } from "../vault/connectors.ts";
import type { RoomToolDto } from "../tools/service.ts";

/** Lo que la sala configuró para usar la herramienta en vivo, sin secretos. */
function roomSetup(config: Record<string, unknown>) {
  const setup: { mode?: string; allowedRepos?: string[] } = {};
  if (typeof config.mode === "string") setup.mode = config.mode;
  if (Array.isArray(config.allowedRepos)) setup.allowedRepos = config.allowedRepos.filter((repo): repo is string => typeof repo === "string");
  return setup;
}

const compact = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Credenciales de la bóveda por conector: nombre y estado, nunca el valor. Marca también las que
 * se guardaron con otro nombre (por ejemplo «github_token» en vez de «github.token»), que las
 * herramientas no encuentran.
 */
export async function vaultCredentials(q: Queryable, orgId: string, tools: RoomToolDto[], query?: string) {
  const vault = (await q.query<{ name: string }>("SELECT name FROM vault_secret WHERE org_id = $1", [orgId])).map(row => row.name);
  const stored = new Set(vault);
  const known = new Set(CONNECTOR_CATALOG.flatMap(connector => connector.fields.map(field => field.name)));
  return CONNECTOR_CATALOG.map(connector => {
    const fields = connector.fields.map(field => field.name);
    const present = fields.filter(name => stored.has(name));
    // Un nombre suelto va al conector más específico que contiene («github_token» es GitHub, no Git).
    const elsewhere = vault.filter(name => !known.has(name) && CONNECTOR_CATALOG
      .filter(other => compact(name).includes(compact(other.id)))
      .sort((a, b) => compact(b.id).length - compact(a.id).length)[0]?.id === connector.id);
    const usedBy = tools.filter(tool => {
      const secrets = getTool(tool.id)?.secrets;
      return Array.isArray(secrets) && secrets.some(name => fields.includes(name));
    });
    return {
      service: connector.name,
      status: present.length === fields.length ? "stored" : present.length ? "partial" : elsewhere.length ? "stored_under_other_name" : "missing",
      secretNames: fields,
      ...(elsewhere.length ? { storedUnderOtherName: elsewhere } : {}),
      tools: usedBy.map(tool => ({ id: tool.id, enabled: tool.enabled, ...roomSetup(tool.config) }))
    };
  }).filter(item => (item.status !== "missing" || item.tools.length > 0)
    && (!query || [item.service, ...item.secretNames, ...item.tools.map(tool => tool.id)].some(value => value.toLowerCase().includes(query))));
}

registerTool({
  id: "knowledge.search",
  name: "Buscar en el conocimiento",
  description: "Busca por palabras clave en el conocimiento de la empresa (perfil y documentos cargados en Administración) y en la base de conocimiento del agente (textos, archivos y enlaces cargados).",
  category: "knowledge",
  risk: "read",
  input: z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(20).default(5) }),
  async handler(input, ctx) {
    const knowledge = Array.isArray(ctx.agentConfig?.knowledge) ? (ctx.agentConfig.knowledge as KnowledgeItem[]) : [];
    const [orgResults, agentResults] = await Promise.all([
      searchOrgKnowledge(ctx.db, ctx.actor.orgId, input.query, input.limit),
      Promise.resolve(searchKnowledge(knowledge, input.query, input.limit))
    ]);
    const seen = new Set<string>();
    const results = [...orgResults, ...agentResults]
      .filter((hit) => { if (seen.has(hit.id)) return false; seen.add(hit.id); return true; })
      .slice(0, input.limit);
    return { data: { results }, summary: `${results.length} resultado(s) para «${input.query}».` };
  }
});

registerTool({
  id: "tools.discover",
  name: "Descubrir herramientas de la sala",
  description: "Consulta las herramientas de esta sala, qué agentes las tienen, y qué credenciales hay guardadas en la bóveda (solo nombre y estado, nunca el valor), por ejemplo GitHub o el servidor por SSH.",
  category: "knowledge",
  risk: "read",
  input: z.object({ query: z.string().trim().max(200).optional(), category: z.string().trim().max(80).optional() }),
  async handler(input, ctx) {
    const [tools, agents] = await Promise.all([
      listRoomTools(ctx.db, ctx.actor, ctx.roomId),
      roomAgents(ctx.db, ctx.actor.orgId, ctx.roomId)
    ]);
    const query = input.query?.toLowerCase();
    const category = input.category?.toLowerCase();
    const matching = tools.filter(tool =>
      (!category || tool.category.toLowerCase() === category)
      && (!query || [tool.id, tool.name, tool.description, tool.category].some(value => value.toLowerCase().includes(query)))
    );
    const configs = await loadAgentConfigs(ctx.db, ctx.actor.orgId, ctx.roomId, agents.map(agent => agent.id), "");
    const names = new Set(matching.flatMap(tool => {
      const secrets = getTool(tool.id)?.secrets;
      return Array.isArray(secrets) ? [...secrets] : [];
    }));
    const saved = new Set((await ctx.db.query<{ name: string }>(
      "SELECT name FROM vault_secret WHERE org_id = $1 AND name = ANY($2::text[])",
      [ctx.actor.orgId, [...names]]
    )).map(row => row.name));
    const catalog = matching.map(tool => {
      const secrets = getTool(tool.id)?.secrets;
      return {
        id: tool.id, name: tool.name, risk: tool.risk, enabled: tool.enabled, requiresApproval: tool.requiresApproval,
        credentials: secrets === "room-config" ? "depends_on_room"
          : secrets === "registry" ? "registered_hosts"
          : !secrets?.length ? "not_declared" : secrets.every(name => saved.has(name)) ? "stored" : "missing",
        ...roomSetup(tool.config),
        assignedTo: agents.filter(agent => configs.get(agent.id)?.config.toolIds.includes(tool.id))
          .map(agent => ({ name: agent.name, roomPermits: tool.enabled && (tool.risk === "read" || canDo(agent.member_role, "write")) }))
      };
    });
    const credentials = await vaultCredentials(ctx.db, ctx.actor.orgId, tools, query);
    return { data: { tools: catalog, credentials, subqPilot: ctx.env.providerEnv.SUBQ_ENABLED === "true" },
      summary: `${catalog.length} herramienta(s) y ${credentials.filter(item => item.status !== "missing").length} credencial(es) guardada(s) en la sala.` };
  }
});
