import { z } from "zod";
import { listTools } from "../tools/registry.ts";
import { settingsFor, toRoomTool } from "../tools/service.ts";
import { registerTool } from "../tools/registry.ts";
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
  description:
    "Lista todas las herramientas disponibles en el entorno, si sus credenciales están configuradas y qué agentes de la sala las tienen asignadas. Úsala para saber a qué agente pedir una acción o informar con precisión al usuario.",
  category: "knowledge",
  risk: "read",
  input: z.object({
    query: z.string().trim().max(200).optional(),
    category: z.string().trim().max(80).optional()
  }),
  async handler(input, ctx) {
    const [settings, agents, secretRows] = await Promise.all([
      settingsFor(ctx.db, ctx.roomId),
      roomAgents(ctx.db, ctx.actor.orgId, ctx.roomId),
      ctx.db.query<{ name: string }>(
        "SELECT DISTINCT name FROM secret WHERE org_id = $1 AND (room_id IS NULL OR room_id = $2)",
        [ctx.actor.orgId, ctx.roomId]
      )
    ]);
    const configs = await loadAgentConfigs(
      ctx.db,
      ctx.actor.orgId,
      ctx.roomId,
      agents.map((a) => a.id),
      ""
    );
    const configuredSecrets = new Set(secretRows.map((row) => row.name));
    const q = input.query?.toLowerCase();
    const cat = input.category?.toLowerCase();

    const tools = listTools()
      .filter((tool) => {
        if (cat && tool.category.toLowerCase() !== cat) return false;
        if (!q) return true;
        return (
          tool.id.toLowerCase().includes(q) ||
          tool.name.toLowerCase().includes(q) ||
          tool.description.toLowerCase().includes(q) ||
          tool.category.toLowerCase().includes(q)
        );
      })
      .map((tool) => {
        const setting = toRoomTool(tool, settings.get(tool.id));
        const requiredSecrets = Array.isArray(tool.secrets) ? tool.secrets : [];
        const missingSecrets = requiredSecrets.filter((name) => !configuredSecrets.has(name));
        const assignedTo = agents
          .filter((agent) => configs.get(agent.id)?.config.toolIds.includes(tool.id))
          .map((agent) => ({ id: agent.id, name: agent.name, slug: agent.slug, role: agent.role }));
        return {
          id: tool.id,
          name: tool.name,
          category: tool.category,
          risk: tool.risk,
          enabled: setting.enabled,
          configured: missingSecrets.length === 0,
          missingSecrets,
          assignedTo
        };
      });

    return {
      data: { tools },
      summary: `${tools.length} herramienta(s) encontrada(s) en la sala.`
    };
  }
});
