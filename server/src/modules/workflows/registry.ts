import { json, type Queryable } from "../../lib/db.ts";
import { notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Principal } from "../../lib/principal.ts";
import { parseDefinition, type WorkflowDefinition } from "./schema.ts";

const templates = new Map<string, WorkflowDefinition & { version: number }>();

/**
 * Registra una plantilla de flujo (código, versionada). Las organizaciones y salas la
 * personalizan guardando versiones propias; la plantilla nunca se modifica.
 */
export function registerWorkflowTemplate(definition: WorkflowDefinition): WorkflowDefinition {
  const parsed = parseDefinition(definition);
  if (templates.has(parsed.key)) throw new Error(`La plantilla de flujo ${parsed.key} ya existe.`);
  templates.set(parsed.key, { ...parsed, version: parsed.version ?? 1 });
  return parsed;
}

export const getWorkflowTemplate = (key: string) => templates.get(key);
export const listWorkflowTemplates = () => [...templates.values()];

export type DefinitionSource = "template" | "org" | "room";

export interface EffectiveDefinition {
  key: string;
  definition: WorkflowDefinition;
  version: number;
  source: DefinitionSource;
  templateVersion: number | null;
  updatedAt: string | null;
}

interface DefinitionRow {
  workflow_key: string;
  room_id: string | null;
  version: number;
  definition: WorkflowDefinition;
  base_template_version: number | null;
  created_at: Date;
}

/** Última versión activa por clave y alcance (sala u organización). */
async function latestRows(q: Queryable, orgId: string, roomId: string | null, key?: string): Promise<DefinitionRow[]> {
  return q.query<DefinitionRow>(
    `SELECT DISTINCT ON (workflow_key, room_id) workflow_key, room_id, version, definition, base_template_version, created_at
       FROM workflow_definition
      WHERE org_id = $1 AND active AND (room_id IS NULL OR room_id = $2) AND ($3::text IS NULL OR workflow_key = $3)
      ORDER BY workflow_key, room_id, version DESC`,
    [orgId, roomId, key ?? null]
  );
}

function pick(key: string, rows: DefinitionRow[], roomId: string | null): EffectiveDefinition | undefined {
  const template = templates.get(key);
  const room = roomId ? rows.find((row) => row.workflow_key === key && row.room_id === roomId) : undefined;
  const org = rows.find((row) => row.workflow_key === key && row.room_id === null);
  const chosen = room ?? org;
  if (chosen) {
    return {
      key,
      definition: chosen.definition,
      version: chosen.version,
      source: room ? "room" : "org",
      templateVersion: chosen.base_template_version,
      updatedAt: new Date(chosen.created_at).toISOString()
    };
  }
  if (!template) return undefined;
  return { key, definition: template, version: template.version, source: "template", templateVersion: template.version, updatedAt: null };
}

/** Plantilla -> personalización de la organización -> personalización de la sala. */
export async function effectiveDefinition(q: Queryable, orgId: string, roomId: string | null, key: string): Promise<EffectiveDefinition> {
  const found = pick(key, await latestRows(q, orgId, roomId, key), roomId);
  if (!found) throw notFound("No encontramos ese flujo de trabajo.");
  return found;
}

export async function listEffectiveDefinitions(q: Queryable, orgId: string, roomId: string | null): Promise<EffectiveDefinition[]> {
  const rows = await latestRows(q, orgId, roomId);
  const keys = new Set([...templates.keys(), ...rows.map((row) => row.workflow_key)]);
  return [...keys].sort().flatMap((key) => {
    const found = pick(key, rows, roomId);
    return found ? [found] : [];
  });
}

export async function saveDefinition(
  q: Queryable,
  input: { orgId: string; roomId: string | null; definition: WorkflowDefinition; by: Principal }
): Promise<number> {
  const [row] = await q.query<{ version: number }>(
    `SELECT coalesce(max(version), 0) + 1 AS version FROM workflow_definition
      WHERE org_id = $1 AND workflow_key = $2 AND room_id IS NOT DISTINCT FROM $3`,
    [input.orgId, input.definition.key, input.roomId]
  );
  const version = row!.version;
  const template = templates.get(input.definition.key);
  await q.query(
    `INSERT INTO workflow_definition (id, org_id, room_id, workflow_key, version, definition, base_template_version, created_by_type, created_by_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
    [newId(), input.orgId, input.roomId, input.definition.key, version, json({ ...input.definition, version }),
      template?.version ?? null, input.by.type, input.by.id]
  );
  return version;
}

/** Desactiva las personalizaciones de un alcance: vuelve a heredar de la capa anterior. */
export async function resetDefinition(q: Queryable, orgId: string, roomId: string | null, key: string): Promise<void> {
  await q.query(
    "UPDATE workflow_definition SET active = false WHERE org_id = $1 AND workflow_key = $2 AND room_id IS NOT DISTINCT FROM $3",
    [orgId, key, roomId]
  );
}
