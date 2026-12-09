import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import type { Db } from "../../lib/db.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { getWorkflowTemplate } from "../../modules/workflows/registry.ts";
import * as workflows from "../../modules/workflows/service.ts";
import { listDepartments } from "./catalog.ts";
import { getDataPolicy, updateDataPolicy } from "./policy.ts";

/**
 * Parámetros de un flujo: entradas con valor por defecto que cada equipo ajusta sin tocar
 * el JSON (umbrales de aprobación, marco de calificación, largo del sprint...). Guardar
 * parámetros crea una versión de sala del flujo (el mecanismo de personalización de
 * siempre): la plantilla y las otras salas no cambian, y DELETE del flujo vuelve a heredar.
 */
export interface ParameterSpec {
  label: string;
  type: "number" | "string" | "boolean" | "enum";
  description?: string;
  options?: readonly string[];
  min?: number;
  max?: number;
}

export interface WorkflowSchedule {
  /** Expresión cron de cinco campos, en la zona horaria indicada. */
  cron: string;
  timezone: string;
  description: string;
  /** Nombre del automatismo heredado que reemplaza. */
  legacy?: string;
  /** Clave de la rutina sembrada; las heredadas usan la del módulo de rutinas para no duplicarse. */
  seedKey?: string;
}

interface WorkflowMeta {
  parameters: Record<string, ParameterSpec>;
  schedule?: WorkflowSchedule;
}

const registry = new Map<string, WorkflowMeta>();

/** Declara qué entradas de una plantilla son parámetros ajustables por sala. */
export function registerWorkflowParameters(key: string, parameters: Record<string, ParameterSpec>, schedule?: WorkflowSchedule): void {
  const template = getWorkflowTemplate(key);
  if (!template) throw new Error(`No existe la plantilla de flujo ${key}.`);
  for (const [name, spec] of Object.entries(parameters)) {
    const input = template.inputs?.[name];
    if (!input || input.default === undefined) throw new Error(`El parámetro ${name} de ${key} necesita una entrada con valor por defecto.`);
    if (spec.type === "enum" && !spec.options?.includes(String(input.default))) throw new Error(`El valor por defecto de ${key}.${name} no está entre las opciones.`);
  }
  registry.set(key, { parameters, ...(schedule ? { schedule } : {}) });
}

export const getWorkflowMeta = (key: string) => registry.get(key);

function parseValue(name: string, spec: ParameterSpec, value: unknown): unknown {
  switch (spec.type) {
    case "number": {
      let schema = z.number();
      if (spec.min !== undefined) schema = schema.min(spec.min);
      if (spec.max !== undefined) schema = schema.max(spec.max);
      const parsed = schema.safeParse(typeof value === "string" && value.trim() ? Number(value) : value);
      if (!parsed.success) throw badRequest("invalid_parameters", `«${spec.label}» tiene que ser un número${spec.min !== undefined ? ` desde ${spec.min}` : ""}${spec.max !== undefined ? ` hasta ${spec.max}` : ""}.`, { parameter: name });
      return parsed.data;
    }
    case "boolean":
      if (typeof value !== "boolean") throw badRequest("invalid_parameters", `«${spec.label}» tiene que ser verdadero o falso.`, { parameter: name });
      return value;
    case "enum":
      if (!spec.options?.includes(String(value))) {
        throw badRequest("invalid_parameters", `«${spec.label}» admite: ${spec.options?.join(", ")}.`, { parameter: name });
      }
      return String(value);
    case "string":
      if (typeof value !== "string" || value.length > 500) throw badRequest("invalid_parameters", `«${spec.label}» tiene que ser un texto corto.`, { parameter: name });
      return value.trim();
  }
}

export async function getWorkflowParameters(db: Db, actor: Actor, roomId: string, key: string) {
  const workflow = await workflows.getWorkflow(db, actor, roomId, key);
  const meta = registry.get(key);
  if (!meta) throw notFound("Ese flujo no tiene parámetros ajustables.");
  const template = getWorkflowTemplate(key);
  const inputs = (workflow.definition as { inputs?: Record<string, { default?: unknown }> }).inputs ?? {};
  return {
    workflowId: key,
    source: workflow.source,
    version: workflow.version,
    schedule: meta.schedule ?? null,
    parameters: Object.entries(meta.parameters).map(([name, spec]) => {
      const fallback = template?.inputs?.[name]?.default ?? null;
      const value = inputs[name]?.default ?? fallback;
      return { name, ...spec, default: fallback, value, customized: JSON.stringify(value) !== JSON.stringify(fallback) };
    })
  };
}

export async function putWorkflowParameters(db: Db, actor: Actor, roomId: string, key: string, values: Record<string, unknown>) {
  const meta = registry.get(key);
  if (!meta) throw notFound("Ese flujo no tiene parámetros ajustables.");
  const unknown = Object.keys(values).filter((name) => !meta.parameters[name]);
  if (unknown.length) throw badRequest("invalid_parameters", "Hay parámetros que este flujo no tiene.", { unknown });
  const workflow = await workflows.getWorkflow(db, actor, roomId, key);
  const definition = workflow.definition as Record<string, unknown> & { inputs?: Record<string, Record<string, unknown>> };
  const inputs = { ...(definition.inputs ?? {}) };
  for (const [name, raw] of Object.entries(values)) {
    inputs[name] = { ...(inputs[name] ?? {}), default: parseValue(name, meta.parameters[name]!, raw) };
  }
  await workflows.putRoomWorkflow(db, actor, roomId, key, { ...definition, inputs });
  return getWorkflowParameters(db, actor, roomId, key);
}

// --- Rutas -------------------------------------------------------------------

const roomParams = z.object({ roomId: z.string() });
const workflowParams = roomParams.extend({ workflowId: z.string().regex(/^[a-z0-9][a-z0-9_.-]{1,62}$/) });
const parametersBody = z.object({ values: z.record(z.string(), z.unknown()) });
const policyBody = z.object({ dataResidency: z.enum(["standard", "strict"]), region: z.string().trim().min(2).max(20).optional() });

const registered = new WeakSet<FastifyInstance>();

/** Rutas compartidas de los packs de departamento (se registran una sola vez por instancia). */
export function registerDepartmentRoutes(api: FastifyInstance, db: Db): void {
  if (registered.has(api)) return;
  registered.add(api);

  api.get("/packs/departments", async () => ({ departments: listDepartments() }));

  api.get("/rooms/:roomId/workflows/:workflowId/parameters", async (request) => {
    const { roomId, workflowId } = workflowParams.parse(request.params);
    return getWorkflowParameters(db, actorOf(request), roomId, workflowId);
  });

  api.put("/rooms/:roomId/workflows/:workflowId/parameters", async (request) => {
    const { roomId, workflowId } = workflowParams.parse(request.params);
    const body = parametersBody.parse(request.body ?? {});
    return putWorkflowParameters(db, actorOf(request), roomId, workflowId, body.values);
  });

  api.get("/rooms/:roomId/data-policy", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const { room } = await requireRoomAccess(db, actorOf(request), roomId);
    return { policy: await getDataPolicy(db, room.id) };
  });

  api.put("/rooms/:roomId/data-policy", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { policy: await updateDataPolicy(db, actorOf(request), roomId, policyBody.parse(request.body ?? {})) };
  });
}
