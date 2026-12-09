/**
 * API para packs de departamento (Marketing, AI Factory...). Un pack vive en
 * src/packs/<pack>/pack.ts (el cargador lo descubre como a un módulo) y al importarse
 * registra sus piezas; registerPackSeed suma sus datos de demostración:
 *
 *   import { registerAgentTemplate, registerTool, registerWorkflowTemplate } from "../packs/index.ts";
 *   registerAgentTemplate({ key: "mkt-copy", name: "Copy", role: "Redacción", ... });
 *   registerTool({ id: "social.publish", risk: "publish", input: z.object({...}), handler });
 *   registerWorkflowTemplate({ key: "marketing-sprint", name: "Sprint de marketing", steps: [...] });
 *   export default defineModule({ name: "marketing", order: 1000 });
 */
export { registerAgentTemplate, type AgentTemplate } from "../agents/config.ts";
export { registerContextProvider, type ContextProvider, type ContextSection } from "../agents/context.ts";
export { registerModelProvider } from "../agents/models/index.ts";
export type { ModelProvider } from "../agents/models/types.ts";
export { registerProviderKind, type ProviderKind } from "../llm/kinds.ts";
export { complete as completeWithModels, embed as embedWithModels } from "../llm/gateway.ts";
export { registerJobHandler } from "../jobs/queue.ts";
export { registerTool, type ToolDefinition, type ToolContext, type ToolOutput } from "../tools/registry.ts";
export { onApprovalDecided } from "../tools/service.ts";
export { registerPackSeed, runPackSeeds, type DemoSeed, type PackSeed } from "./seed.ts";
export { registerArtifactContent } from "../artifacts/content.ts";
export { registerWorkflowTemplate } from "../workflows/registry.ts";
export type { Step, WorkflowDefinition } from "../workflows/schema.ts";
