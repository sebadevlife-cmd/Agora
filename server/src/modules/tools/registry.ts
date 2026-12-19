import { z } from "zod";
import type { RoomRole } from "../../lib/access.ts";
import type { Db } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import type { RuntimeEnv } from "../jobs/env.ts";

export const toolRisks = ["read", "write", "external", "publish"] as const;
export type ToolRisk = (typeof toolRisks)[number];

export interface ToolContext {
  /** Para tools write/publish es la transacción del paso: lo que escriban se confirma junto con el resultado. */
  db: Db;
  actor: Actor;
  roomId: string;
  role: RoomRole;
  job: { id: string; stepKey: string } | null;
  /** Estable entre reintentos del mismo paso: usala para deduplicar efectos externos. */
  idempotencyKey: string;
  /** Configuración de la tool en la sala (room_tool_setting.config). */
  config: Record<string, unknown>;
  /** Configuración efectiva del agente que llama (conocimiento, memoria...), si es un agente. */
  agentConfig: Record<string, unknown> | null;
  env: RuntimeEnv;
  /** Lee un secreto de la bóveda por nombre. Sólo los declarados en `secrets`. */
  secret(name: string): Promise<string>;
}

export interface ToolOutput {
  data: unknown;
  artifactId?: string | null;
  revisionId?: string | null;
  /** Resumen corto para el modelo y la auditoría. */
  summary?: string;
}

export interface ToolDefinition<I = unknown> {
  id: string;
  name: string;
  description: string;
  category: string;
  risk: ToolRisk;
  input: z.ZodType<I>;
  /** Por defecto: habilitada salvo external/publish. */
  defaultEnabled?: boolean;
  /** Por defecto: true para external/publish. */
  defaultRequiresApproval?: boolean;
  /**
   * Secretos que puede leer: lista fija, "room-config" (config.allowedSecrets de la sala)
   * o "registry" (nombres que la propia tool resuelve de un registro del servidor, nunca
   * del input del modelo).
   */
  secrets?: readonly string[] | "room-config" | "registry";
  handler(input: I, ctx: ToolContext): Promise<ToolOutput>;
}

const TOOL_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const tools = new Map<string, ToolDefinition<any>>();

/** Registra una tool. Los módulos y packs lo llaman al importarse. */
export function registerTool<I>(definition: ToolDefinition<I>): ToolDefinition<I> {
  if (!TOOL_ID.test(definition.id)) throw new Error(`Id de tool inválido: ${definition.id} (usá <dominio>.<accion>).`);
  if (tools.has(definition.id)) throw new Error(`La tool ${definition.id} ya está registrada.`);
  tools.set(definition.id, definition);
  return definition;
}

export const getTool = (id: string): ToolDefinition<any> | undefined => tools.get(id);
export const listTools = (): ToolDefinition<any>[] => [...tools.values()].sort((a, b) => a.id.localeCompare(b.id));

export const defaultEnabled = (tool: ToolDefinition<any>): boolean =>
  tool.defaultEnabled ?? (tool.risk === "read" || tool.risk === "write");
export const defaultRequiresApproval = (tool: ToolDefinition<any>): boolean =>
  tool.defaultRequiresApproval ?? (tool.risk === "external" || tool.risk === "publish");

/** Esquema JSON del input, para los proveedores de modelos con function calling. */
export function toolJsonSchema(tool: ToolDefinition<any>): Record<string, unknown> {
  try {
    const schema = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete schema.$schema;
    return schema;
  } catch {
    return { type: "object" };
  }
}
