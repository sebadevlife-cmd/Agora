import { z } from "zod";
import { registerTool } from "../tools/registry.ts";
import type { KnowledgeItem } from "./config.ts";
import { searchKnowledge } from "./context.ts";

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
