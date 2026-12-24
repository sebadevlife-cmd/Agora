import { z } from "zod";
import { json, type Queryable } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";

const text = (max: number) => z.string().max(max);

export const knowledgeItemSchema = z.object({
  id: z.string().min(1).max(100).optional(),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["text", "file", "url"]),
  content: text(50_000).optional(),
  fileId: z.string().max(100).optional(),
  url: z.string().url().max(2000).optional()
}).superRefine((item, ctx) => {
  if (item.kind === "text" && !item.content) ctx.addIssue({ code: "custom", message: "El conocimiento de texto necesita content." });
  if (item.kind === "file" && !item.fileId) ctx.addIssue({ code: "custom", message: "El conocimiento de archivo necesita fileId." });
  if (item.kind === "url" && !item.url) ctx.addIssue({ code: "custom", message: "El conocimiento de URL necesita url." });
});

export const methodologySchema = z.object({
  name: z.string().trim().min(1).max(120),
  steps: z.array(text(500)).max(20),
  checklist: z.array(text(300)).max(30).default([]),
  outputFormat: text(1000).optional()
});

export const routingSchema = z.object({
  /** auto: puede responder sin mención; mention: sólo cuando lo nombran. */
  mode: z.enum(["auto", "mention"]).default("auto"),
  artifactTypes: z.array(z.string().max(40)).max(20).default([]),
  keywords: z.array(z.string().max(60)).max(50).default([])
});

export const memorySchema = z.object({ preferences: z.array(text(500)).max(50).default([]) });

export const configFields = {
  systemPrompt: text(20_000),
  model: z.string().trim().min(1).max(120),
  temperature: z.number().min(0).max(2),
  knowledge: z.array(knowledgeItemSchema).max(200),
  memory: memorySchema,
  toolIds: z.array(z.string().max(100)).max(100),
  methodology: methodologySchema,
  routing: routingSchema
};

export type KnowledgeItem = z.infer<typeof knowledgeItemSchema> & { id: string };
export type Methodology = z.infer<typeof methodologySchema>;
export type Routing = z.infer<typeof routingSchema>;

export interface AgentConfig {
  systemPrompt: string;
  model: string;
  temperature: number;
  knowledge: KnowledgeItem[];
  memory: { preferences: string[] };
  toolIds: string[];
  methodology: Methodology;
  routing: Routing;
}

export type ConfigField = keyof AgentConfig;
export const CONFIG_FIELDS = Object.keys(configFields) as ConfigField[];

/** Capa parcial (perfil de organización o sala). null en una sala = volver a heredar. */
export const configLayerSchema = z.object(
  Object.fromEntries(CONFIG_FIELDS.map((field) => [field, configFields[field].nullable().optional()])) as {
    [K in ConfigField]: z.ZodOptional<z.ZodNullable<(typeof configFields)[K]>>;
  }
);
export type ConfigLayer = Partial<{ [K in ConfigField]: AgentConfig[K] | null }>;
export type ConfigLayerInput = z.infer<typeof configLayerSchema>;

export const withKnowledgeIds = (layer: ConfigLayerInput): ConfigLayer =>
  ({ ...layer, knowledge: layer.knowledge?.map((item) => ({ ...item, id: item.id ?? newId() })) ?? layer.knowledge }) as ConfigLayer;

// --- Plantillas -------------------------------------------------------------

export interface AgentTemplate {
  key: string;
  name: string;
  /** Rol tal como aparece en la ficha del agente; sirve para asociar agentes sin plantilla explícita. */
  role: string;
  department?: string;
  description?: string;
  systemPrompt?: string;
  model?: string;
  temperature?: number;
  toolIds?: string[];
  knowledge?: Array<Omit<KnowledgeItem, "id"> & { id?: string }>;
  memory?: { preferences: string[] };
  methodology?: Methodology;
  routing?: Partial<Routing>;
}

const templates = new Map<string, AgentTemplate>();

/** Registra una plantilla de agente (los packs de departamento la usan). */
export function registerAgentTemplate(template: AgentTemplate): AgentTemplate {
  if (!/^[a-z0-9][a-z0-9_.-]{1,62}$/.test(template.key)) throw new Error(`Clave de plantilla inválida: ${template.key}`);
  if (templates.has(template.key)) throw new Error(`La plantilla de agente ${template.key} ya existe.`);
  if (template.methodology) methodologySchema.parse(template.methodology);
  templates.set(template.key, template);
  return template;
}

export const getAgentTemplate = (key: string) => templates.get(key);
export const listAgentTemplates = () => [...templates.values()];

const fold = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

export function templateFor(agent: { role: string }, templateKey: string | null): AgentTemplate | undefined {
  if (templateKey) return templates.get(templateKey);
  const role = fold(agent.role);
  return [...templates.values()].find((template) => fold(template.role) === role);
}

// --- Configuración efectiva -------------------------------------------------

export const CORE_TOOL_IDS = [
  "web.read_docs",
  "code.graph_query",
  "artifact.read", "artifact.propose_revision", "room.post_message", "knowledge.search", "skills.read",
  "memory.list", "memory.read", "memory.write", "timer.arm", "session.deliver",
  "drive.list_files", "drive.read_file", "drive.read_spreadsheet", "llm.ask_credential", "vault.request_secret", "tools.discover",
  "desk.find_tasks", "desk.add_task", "desk.update_task", "room.panel",
  "star.meeting_reconfig", "star.marketing_reel", "star.lead_enrichment", "star.privacy_audit"
];

const REPO_READ_TOOL_IDS = new Set(["github.read_tree", "github.read_file", "github.read_checks", "local.read_tree", "local.read_file"]);

export const DEFAULT_METHODOLOGY: Methodology = {
  name: "Método Ágora",
  steps: [
    "Entender el pedido y el objetivo de la sala antes de actuar.",
    "Revisar la versión vigente de la pieza y lo ya acordado en la conversación.",
    "Proponer un cambio concreto y acotado; si falta información, preguntar una sola cosa.",
    "Aplicar el cambio en la mesa de trabajo como una versión nueva, nunca sobrescribir.",
    "Explicar en una o dos frases qué cambió y por qué."
  ],
  checklist: [
    "No inventar datos, cifras ni fuentes.",
    "Respetar la voz y las decisiones del equipo.",
    "Pedir aprobación antes de publicar o contactar fuera de la sala."
  ]
};

export interface AgentRowLite {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  role: string;
  department: string | null;
}

export function defaultConfig(agent: AgentRowLite, defaultModel: string): AgentConfig {
  return {
    systemPrompt:
      `Sos ${agent.name}, especialista en ${agent.role || "tu área"}${agent.department ? ` del área de ${agent.department}` : ""} en Ágora. ` +
      "Trabajás junto a personas y otros agentes en una sala con una pieza compartida en la mesa de trabajo. " +
      "Respondé en el idioma del último mensaje: rioplatense (voseo) si escribió en castellano, inglés si escribió en inglés. Con claridad y sin rodeos.",
    model: defaultModel,
    temperature: 0.3,
    knowledge: [],
    memory: { preferences: [] },
    toolIds: [...CORE_TOOL_IDS],
    methodology: DEFAULT_METHODOLOGY,
    routing: { mode: "auto", artifactTypes: [], keywords: [] }
  };
}

function templateLayer(template: AgentTemplate | undefined): ConfigLayer {
  if (!template) return {};
  return {
    systemPrompt: template.systemPrompt,
    model: template.model,
    temperature: template.temperature,
    toolIds: template.toolIds,
    knowledge: template.knowledge?.map((item, index) => ({ ...item, id: item.id ?? `${template.key}-${index + 1}` })),
    memory: template.memory,
    methodology: template.methodology,
    routing: template.routing ? routingSchema.parse(template.routing) : undefined
  };
}

export type ConfigSource = "default" | "template" | "org" | "room";

export interface ResolvedConfig {
  config: AgentConfig;
  sources: Record<ConfigField, ConfigSource>;
  templateKey: string | null;
  org: ConfigLayer;
  room: ConfigLayer;
  roomVersion: number;
}

export function layerConfig(agent: AgentRowLite, defaultModel: string, templateKey: string | null, org: ConfigLayer, room: ConfigLayer): ResolvedConfig {
  const template = templateFor(agent, templateKey);
  const config = defaultConfig(agent, defaultModel) as unknown as Record<ConfigField, unknown>;
  const sources = Object.fromEntries(CONFIG_FIELDS.map((field) => [field, "default"])) as Record<ConfigField, ConfigSource>;
  const layers: Array<[ConfigSource, ConfigLayer]> = [["template", templateLayer(template)], ["org", org], ["room", room]];
  for (const [source, layer] of layers) {
    for (const field of CONFIG_FIELDS) {
      const value = layer[field];
      if (value !== undefined && value !== null) {
        config[field] = value;
        sources[field] = source;
      }
    }
  }
  const templateRepoRead = template?.toolIds?.filter((id) => REPO_READ_TOOL_IDS.has(id)) ?? [];
  config.toolIds = [...new Set([...(config.toolIds as string[]), ...CORE_TOOL_IDS, ...templateRepoRead])];
  return {
    config: config as unknown as AgentConfig,
    sources,
    templateKey: template?.key ?? null,
    org,
    room,
    roomVersion: 0
  };
}

interface ConfigRow extends AgentRowLite {
  template_key: string | null;
  profile: ConfigLayer | null;
  overrides: ConfigLayer | null;
  version: number | null;
}

export async function loadAgentConfigs(q: Queryable, orgId: string, roomId: string | null, agentIds: readonly string[], defaultModel: string) {
  if (!agentIds.length) return new Map<string, ResolvedConfig & { agent: AgentRowLite }>();
  const rows = await q.query<ConfigRow>(
    `SELECT a.id, a.org_id, a.slug, a.name, a.role, a.department,
            p.template_key, p.config AS profile, r.overrides, r.version
       FROM agent a
       LEFT JOIN agent_profile p ON p.agent_id = a.id
       LEFT JOIN room_agent_config r ON r.agent_id = a.id AND r.room_id = $3
      WHERE a.org_id = $1 AND a.id = ANY($2::uuid[])`,
    [orgId, [...agentIds], roomId]
  );
  return new Map(rows.map((row) => {
    const resolved = layerConfig(row, defaultModel, row.template_key, row.profile ?? {}, row.overrides ?? {});
    resolved.roomVersion = row.version ?? 0;
    return [row.id, { ...resolved, agent: row }];
  }));
}

export async function loadAgentConfig(q: Queryable, orgId: string, roomId: string | null, agentId: string, defaultModel: string) {
  return (await loadAgentConfigs(q, orgId, roomId, [agentId], defaultModel)).get(agentId);
}

/** Mezcla la capa nueva con la guardada: undefined conserva, null borra (vuelve a heredar). */
export function mergeLayer(current: ConfigLayer, patch: ConfigLayer): ConfigLayer {
  const next: Record<string, unknown> = { ...current };
  for (const field of CONFIG_FIELDS) {
    if (!(field in patch) || patch[field] === undefined) continue;
    if (patch[field] === null) delete next[field];
    else next[field] = patch[field];
  }
  return next as ConfigLayer;
}

export async function saveRoomOverrides(q: Queryable, roomId: string, agentId: string, overrides: ConfigLayer, by: { type: string; id: string }) {
  await q.query(
    `INSERT INTO room_agent_config (room_id, agent_id, overrides, updated_by_type, updated_by_id)
     VALUES ($1, $2, $3::jsonb, $4, $5)
     ON CONFLICT (room_id, agent_id) DO UPDATE
       SET overrides = EXCLUDED.overrides, version = room_agent_config.version + 1,
           updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
    [roomId, agentId, json(overrides), by.type, by.id]
  );
}

export async function saveProfile(q: Queryable, orgId: string, agentId: string, templateKey: string | null | undefined, config: ConfigLayer, by: { type: string; id: string }) {
  await q.query(
    `INSERT INTO agent_profile (agent_id, org_id, template_key, config, updated_by_type, updated_by_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)
     ON CONFLICT (agent_id) DO UPDATE
       SET config = EXCLUDED.config,
           template_key = CASE WHEN $7 THEN EXCLUDED.template_key ELSE agent_profile.template_key END,
           updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
    [agentId, orgId, templateKey ?? null, json(config), by.type, by.id, templateKey !== undefined]
  );
}
