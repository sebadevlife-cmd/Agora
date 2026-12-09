import { z } from "zod";
import { TASK_TYPES, type TaskType } from "../llm/routing.ts";
import { badRequest } from "../../lib/errors.ts";

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { path: string; op: ConditionOp; value?: unknown };

export const conditionOps = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "contains", "exists", "empty", "matches"] as const;
export type ConditionOp = (typeof conditionOps)[number];

export const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(conditionSchema).min(1) }),
    z.object({ any: z.array(conditionSchema).min(1) }),
    z.object({ not: conditionSchema }),
    z.object({ path: z.string().min(1).max(200), op: z.enum(conditionOps), value: z.unknown().optional() })
  ])
);

const stepId = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/, "Usá minúsculas, números, - o _ (empezando por letra).");
const target = z.string().min(1).max(63);

const base = {
  id: stepId,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(),
  /** Agente por slug o id. Si no, se elige por rol. */
  agent: z.string().max(100).optional(),
  /** Rol del agente (p. ej. "Dirección de arte" o la clave de su plantilla). */
  role: z.string().max(100).optional(),
  /** Entradas del paso: valores o plantillas {{ run.inputs.x }}, {{ steps.<id>.output.text }}, {{ vars.x }}. */
  inputs: z.record(z.string(), z.unknown()).optional(),
  /** Variables del flujo a partir de la salida: { nombre: "ruta.en.la.salida" }. */
  outputs: z.record(z.string(), z.string().max(200)).optional()
};

export interface StepBase {
  id: string;
  name: string;
  description?: string;
  agent?: string;
  role?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, string>;
}

export type Step =
  | (StepBase & { type: "agent_task"; instruction: string; model?: string; taskType?: TaskType; editArtifact?: boolean; postMessage?: boolean })
  | (StepBase & { type: "tool_call"; tool: string; args?: Record<string, unknown>; onReject?: string })
  | (StepBase & { type: "human_approval"; message?: string; approverRoles?: Array<"owner" | "editor">; onReject?: string })
  | (StepBase & { type: "condition"; when: Condition; then: string; else?: string })
  | (StepBase & { type: "wait"; durationMs?: number; until?: string })
  | (StepBase & { type: "parallel"; branches: Array<{ name?: string; steps: Step[] }> });

export const stepSchema: z.ZodType<Step> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({
      ...base,
      type: z.literal("agent_task"),
      instruction: z.string().trim().min(1).max(4000),
      model: z.string().max(200).optional(),
      taskType: z.enum(TASK_TYPES).optional(),
      editArtifact: z.boolean().optional(),
      postMessage: z.boolean().optional()
    }),
    z.object({ ...base, type: z.literal("tool_call"), tool: z.string().min(3).max(100), args: z.record(z.string(), z.unknown()).optional(), onReject: target.optional() }),
    z.object({
      ...base,
      type: z.literal("human_approval"),
      message: z.string().max(2000).optional(),
      approverRoles: z.array(z.enum(["owner", "editor"])).min(1).optional(),
      onReject: target.optional()
    }),
    z.object({ ...base, type: z.literal("condition"), when: conditionSchema, then: target, else: target.optional() }),
    z.object({
      ...base,
      type: z.literal("wait"),
      durationMs: z.number().int().min(0).max(30 * 86_400_000).optional(),
      until: z.string().datetime().optional()
    }).refine((step) => step.durationMs !== undefined || step.until, { message: "Indicá durationMs o until." }),
    z.object({
      ...base,
      type: z.literal("parallel"),
      branches: z.array(z.object({ name: z.string().max(120).optional(), steps: z.array(stepSchema).min(1).max(50) })).min(1).max(10)
    })
  ]) as unknown as z.ZodType<Step>
);

export const definitionSchema = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9_.-]{1,62}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  category: z.string().max(60).optional(),
  version: z.number().int().min(1).optional(),
  inputs: z.record(z.string(), z.object({
    type: z.enum(["string", "number", "boolean", "object"]).default("string"),
    required: z.boolean().optional(),
    description: z.string().max(500).optional(),
    default: z.unknown().optional()
  })).optional(),
  steps: z.array(stepSchema).min(1).max(100)
});

export type WorkflowDefinition = z.infer<typeof definitionSchema>;

const RESERVED = new Set(["end", "next", "fail"]);

/** Recorre todos los pasos (incluidos los de ramas paralelas) con su padre y posición. */
export function flattenSteps(steps: Step[], parentId: string | null = null, out: Array<{ step: Step; parentId: string | null }> = []) {
  for (const step of steps) {
    out.push({ step, parentId });
    if (step.type === "parallel") for (const branch of step.branches) flattenSteps(branch.steps, step.id, out);
  }
  return out;
}

/** Validación estructural + semántica: ids únicos, saltos sólo hacia adelante en la misma secuencia. */
export function parseDefinition(raw: unknown, options: { toolExists?: (id: string) => boolean } = {}): WorkflowDefinition {
  const definition = definitionSchema.parse(raw);
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const { step } of flattenSteps(definition.steps)) {
    if (RESERVED.has(step.id)) errors.push(`El id «${step.id}» está reservado.`);
    if (seen.has(step.id)) errors.push(`El id de paso «${step.id}» está repetido.`);
    seen.add(step.id);
    if (step.type === "tool_call" && options.toolExists && !options.toolExists(step.tool)) errors.push(`La herramienta «${step.tool}» no existe.`);
  }
  const checkSequence = (steps: Step[]) => {
    steps.forEach((step, index) => {
      const targets = step.type === "condition" ? [step.then, step.else ?? "next"]
        : (step.type === "human_approval" || step.type === "tool_call") && step.onReject ? [step.onReject] : [];
      for (const target of targets) {
        if (target === "end" || target === "next" || target === "fail") continue;
        const at = steps.findIndex((candidate) => candidate.id === target);
        if (at <= index) errors.push(`El paso «${step.id}» salta a «${target}», que no está más adelante en la misma secuencia.`);
      }
      if (step.type === "parallel") step.branches.forEach((branch) => checkSequence(branch.steps));
    });
  };
  checkSequence(definition.steps);
  if (errors.length) throw badRequest("invalid_workflow", "La definición del flujo no es válida.", { errors });
  return definition;
}

// --- Plantillas y expresiones ----------------------------------------------

export function getPath(scope: unknown, path: string): unknown {
  let current: unknown = scope;
  for (const part of path.split(".").map((p) => p.trim()).filter(Boolean)) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
    else if (typeof current === "object" && Object.hasOwn(current as object, part)) current = (current as Record<string, unknown>)[part];
    else return undefined;
  }
  return current;
}

const WHOLE = /^\{\{\s*([\w.]+)\s*\}\}$/;
const PART = /\{\{\s*([\w.]+)\s*\}\}/g;

/** {{ ruta }} sobre el scope. Una plantilla que es sólo {{ ruta }} devuelve el valor crudo. */
export function render(value: unknown, scope: unknown): unknown {
  if (typeof value === "string") {
    const whole = value.match(WHOLE);
    if (whole) return getPath(scope, whole[1]!);
    return value.replace(PART, (_m, path: string) => {
      const found = getPath(scope, path);
      if (found === undefined || found === null) return "";
      return typeof found === "object" ? JSON.stringify(found) : String(found);
    });
  }
  if (Array.isArray(value)) return value.map((item) => render(item, scope));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, render(item, scope)]));
  }
  return value;
}

export function evaluate(condition: Condition, scope: unknown): boolean {
  if ("all" in condition) return condition.all.every((item) => evaluate(item, scope));
  if ("any" in condition) return condition.any.some((item) => evaluate(item, scope));
  if ("not" in condition) return !evaluate(condition.not, scope);
  const actual = getPath(scope, condition.path);
  const expected = render(condition.value, scope);
  switch (condition.op) {
    case "eq": return JSON.stringify(actual) === JSON.stringify(expected);
    case "neq": return JSON.stringify(actual) !== JSON.stringify(expected);
    case "gt": return Number(actual) > Number(expected);
    case "gte": return Number(actual) >= Number(expected);
    case "lt": return Number(actual) < Number(expected);
    case "lte": return Number(actual) <= Number(expected);
    case "in": return Array.isArray(expected) && expected.some((item) => JSON.stringify(item) === JSON.stringify(actual));
    case "contains":
      if (Array.isArray(actual)) return actual.some((item) => JSON.stringify(item) === JSON.stringify(expected));
      return typeof actual === "string" && actual.toLowerCase().includes(String(expected).toLowerCase());
    case "exists": return actual !== undefined && actual !== null;
    case "empty": return actual === undefined || actual === null || actual === "" || (Array.isArray(actual) && !actual.length);
    case "matches":
      try {
        return typeof actual === "string" && new RegExp(String(expected), "i").test(actual);
      } catch {
        return false;
      }
  }
}
