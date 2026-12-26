import { z } from "zod";
import { json, type Queryable } from "../../lib/db.ts";
import { badRequest, conflict } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";
import { requireOrgAdmin } from "./admin.ts";

export const TASK_TYPES = ["general", "technical", "creative", "analysis", "summarization", "voice"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** Capas de modelo: rápida para tareas simples y resumen; frontera para criterio y análisis. */
export const MODEL_LAYERS = ["fast", "frontier"] as const;
export type ModelLayer = (typeof MODEL_LAYERS)[number];

/** Referencia a un modelo: "rules", "<conexión>/<modelo>", "<tipo>[:<modelo>]" o el nombre de un perfil. */
const ref = z.string().trim().min(1).max(200);
const profileName = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,62}$/, "Nombre de perfil inválido (minúsculas, números, - _ .).");

export const profileSchema = z.object({
  primary: ref,
  fallbacks: z.array(ref).max(10).default([]),
  description: z.string().max(300).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().max(1_000_000).optional()
});

export const routingSchema = z.object({
  defaultModel: ref.optional(),
  /** Cadena global que se agrega al final de cualquier otra. */
  fallbacks: z.array(ref).max(10).default([]),
  profiles: z.record(profileName, profileSchema).default({}),
  taskTypes: z.partialRecord(z.enum(TASK_TYPES), ref).default({}),
  /** Modelo o perfil por capa. Si falta una capa, se conserva el ruteo existente. */
  layers: z.object({
    fast: ref.optional(),
    frontier: ref.optional()
  }).strict().default({}),
  agents: z.record(z.uuid(), z.partialRecord(z.enum([...TASK_TYPES, "default"]), ref)).default({}),
  /** Residencia de datos: salas donde no se permite ningún proveedor en la nube. */
  rooms: z.record(z.uuid(), z.object({ localOnly: z.boolean().default(false) })).default({}),
  policy: z.object({
    /** Local/self_hosted: seudonimizar (por defecto) o mandar los datos tal cual. La nube siempre seudonimiza. */
    localPii: z.enum(["pseudonymize", "bypass"]).default("pseudonymize"),
    streaming: z.boolean().optional()
  }).default({ localPii: "pseudonymize" })
}).strict();

export type RoutingConfig = z.infer<typeof routingSchema>;
export type Profile = z.infer<typeof profileSchema>;

export const emptyRouting = (): RoutingConfig => routingSchema.parse({});

export async function loadRouting(q: Queryable, orgId: string): Promise<{ config: RoutingConfig; version: number }> {
  const [row] = await q.query<{ config: unknown; version: number }>("SELECT config, version FROM llm_routing WHERE org_id = $1", [orgId]);
  if (!row) return { config: emptyRouting(), version: 0 };
  const parsed = routingSchema.safeParse(row.config);
  return { config: parsed.success ? parsed.data : emptyRouting(), version: row.version };
}

export async function saveRouting(q: Queryable, actor: Actor, input: unknown, expectedVersion?: number): Promise<{ config: RoutingConfig; version: number }> {
  await requireOrgAdmin(q, actor);
  const parsed = routingSchema.safeParse(input);
  if (!parsed.success) throw badRequest("invalid_routing", "La configuración de ruteo no es válida.", { issues: parsed.error.issues.slice(0, 10) });
  const [row] = await q.query<{ version: number }>(
    `INSERT INTO llm_routing (org_id, config, version, updated_by_type, updated_by_id) VALUES ($1, $2::jsonb, 1, $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET config = EXCLUDED.config, version = llm_routing.version + 1,
       updated_by_type = EXCLUDED.updated_by_type, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()
     WHERE $5::int IS NULL OR llm_routing.version = $5::int
     RETURNING version`,
    [actor.orgId, json(parsed.data), actor.principal.type, actor.principal.id, expectedVersion ?? null]
  );
  if (!row) throw conflict("routing_version_conflict", "Alguien cambió el ruteo mientras editabas. Recargá y probá de nuevo.");
  return { config: parsed.data, version: row.version };
}

/** Tipo de tarea por defecto según el rol / plantilla del agente. */
export function taskTypeFor(agent: { role?: string | null; department?: string | null; slug?: string | null }, templateKey?: string | null): TaskType {
  const text = [templateKey, agent.slug, agent.role, agent.department].filter(Boolean).join(" ").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/escriba|scribe|resum|minuta|actas?\b/.test(text)) return "summarization";
  if (/\bvoz\b|voice|locuc/.test(text)) return "voice";
  if (/tecnolog|tech|dev|fullstack|frontend|backend|\bqa\b|segurid|security|n8n|automat|soporte|webmaster|ingenier/.test(text)) return "technical";
  if (/arte|\bart\b|creativ|copy|contenido|content|video|social|brand|marca|disen|redacc/.test(text)) return "creative";
  if (/estrateg|finanz|operac|revops|growth|seo|datos|data|anali|direcci|legal|ventas|sales|talento/.test(text)) return "analysis";
  return "general";
}

export interface ChainSelection {
  /** Referencias en orden: primaria, fallbacks propios, fallbacks globales. */
  refs: string[];
  /** De dónde salió la primaria (para la traza). */
  source: "step" | "agent" | "config" | "layer" | "task_type" | "default" | "env";
  profile: Profile | null;
}

/**
 * Capa de modelo para una tarea. Criterio (técnico, análisis, creativo) o imagen va a
 * frontera; resumen, voz y general van a rápida. El cierre siempre va a rápida.
 */
export function layerFor(taskType: TaskType, options: { closing?: boolean; vision?: boolean } = {}): ModelLayer {
  if (options.closing) return "fast";
  if (options.vision) return "frontier";
  if (taskType === "technical" || taskType === "analysis" || taskType === "creative") return "frontier";
  return "fast";
}

/**
 * Precedencia: modelo del paso > ruteo del agente (tipo de tarea, luego default) > modelo de la
 * configuración del agente (si no es el heredado) > capa (rápida/frontera) > ruteo por tipo de
 * tarea > modelo por defecto de la organización > AGENT_DEFAULT_MODEL.
 */
export function selectChain(routing: RoutingConfig, input: {
  stepModel?: string | null;
  agentId?: string | null;
  taskType: TaskType;
  configModel?: string | null;
  configModelInherited?: boolean;
  envDefault: string;
  layer?: ModelLayer | null;
}): ChainSelection {
  const agentRoutes = input.agentId ? routing.agents[input.agentId] : undefined;
  const picks: Array<[ChainSelection["source"], string | null | undefined]> = [
    ["step", input.stepModel],
    ["agent", agentRoutes?.[input.taskType] ?? agentRoutes?.default],
    ["config", input.configModelInherited ? null : input.configModel],
    ["layer", input.layer ? routing.layers[input.layer] : null],
    ["task_type", routing.taskTypes[input.taskType]],
    ["default", routing.defaultModel],
    ["env", input.envDefault || "rules"]
  ];
  const [source, primary] = picks.find(([, value]) => Boolean(value?.trim())) as [ChainSelection["source"], string];
  const refs: string[] = [];
  let profile: Profile | null = null;
  const push = (value: string, depth = 0) => {
    const named = routing.profiles[value];
    if (named && depth < 3) {
      profile ??= named;
      push(named.primary, depth + 1);
      for (const fallback of named.fallbacks) push(fallback, depth + 1);
    } else if (!refs.includes(value)) refs.push(value);
  };
  push(primary.trim());
  for (const fallback of routing.fallbacks) push(fallback);
  return { refs, source, profile };
}

/** Rota circularmente la cascada según el turno concurrente activo (0 = primaria, 1 = 1er fallback, etc.). */
export function rotateChain<T extends { refs: string[] }>(chain: T, slot: number): T {
  if (chain.refs.length <= 1 || slot <= 0) return chain;
  const offset = slot % chain.refs.length;
  if (offset === 0) return chain;
  return { ...chain, refs: [...chain.refs.slice(offset), ...chain.refs.slice(0, offset)] };
}
