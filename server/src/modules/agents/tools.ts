import { z } from "zod";
import { canDo } from "../../lib/access.ts";
import { getTool, registerTool } from "../tools/registry.ts";
import { listRoomTools } from "../tools/service.ts";
import { loadAgentConfigs, type KnowledgeItem } from "./config.ts";
import { searchKnowledge } from "./context.ts";
import { roomAgents } from "./service.ts";

registerTool({
  id: "knowledge.search",
  name: "Buscar en el conocimiento",
  description: "Busca por palabras clave en la base de conocimiento del agente (textos, archivos y enlaces cargados).",
  category: "knowledge",
  risk: "read",
  input: z.object({ query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(20).default(5) }),
  async handler(input, ctx) {
    const knowledge = Array.isArray(ctx.agentConfig?.knowledge) ? (ctx.agentConfig.knowledge as KnowledgeItem[]) : [];
    const results = searchKnowledge(knowledge, input.query, input.limit);
    return { data: { results }, summary: `${results.length} resultado(s) para «${input.query}».` };
  }
});

registerTool({
  id: "tools.discover",
  name: "Descubrir herramientas de la sala",
  description: "Consulta las herramientas de esta sala, su asignación y el estado de configuración.",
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
          : !secrets?.length ? "not_declared" : secrets.every(name => saved.has(name)) ? "stored" : "missing",
        assignedTo: agents.filter(agent => configs.get(agent.id)?.config.toolIds.includes(tool.id))
          .map(agent => ({ name: agent.name, roomPermits: tool.enabled && (tool.risk === "read" || canDo(agent.member_role, "write")) }))
      };
    });
    return { data: { tools: catalog, subqPilot: ctx.env.providerEnv.SUBQ_ENABLED === "true" },
      summary: `${catalog.length} herramienta(s) encontradas en la sala.` };
  }
});
