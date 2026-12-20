import type { z } from "zod";
import { defineModule, type AgoraModule } from "../../lib/module.ts";
import { CORE_TOOL_IDS, type Methodology } from "../../modules/agents/config.ts";
import {
  registerAgentTemplate, registerArtifactContent, registerPackSeed, registerWorkflowTemplate,
  type AgentTemplate, type PackSeed, type WorkflowDefinition
} from "../../modules/packs/index.ts";
import type { SoulFields } from "../../modules/soul/service.ts";
import { addDepartment } from "./catalog.ts";
import { bullets, md } from "./content.ts";
import { registerDepartmentRoutes, registerWorkflowParameters, type ParameterSpec, type WorkflowSchedule } from "./parameters.ts";
import "./policy.ts";
import { seedDepartment } from "./seed.ts";

export interface DepartmentAgent {
  /** Clave de la plantilla (los pasos de los flujos la usan como role). */
  key: string;
  /** Rol tal como aparece en la ficha del agente. */
  role: string;
  /** Cómo se presenta en el prompt («el Gestor CRM», «la Analista Financiera»...). */
  title: string;
  mission: string;
  methodology: Methodology;
  qualityBar: string[];
  deliverables: string[];
  approvalRules: string[];
  limits?: string[];
  /** Conocimiento de referencia que viene con la plantilla. */
  knowledge?: Array<{ title: string; content: string }>;
  /** Espacios que el equipo completa con su material (playbooks, políticas...). */
  slots?: Array<{ title: string; hint: string }>;
  toolIds: string[];
  routing: { keywords: string[]; artifactTypes: string[]; mode?: "auto" | "mention" };
  /** Pista para el router y la interfaz: qué pedidos le tocan a este agente. */
  taskHint: string;
  temperature?: number;
  /** Agente de demostración que se siembra con esta plantilla. */
  seed: { slug: string; name: string; color: string };
}

export interface DepartmentArtifact {
  type: string;
  schema: z.ZodType<Record<string, unknown>>;
}

export interface DepartmentWorkflow {
  definition: WorkflowDefinition;
  parameters?: Record<string, ParameterSpec>;
  schedule?: WorkflowSchedule;
}

export interface DepartmentSpec {
  pack: string;
  department: string;
  order: number;
  room: {
    slug: string;
    name: string;
    icon: string;
    description: string;
    /** Sala existente que se reutiliza (y opcionalmente se renombra) en lugar de crear una nueva. */
    renameExisting?: boolean;
    dataResidency?: "standard" | "strict";
    /** Personas (claves del seed) que se suman como editoras. */
    humans?: string[];
  };
  soul: { markdown: string; fields: SoulFields };
  agents: DepartmentAgent[];
  artifacts: DepartmentArtifact[];
  workflows: DepartmentWorkflow[];
  mainWorkflow: string;
  tools: string[];
  /** Skills de wondelai que recibe la sala al sembrarse. */
  skills?: readonly string[];
  sample: { type: string; title: string; author: string; content: Record<string, unknown>; message: string };
  /** Referencias a otros packs, resueltas una vez cargados todos los módulos. */
  setup?: () => void;
}

const COMMON_LIMITS = [
  "No inventes cifras, fuentes, fechas ni datos personales: si falta un dato, pedilo o marcalo como supuesto.",
  "Todo lo que sale de Ágora (correos, publicaciones, sistemas externos) pasa por aprobación humana.",
  "Los cambios a una pieza son versiones nuevas con nota; nunca sobrescribas sin dejar rastro.",
  "Las piezas estructuradas llevan su summaryMarkdown al día: es lo que lee el equipo."
];

export function buildTemplate(agent: DepartmentAgent, department: string): AgentTemplate {
  const knowledge = [
    ...(agent.knowledge ?? []).map((item, index) => ({ id: `${agent.key}-ref-${index + 1}`, kind: "text" as const, ...item })),
    ...(agent.slots ?? []).map((slot, index) => ({
      id: `${agent.key}-slot-${index + 1}`,
      kind: "text" as const,
      title: `Espacio: ${slot.title}`,
      content: `Pendiente de completar por el equipo. ${slot.hint}`
    }))
  ];
  return {
    key: agent.key,
    name: agent.role,
    role: agent.role,
    department,
    description: agent.taskHint,
    systemPrompt: md(
      `Sos ${agent.title} del área ${department} en Ágora. ${agent.mission}`,
      `## Estándar de calidad\n${bullets(agent.qualityBar)}`,
      `## Formatos de entrega\n${bullets(agent.deliverables)}`,
      `## Aprobaciones\n${bullets(agent.approvalRules)}`,
      `## Límites\n${bullets([...(agent.limits ?? []), ...COMMON_LIMITS])}`,
      `## Cuándo te toca\n${agent.taskHint}`,
      "Respondé en castellano rioplatense (voseo), claro, concreto y sin relleno."
    ),
    temperature: agent.temperature ?? 0.2,
    toolIds: [...new Set([...CORE_TOOL_IDS, ...agent.toolIds])],
    knowledge,
    memory: { preferences: [] },
    methodology: agent.methodology,
    routing: { mode: agent.routing.mode ?? "auto", keywords: agent.routing.keywords, artifactTypes: agent.routing.artifactTypes }
  };
}

const templates = new Map<string, AgentTemplate>();
const seeds = new Map<string, PackSeed>();

/** Plantilla registrada por un pack de departamento (para sumar referencias a otros packs). */
export const departmentTemplate = (key: string) => templates.get(key);

/** Seed de un departamento, para sembrarlo solo (sin el resto de los packs). */
export const departmentSeed = (pack: string) => seeds.get(pack);

/**
 * Registra un departamento completo (plantillas de agentes, piezas, flujos y parámetros,
 * catálogo y seed) y devuelve el módulo que el cargador descubre en src/packs/<pack>/pack.ts.
 */
export function defineDepartment(spec: DepartmentSpec): AgoraModule {
  for (const agent of spec.agents) templates.set(agent.key, registerAgentTemplate(buildTemplate(agent, spec.department)));
  for (const artifact of spec.artifacts) registerArtifactContent(artifact.type, artifact.schema);
  for (const workflow of spec.workflows) {
    registerWorkflowTemplate(workflow.definition);
    if (workflow.parameters || workflow.schedule) registerWorkflowParameters(workflow.definition.key, workflow.parameters ?? {}, workflow.schedule);
  }
  addDepartment({
    pack: spec.pack,
    department: spec.department,
    roomSlug: spec.room.slug,
    agents: spec.agents.map((agent) => ({ templateKey: agent.key, slug: agent.seed.slug, name: agent.seed.name, role: agent.role })),
    artifactTypes: spec.artifacts.map((artifact) => artifact.type),
    workflows: spec.workflows.map((workflow) => workflow.definition.key),
    mainWorkflow: spec.mainWorkflow,
    tools: spec.tools,
    dataResidency: spec.room.dataResidency ?? "standard"
  });
  const seed: PackSeed = (db, demo) => seedDepartment(db, demo, spec);
  seeds.set(spec.pack, seed);
  registerPackSeed(spec.pack, seed);
  let ready = false;
  return defineModule({
    name: spec.pack,
    order: spec.order,
    routes(api, ctx) {
      registerDepartmentRoutes(api, ctx.db);
      if (!ready) {
        ready = true;
        spec.setup?.();
      }
    }
  });
}
