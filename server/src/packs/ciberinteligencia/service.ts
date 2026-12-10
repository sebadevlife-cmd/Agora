import { createHash } from "node:crypto";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { loadAgentConfigs } from "../../modules/agents/config.ts";
import { listTools } from "../../modules/tools/registry.ts";
import { settingsFor, toRoomTool } from "../../modules/tools/service.ts";

const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
};

const sha = (value: unknown): string => createHash("sha256").update(stable(value)).digest("hex");

export interface SnapshotTool {
  id: string;
  name: string;
  risk: string;
  enabled: boolean;
  requiresApproval: boolean;
}

export interface SnapshotAgent {
  id: string;
  name: string;
  role: string;
  toolIds: string[];
}

export interface SnapshotMember {
  id: string;
  type: "human" | "agent";
  name: string;
  role: string;
}

export interface PermissionsSnapshot {
  version: 1;
  room: { id: string; name: string; slug: string };
  tools: SnapshotTool[];
  agents: SnapshotAgent[];
  members: SnapshotMember[];
}

export interface Baseline {
  snapshot: PermissionsSnapshot;
  fingerprint: string;
  approvedAt: string;
}

/** Retrato de permisos efectivos de una sala. No valida acceso: lo hacen los llamadores. */
export async function snapshotRoom(q: Queryable, roomId: string, defaultModel = "auto"): Promise<PermissionsSnapshot> {
  const [room] = await q.query<{ id: string; name: string; slug: string }>("SELECT id, name, slug FROM room WHERE id = $1", [roomId]);
  if (!room) throw notFound("No encontramos la sala a vigilar.");
  const settings = await settingsFor(q, roomId);
  const tools = listTools()
    .map((tool) => {
      const effective = toRoomTool(tool, settings.get(tool.id));
      return { id: effective.id, name: effective.name, risk: effective.risk, enabled: effective.enabled, requiresApproval: effective.requiresApproval };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const memberRows = await q.query<{ principal_type: "human" | "agent"; principal_id: string; role: string; name: string; extra: string | null }>(
    `SELECT m.principal_type, m.principal_id, m.role,
            CASE WHEN m.principal_type = 'human' THEN u.name ELSE a.name END AS name,
            CASE WHEN m.principal_type = 'agent' THEN a.role ELSE u.email END AS extra
       FROM room_membership m
       LEFT JOIN app_user u ON m.principal_type = 'human' AND u.id = m.principal_id
       LEFT JOIN agent a ON m.principal_type = 'agent' AND a.id = m.principal_id
      WHERE m.room_id = $1`,
    [roomId]
  );
  const memberIds = memberRows.filter((row) => row.principal_type === "agent").map((row) => row.principal_id);
  const configs = await loadAgentConfigs(q, (await q.query<{ org_id: string }>("SELECT org_id FROM room WHERE id = $1", [roomId]))[0]!.org_id, roomId, memberIds, defaultModel);
  const agents = memberRows
    .filter((row) => row.principal_type === "agent")
    .map((row) => ({
      id: row.principal_id,
      name: row.name,
      role: row.extra ?? "",
      toolIds: [...(configs.get(row.principal_id)?.config.toolIds ?? [])].sort()
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const members = memberRows
    .map((row) => ({ id: row.principal_id, type: row.principal_type, name: row.name, role: row.role }))
    .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
  return { version: 1, room: { id: room.id, name: room.name, slug: room.slug }, tools, agents, members };
}

export const fingerprintOf = (snapshot: PermissionsSnapshot): string =>
  sha({ room: snapshot.room.id, tools: snapshot.tools, agents: snapshot.agents, members: snapshot.members });

export interface Difference {
  assetKind: "herramienta" | "agente" | "miembro";
  assetId: string;
  assetName: string;
  field: string;
  before: unknown;
  after: unknown;
  direction: "expanded" | "reduced" | "changed";
}

/** Diferencias exactas entre la configuración aprobada y la actual. */
export function diffSnapshots(before: PermissionsSnapshot, after: PermissionsSnapshot): Difference[] {
  const differences: Difference[] = [];
  const oldTools = new Map(before.tools.map((tool) => [tool.id, tool]));
  for (const tool of after.tools) {
    const old = oldTools.get(tool.id);
    if (!old) continue;
    if (old.enabled !== tool.enabled) {
      differences.push({
        assetKind: "herramienta", assetId: tool.id, assetName: tool.name, field: "enabled",
        before: old.enabled, after: tool.enabled, direction: tool.enabled ? "expanded" : "reduced"
      });
    }
    if (old.requiresApproval !== tool.requiresApproval) {
      differences.push({
        assetKind: "herramienta", assetId: tool.id, assetName: tool.name, field: "requiresApproval",
        before: old.requiresApproval, after: tool.requiresApproval,
        direction: tool.requiresApproval ? "reduced" : "expanded"
      });
    }
  }
  const oldAgents = new Map(before.agents.map((agent) => [agent.id, agent]));
  for (const agent of after.agents) {
    const old = oldAgents.get(agent.id);
    if (!old) continue;
    const added = agent.toolIds.filter((id) => !old.toolIds.includes(id));
    const removed = old.toolIds.filter((id) => !agent.toolIds.includes(id));
    if (added.length || removed.length) {
      differences.push({
        assetKind: "agente", assetId: agent.id, assetName: agent.name, field: "toolIds",
        before: old.toolIds, after: agent.toolIds, direction: added.length ? "expanded" : "reduced"
      });
    }
  }
  const oldMembers = new Map(before.members.map((member) => [`${member.type}:${member.id}`, member]));
  for (const member of after.members) {
    const old = oldMembers.get(`${member.type}:${member.id}`);
    if (old && old.role !== member.role) {
      differences.push({
        assetKind: "miembro", assetId: member.id, assetName: member.name, field: "role",
        before: old.role, after: member.role, direction: "changed"
      });
    }
  }
  return differences;
}

export const describeDifference = (difference: Difference): string => {
  const value = (item: unknown) => (typeof item === "string" ? item : JSON.stringify(item));
  return `${difference.assetName} (${difference.assetId}): ${difference.field} ${value(difference.before)} → ${value(difference.after)}`;
};

export async function getBaseline(q: Queryable, roomId: string): Promise<Baseline | null> {
  const [row] = await q.query<{ snapshot: PermissionsSnapshot; fingerprint: string; approved_at: Date }>(
    "SELECT snapshot, fingerprint, approved_at FROM cti_baseline WHERE room_id = $1",
    [roomId]
  );
  return row ? { snapshot: row.snapshot, fingerprint: row.fingerprint, approvedAt: new Date(row.approved_at).toISOString() } : null;
}

export async function saveBaseline(q: Queryable, input: { orgId: string; roomId: string; snapshot: PermissionsSnapshot; by: Actor["principal"] }): Promise<Baseline> {
  const fingerprint = fingerprintOf(input.snapshot);
  const [row] = await q.query<{ approved_at: Date }>(
    `INSERT INTO cti_baseline (room_id, org_id, snapshot, fingerprint, approved_by_type, approved_by_id, approved_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, now())
     ON CONFLICT (room_id) DO UPDATE SET snapshot = EXCLUDED.snapshot, fingerprint = EXCLUDED.fingerprint,
       approved_by_type = EXCLUDED.approved_by_type, approved_by_id = EXCLUDED.approved_by_id, approved_at = now()
     RETURNING approved_at`,
    [input.roomId, input.orgId, json(input.snapshot), fingerprint, input.by.type, input.by.id]
  );
  return { snapshot: input.snapshot, fingerprint, approvedAt: new Date(row!.approved_at).toISOString() };
}

export interface MaskedSnapshot {
  masked: PermissionsSnapshot;
  aliases: Array<{ kind: "persona" | "agente"; alias: string }>;
  externalAllowed: boolean;
  digest: string;
}

/** Alias estables por hash. La correspondencia queda sólo en la base local. */
export async function maskSnapshot(q: Queryable, roomId: string, snapshot: PermissionsSnapshot): Promise<MaskedSnapshot> {
  const replacements: Array<{ original: string; alias: string; kind: "persona" | "agente" }> = [];
  for (const member of snapshot.members.filter((item) => item.type === "human")) {
    replacements.push({ original: member.name, alias: `PERSONA-${sha(member.id).slice(0, 8)}`, kind: "persona" });
    replacements.push({ original: member.id, alias: `PERSONA-${sha(member.id).slice(0, 8)}`, kind: "persona" });
  }
  for (const agent of snapshot.agents) {
    // El nombre del agente se conserva: la tarjeta tiene que decir quién quedó afectado.
    replacements.push({ original: agent.id, alias: `AGENTE-${sha(agent.id).slice(0, 8)}`, kind: "agente" });
  }
  const unique = [...new Map(replacements.filter((item) => item.original.length >= 3).map((item) => [`${item.kind}:${item.original}`, item])).values()]
    .sort((a, b) => b.original.length - a.original.length);
  let maskedText = JSON.stringify(snapshot);
  for (const item of unique) maskedText = maskedText.split(JSON.stringify(item.original).slice(1, -1)).join(item.alias);
  const masked = JSON.parse(maskedText) as PermissionsSnapshot;
  for (const item of unique) {
    await q.query(
      `INSERT INTO cti_alias (room_id, kind, original_hash, original, alias) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (room_id, kind, original_hash) DO UPDATE SET alias = EXCLUDED.alias`,
      [roomId, item.kind, sha(item.original), item.original, item.alias]
    );
  }
  const leftovers = unique.filter((item) => maskedText.includes(JSON.stringify(item.original)));
  if (leftovers.length) throw forbidden("El opacado no pudo quitar todos los identificadores: se bloquea la salida externa.");
  return {
    masked,
    aliases: [...new Map(unique.map((item) => [item.alias, { kind: item.kind, alias: item.alias }])).values()],
    externalAllowed: true,
    digest: sha(masked)
  };
}

const fold = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export interface CorrelationInput {
  targetRoomId: string;
  differences: Difference[];
  masked: PermissionsSnapshot;
  externalAllowed: boolean;
  aviso?: string;
  activos?: string[];
  periodoDias?: number;
}

export interface Correlation {
  applicable: boolean;
  reason: string;
  asset?: { kind: string; id: string; name: string };
  affectedAgents: string[];
  fact: string;
  inference: string;
  assumption: string;
  control: string;
  impact: string;
  confidence: number;
  confidenceBasis: string;
  missingCheck: string;
  observedExecutions: number;
  periodDays: number;
  proposedOwner: string;
  recommendation: string;
  advisory: { provided: boolean; matched: boolean; matchedAssets: string[]; compared: string[] };
  severity: "alto" | "medio" | "bajo";
}

export async function correlateCti(q: Queryable, input: CorrelationInput): Promise<Correlation> {
  if (!input.externalAllowed) throw forbidden("El opacado falló: no se envía nada a un modelo o buscador externo.");
  const periodDays = input.periodoDias ?? 30;
  const inventory = [
    input.masked.room.name,
    ...input.masked.tools.filter((tool) => tool.enabled).map((tool) => tool.name),
    ...input.masked.agents.map((agent) => agent.name),
    ...(input.activos ?? [])
  ].filter((item) => item.trim().length >= 3);
  const advisoryText = fold(input.aviso ?? "");
  const matchedAssets = advisoryText
    ? inventory.filter((asset) => fold(asset).length >= 4 && advisoryText.includes(fold(asset)))
    : [];
  const advisory = { provided: Boolean(input.aviso?.trim()), matched: matchedAssets.length > 0, matchedAssets: [...new Set(matchedAssets)].slice(0, 5), compared: [...new Set(inventory)].slice(0, 20) };

  const focus = input.differences.find((item) => item.direction === "expanded") ?? input.differences[0];
  if (!focus) {
    const reason = advisory.provided && !advisory.matched
      ? "El aviso no coincide con ningún activo inventariado: comparación registrada sin interrumpir al equipo."
      : advisory.provided
        ? "El aviso menciona un activo inventariado, pero no hay un cambio de permisos que justifique una medida hoy."
        : "No hay diferencias contra la configuración aprobada.";
    return {
      applicable: false, reason, affectedAgents: [], fact: reason, inference: "Sin cambio verificado no corresponde medida preventiva.",
      assumption: "", control: "", impact: "", confidence: 0.9, confidenceBasis: "Comparación directa contra la línea base aprobada.",
      missingCheck: "", observedExecutions: 0, periodDays, proposedOwner: "", recommendation: "No abrir una revisión.",
      advisory, severity: "bajo"
    };
  }

  const tool = input.masked.tools.find((item) => item.id === focus.assetId);
  const operational = /(server|restart|deploy|ops\.|maintenance|mantenimiento)/i.test(focus.assetId) || /mantenimiento|servidor/i.test(focus.assetName);
  const approvalAfter = tool?.requiresApproval ?? false;
  const affectedAgents = input.masked.agents.filter((agent) => agent.toolIds.includes(focus.assetId)).map((agent) => agent.name);
  const severity: Correlation["severity"] = focus.direction === "expanded" ? (operational && !approvalAfter ? "alto" : "medio") : "bajo";
  const changedIds = [...new Set(input.differences.filter((item) => item.assetKind === "herramienta").map((item) => item.assetId))];
  const [usage] = changedIds.length
    ? await q.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM tool_audit
        WHERE room_id = $1 AND tool_id = ANY($2::text[]) AND status IN ('ok', 'pending_approval')
          AND created_at > now() - make_interval(days => $3)`,
      [input.targetRoomId, changedIds, periodDays]
    )
    : [{ count: 0 }];

  return {
    applicable: focus.direction === "expanded" || severity !== "bajo",
    reason: focus.direction === "expanded" ? "Un permiso se amplió fuera del rol previsto." : "La configuración cambió respecto de la línea base.",
    asset: { kind: focus.assetKind, id: focus.assetId, name: focus.assetName },
    affectedAgents,
    fact: `La configuración actual de ${input.masked.room.name} incluye «${focus.assetName}» con ${focus.field} ${JSON.stringify(focus.before)} → ${JSON.stringify(focus.after)}. La revisión aprobada lo tenía en ${JSON.stringify(focus.before)}.${affectedAgents.length ? ` Agente(s) afectado(s): ${affectedAgents.join(", ")}.` : ""}`,
    inference: operational
      ? "El agente podría solicitar una operación de mantenimiento; la aprobación humana sigue siendo la barrera."
      : "El agente podría ejecutar una operación que su rol previsto no cubría.",
    assumption: operational
      ? "[SUPUESTO A VALIDAR]: falta comprobar si la identidad del conector tiene privilegios efectivos en el servidor."
      : "[SUPUESTO A VALIDAR]: falta comprobar el alcance efectivo del permiso en el sistema de destino.",
    control: approvalAfter
      ? "La aprobación humana de la herramienta sigue siendo barrera antes de ejecutar."
      : "No hay aprobación humana configurada para esa herramienta: el control efectivo es sólo el rol del agente.",
    impact: operational
      ? "Una aprobación equivocada podría interrumpir el servicio."
      : "El cambio amplía lo que el agente puede hacer sin una revisión previa.",
    confidence: approvalAfter ? 0.68 : 0.78,
    confidenceBasis: approvalAfter
      ? "Diferencia verificada; la barrera de aprobación reduce la probabilidad, no la elimina."
      : "Diferencia verificada y sin barrera de aprobación configurada.",
    missingCheck: operational
      ? "Comprobar en modo lectura los privilegios efectivos de la identidad del conector en el servidor."
      : "Revisar en modo lectura el alcance real del permiso y el historial de uso.",
    observedExecutions: usage?.count ?? 0,
    periodDays,
    proposedOwner: "Sofía revisa la asignación; Dani valida los privilegios efectivos en modo lectura.",
    recommendation: "Encargar a Sofía una revisión de la asignación y a Dani la comprobación de privilegios efectivos en modo lectura.",
    advisory,
    severity
  };
}

export const findingKeyOf = (targetRoomId: string, correlation: Correlation, differences: Difference[]): string =>
  sha({
    targetRoomId,
    asset: correlation.asset ?? null,
    changes: differences.map((item) => [item.assetId, item.field, item.before, item.after]),
    advisory: correlation.advisory.matched ? correlation.advisory.matchedAssets : []
  });

export function findingMarkdown(input: {
  roomName: string;
  focus: string;
  fact: string;
  inference: string;
  assumption: string;
  control: string;
  impact: string;
  confidence: number;
  missingCheck: string;
  observedExecutions: number;
  periodDays: number;
  recommendation: string;
  status: string;
  previousConclusion?: string;
}): string {
  return [
    `## Hallazgo CTI: ${input.focus} en ${input.roomName}`,
    `**Hecho verificado.** ${input.fact}`,
    `**Inferencia.** ${input.inference}`,
    input.assumption ? `**${input.assumption}**` : "",
    `**Control vigente.** ${input.control || "Sin control adicional."}`,
    `**Impacto potencial.** ${input.impact || "Sin impacto directo verificado."}`,
    `**Confianza.** ${Math.round(input.confidence * 100)} %. ${input.missingCheck ? `Falta: ${input.missingCheck}` : ""}`,
    `**Uso observado.** ${input.observedExecutions} ejecución(es) en ${input.periodDays} días. Una capacidad habilitada acredita exposición potencial, no uso.`,
    input.previousConclusion ? `**Conclusión anterior enlazada.** ${input.previousConclusion}` : "",
    `**Próxima revisión.** ${input.recommendation}`,
    `_Estado: ${input.status}._`
  ].filter(Boolean).join("\n\n");
}

export interface DecisionRow {
  id: string;
  org_id: string;
  room_id: string;
  target_room_id: string;
  finding_artifact_id: string | null;
  finding_key: string;
  title: string;
  scope: string;
  evidence: Array<{ label: string; ref: string }>;
  evidence_ref: string | null;
  owner: string;
  expected_effect: string;
  actions: Array<{ id: string; label: string }>;
  fingerprint: string;
  status: "pending" | "approved" | "evidence_requested" | "dismissed" | "stale";
  reason: string | null;
  card_message_id: string | null;
  decided_by_type: string | null;
  decided_by_id: string | null;
  decided_at: Date | null;
  created_at: Date;
}

export const toDecisionDto = (row: DecisionRow) => ({
  id: row.id,
  roomId: row.room_id,
  targetRoomId: row.target_room_id,
  findingArtifactId: row.finding_artifact_id,
  title: row.title,
  scope: row.scope,
  evidence: row.evidence,
  evidenceRef: row.evidence_ref,
  owner: row.owner,
  expectedEffect: row.expected_effect,
  actions: row.actions,
  fingerprint: row.fingerprint,
  status: row.status,
  reason: row.reason,
  cardMessageId: row.card_message_id,
  decidedBy: row.decided_by_type && row.decided_by_id ? { type: row.decided_by_type, id: row.decided_by_id } : null,
  decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
  createdAt: new Date(row.created_at).toISOString()
});

export async function listDecisions(q: Queryable, roomId: string, status?: DecisionRow["status"]) {
  const rows = await q.query<DecisionRow>(
    `SELECT * FROM cti_decision WHERE room_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC LIMIT 100`,
    [roomId, status ?? null]
  );
  return rows.map(toDecisionDto);
}

export async function createDecision(q: Queryable, input: {
  orgId: string;
  roomId: string;
  targetRoomId: string;
  findingArtifactId: string;
  findingKey: string;
  title: string;
  scope: string;
  evidence: Array<{ label: string; ref: string }>;
  evidenceRef: string | null;
  owner: string;
  expectedEffect: string;
  actions: Array<{ id: string; label: string }>;
  fingerprint: string;
}): Promise<{ decision: DecisionRow; created: boolean }> {
  const [existing] = await q.query<DecisionRow>(
    "SELECT * FROM cti_decision WHERE room_id = $1 AND finding_key = $2 AND fingerprint = $3",
    [input.roomId, input.findingKey, input.fingerprint]
  );
  if (existing) return { decision: existing, created: false };
  const [row] = await q.query<DecisionRow>(
    `INSERT INTO cti_decision (id, org_id, room_id, target_room_id, finding_artifact_id, finding_key, title, scope, evidence, evidence_ref,
                               owner, expected_effect, actions, fingerprint)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb, $14)
     ON CONFLICT (room_id, finding_key, fingerprint) DO NOTHING
     RETURNING *`,
    [newId(), input.orgId, input.roomId, input.targetRoomId, input.findingArtifactId, input.findingKey, input.title, input.scope,
      json(input.evidence), input.evidenceRef, input.owner, input.expectedEffect, json(input.actions), input.fingerprint]
  );
  if (row) return { decision: row, created: true };
  const [winner] = await q.query<DecisionRow>(
    "SELECT * FROM cti_decision WHERE room_id = $1 AND finding_key = $2 AND fingerprint = $3",
    [input.roomId, input.findingKey, input.fingerprint]
  );
  return { decision: winner!, created: false };
}

export async function attachCard(q: Queryable, decisionId: string, messageId: string): Promise<void> {
  await q.query("UPDATE cti_decision SET card_message_id = $2 WHERE id = $1", [decisionId, messageId]);
}

export async function decideCti(
  db: Db,
  actor: Actor,
  roomId: string,
  decisionId: string,
  decision: "approve" | "evidence" | "dismiss",
  reason = ""
) {
  const result = await db.tx(async (q) => {
    await requireRoomAccess(q, actor, roomId, "write");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona autorizada puede decidir una medida preventiva.");
    if (!isUuid(decisionId)) throw notFound("No encontramos esa decisión.");
    const [row] = await q.query<DecisionRow>("SELECT * FROM cti_decision WHERE id = $1 AND room_id = $2 FOR UPDATE", [decisionId, roomId]);
    if (!row) throw notFound("No encontramos esa decisión.");
    if (row.status !== "pending") throw conflict("decision_already_decided", "Esa decisión ya fue registrada.");
    if (decision === "dismiss" && !reason.trim()) throw conflict("reason_required", "Para descartar, dejá el motivo.");
    const snapshot = await snapshotRoom(q, row.target_room_id);
    if (fingerprintOf(snapshot) !== row.fingerprint) {
      await q.query("UPDATE cti_decision SET status = 'stale', reason = $2, decided_at = now() WHERE id = $1",
        [row.id, "La configuración cambió desde el análisis."]);
      return { stale: true as const };
    }
    const status = decision === "approve" ? "approved" : decision === "evidence" ? "evidence_requested" : "dismissed";
    const [updated] = await q.query<DecisionRow>(
      `UPDATE cti_decision SET status = $2, reason = $3, decided_by_type = $4, decided_by_id = $5, decided_at = now()
        WHERE id = $1 RETURNING *`,
      [row.id, status, reason.slice(0, 1000), actor.principal.type, actor.principal.id]
    );
    return { stale: false as const, dto: toDecisionDto(updated!) };
  });
  // El estado stale se confirma fuera de la transacción y recién después se corta la acción.
  if (result.stale) throw conflict("evidence_changed", "La configuración cambió desde el análisis. Revisá la evidencia actual antes de aprobar.");
  return result.dto;
}
