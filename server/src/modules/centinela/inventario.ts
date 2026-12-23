import type { Queryable } from "../../lib/db.ts";
import { CONNECTOR_CATALOG } from "../vault/connectors.ts";
import { capabilitiesFor } from "../permissions/capabilities.ts";
import { defaultEnabled, defaultRequiresApproval, listTools, type ToolDefinition } from "../tools/registry.ts";
import { sanitizar } from "./sanitize.ts";
import { CATALOGO_CAUSAS, type Causa } from "./causas.ts";

/**
 * Inventario completo de solo lectura para el centinela: herramientas, credenciales
 * (sólo metadatos), conectores, salas, agentes/personas, tareas/proyectos y avisos.
 * Nunca lee `vault_secret.ciphertext` ni el valor de ninguna clave.
 */

export interface ToolInfo {
  id: string;
  name: string;
  category: string;
  risk: ToolDefinition<any>["risk"];
  capabilities: string[];
  sensitive: boolean;
  defaultEnabled: boolean;
  defaultRequiresApproval: boolean;
  /** Nombres de secretos que puede leer; "room-config" o "registry" si los resuelve aparte. */
  secrets: string[] | "room-config" | "registry" | null;
}

export interface RoomToolState {
  toolId: string;
  enabled: boolean;
  requiresApproval: boolean;
  config: Record<string, unknown>;
  configured: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  slug: string;
  role: string;
  archived: boolean;
  roomRole: string;
  toolIds: string[];
  tools: string[];
  capabilities: string[];
}

export interface HumanInfo {
  id: string;
  name: string;
  email: string;
  roomRole: string;
  orgRole: string;
}

export interface RoomInfo {
  id: string;
  name: string;
  slug: string;
  kind: string;
  archived: boolean;
  /** Referencias de repo detectadas en la configuración de herramientas de la sala. */
  repoRefs: string[];
  hasRepo: boolean;
  githubSimulated: boolean;
  tools: Record<string, RoomToolState>;
  agents: AgentInfo[];
  humans: HumanInfo[];
}

export interface SecretMeta {
  name: string;
  type: string;
  description: string;
  exists: true;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  usedByTools: string[];
  connectorId: string | null;
  enabledInRooms: string[];
  assignedToAgents: string[];
  /** Existe pero ninguna herramienta habilitada en una sala la usa todavía. */
  unassigned: boolean;
}

export interface ConnectorInfo {
  id: string;
  name: string;
  group: string;
  status: "conectado" | "parcial" | "sin-conectar" | "deshabilitado";
  fields: Array<{ name: string; label: string; saved: boolean }>;
  missing: string[];
  /** Hay al menos una herramienta registrada que usa sus credenciales. */
  implemented: boolean;
  tools: string[];
}

export interface TaskInfo {
  id: string;
  projectId: string;
  roomId: string;
  title: string;
  stem: string;
  status: string;
  skill: string | null;
  ownerType: string | null;
  ownerId: string | null;
  blockKind: string | null;
  blockReason: string;
  idleTurns: number;
  details: string;
  sequence: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInfo {
  id: string;
  roomId: string;
  title: string;
  status: string;
  coordinatorType: string;
  coordinatorId: string;
  ejemplo: boolean;
}

export interface AlertInfo {
  id: string;
  roomId: string;
  kind: string;
  severity: string;
  taskId: string | null;
  projectId: string | null;
  agentId: string | null;
  title: string;
  reason: string;
  needed: string;
  means: string | null;
  dedupeKey: string;
  fingerprint: string | null;
  occurrences: number;
  cause: string | null;
  state: string;
  assignedTo: string | null;
  humanRequest: unknown;
  createdAt: string;
  lastSeenAt: string | null;
  notifiedAt: string | null;
  remindedAt: string | null;
}

export interface Inventory {
  orgId: string;
  generatedAt: string;
  tools: ToolInfo[];
  secrets: SecretMeta[];
  connectors: ConnectorInfo[];
  rooms: RoomInfo[];
  tasks: TaskInfo[];
  projects: ProjectInfo[];
  alerts: AlertInfo[];
  sshHosts: Array<{ id: string; address: string; username: string; secretName: string; enabled: boolean }>;
  causes: typeof CATALOGO_CAUSAS;
  // Índices para el clasificador
  toolById: Map<string, ToolInfo>;
  roomById: Map<string, RoomInfo>;
  taskById: Map<string, TaskInfo>;
  projectById: Map<string, ProjectInfo>;
  secretByName: Map<string, SecretMeta>;
  connectorById: Map<string, ConnectorInfo>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const isSensitive = (tool: Pick<ToolInfo, "capabilities">) =>
  tool.capabilities.some((cap) => /^(deploy\.production|ads\.publish|billing\.manage|email\.send|code\.merge)$/.test(cap));

export function toolInfo(tool: ToolDefinition<any>): ToolInfo {
  const capabilities = capabilitiesFor(tool);
  const secrets = tool.secrets === undefined ? null
    : typeof tool.secrets === "string" ? tool.secrets : [...tool.secrets];
  return {
    id: tool.id, name: tool.name, category: tool.category, risk: tool.risk, capabilities,
    sensitive: isSensitive({ capabilities }),
    defaultEnabled: defaultEnabled(tool), defaultRequiresApproval: defaultRequiresApproval(tool),
    secrets
  };
}

/** Nombres de secretos que usa una herramienta (lista explícita; "room-config"/"registry" no enumeran). */
export function toolSecretNames(tool: ToolInfo): string[] {
  return Array.isArray(tool.secrets) ? tool.secrets : [];
}

export const TIPO_POR_PREFIJO: Record<string, string> = {
  github: "token", git: "token", n8n: "credencial n8n", deploy: "credencial deploy", ssh: "clave SSH",
  openai_ads: "API key OpenAI Ads", meta: "credencial Meta Ads", google_ads: "credencial Google Ads",
  ga4: "credencial GA4", typeform: "secreto de webhook", whatsapp: "credencial WhatsApp",
  retell: "credencial Retell", mailing: "credencial de correo", odoo: "credencial Odoo",
  gtm: "credencial GTM", deepgram_api_key: "API key", elevenlabs_api_key: "API key",
  cartesia_api_key: "API key", openai_api_key: "API key", stripe: "API key"
};

function tipoDe(nombre: string): string {
  if (TIPO_POR_PREFIJO[nombre]) return TIPO_POR_PREFIJO[nombre]!;
  const prefix = nombre.split(".")[0] ?? nombre;
  return TIPO_POR_PREFIJO[prefix] ?? "credencial";
}

/** Construye el inventario completo de la organización, sin secretos. */
export async function buildInventory(q: Queryable, orgId: string): Promise<Inventory> {
  const tools = listTools().map(toolInfo);
  const toolById = new Map(tools.map((tool) => [tool.id, tool]));

  // --- Salas, miembros y configuración de herramientas ---
  const roomRows = await q.query<{ id: string; name: string; slug: string; kind: string; archived_at: Date | null }>(
    "SELECT id, name, slug, kind, archived_at FROM room WHERE org_id = $1 ORDER BY created_at", [orgId]);
  const membershipRows = await q.query<{
    room_id: string; principal_type: "human" | "agent"; principal_id: string; role: string;
  }>("SELECT m.room_id, m.principal_type, m.principal_id, m.role FROM room_membership m JOIN room r ON r.id = m.room_id WHERE r.org_id = $1", [orgId]);
  const agentRows = await q.query<{
    id: string; name: string; slug: string; role: string; archived_at: Date | null;
    template_key: string | null; profile: unknown; overrides: unknown; room_id: string | null; room_name: string | null;
  }>(
    `SELECT a.id, a.name, a.slug, a.role, a.archived_at, p.template_key, p.config AS profile, rac.overrides,
            rac.room_id, r.name AS room_name
       FROM agent a
       LEFT JOIN agent_profile p ON p.agent_id = a.id
       LEFT JOIN room_agent_config rac ON rac.agent_id = a.id
       LEFT JOIN room r ON r.id = rac.room_id AND r.org_id = a.org_id
      WHERE a.org_id = $1`, [orgId]);
  const humanRows = await q.query<{ id: string; name: string; email: string; org_role: string }>(
    "SELECT id, name, email, org_role FROM app_user WHERE org_id = $1 AND disabled_at IS NULL", [orgId]);
  const settingRows = await q.query<{
    room_id: string; tool_id: string; enabled: boolean | null; requires_approval: boolean | null; config: unknown;
  }>(
    `SELECT s.room_id, s.tool_id, s.enabled, s.requires_approval, s.config
       FROM room_tool_setting s JOIN room r ON r.id = s.room_id WHERE r.org_id = $1`, [orgId]);

  const agentsByRoom = new Map<string, AgentInfo[]>();
  const humansByRoom = new Map<string, HumanInfo[]>();
  const settingsByRoom = new Map<string, Record<string, RoomToolState>>();
  for (const row of settingRows) {
    const map = settingsByRoom.get(row.room_id) ?? {};
    const tool = toolById.get(row.tool_id);
    map[row.tool_id] = {
      toolId: row.tool_id,
      enabled: row.enabled ?? (tool ? tool.defaultEnabled : false),
      requiresApproval: row.requires_approval ?? (tool ? tool.defaultRequiresApproval : true),
      config: sanitizar(asRecord(row.config)),
      configured: true
    };
    settingsByRoom.set(row.room_id, map);
  }

  const rooms: RoomInfo[] = roomRows.map((row) => {
    const settings = settingsByRoom.get(row.id) ?? {};
    const repoRefs: string[] = [];
    let githubSimulated = false;
    for (const state of Object.values(settings)) {
      if (!state.enabled) continue;
      const cfg = state.config;
      if (typeof cfg.localRoot === "string" && cfg.localRoot.trim()) repoRefs.push(`localRoot:${cfg.localRoot.trim()}`);
      if (Array.isArray(cfg.allowedRepos)) {
        for (const repo of cfg.allowedRepos) if (typeof repo === "string" && repo.trim()) repoRefs.push(`allowedRepos:${repo.trim()}`);
      }
      if (typeof cfg.repo === "string" && cfg.repo.trim()) repoRefs.push(`repo:${cfg.repo.trim()}`);
      if (state.toolId.startsWith("github.") && cfg.mode !== "live") githubSimulated = true;
    }
    return {
      id: row.id, name: row.name, slug: row.slug, kind: row.kind, archived: Boolean(row.archived_at),
      repoRefs: [...new Set(repoRefs)], hasRepo: repoRefs.length > 0, githubSimulated,
      tools: settings, agents: [], humans: []
    };
  });
  const roomById = new Map(rooms.map((room) => [room.id, room]));

  const agentInfoById = new Map<string, AgentInfo>();
  for (const row of agentRows) {
    const profile = asRecord(row.profile);
    const overrides = asRecord(row.overrides);
    const toolIds = Array.isArray(overrides.toolIds) ? overrides.toolIds.map(String)
      : Array.isArray(profile.toolIds) ? profile.toolIds.map(String) : [];
    const effective = [...new Set(toolIds)];
    const info: AgentInfo = {
      id: row.id, name: row.name, slug: row.slug, role: row.role, archived: Boolean(row.archived_at),
      roomRole: "agent", toolIds: effective, tools: effective,
      capabilities: [...new Set(effective.flatMap((id) => toolById.get(id)?.capabilities ?? []))]
    };
    agentInfoById.set(row.id, info);
    if (row.room_id && overrides && Object.keys(overrides).length) {
      // La configuración de sala puede diferir del perfil; se modela por sala más abajo.
      agentInfoById.set(`${row.room_id}:${row.id}`, { ...info });
    }
  }
  for (const member of membershipRows) {
    const room = roomById.get(member.room_id);
    if (!room) continue;
    if (member.principal_type === "agent") {
      const base = agentInfoById.get(`${member.room_id}:${member.principal_id}`) ?? agentInfoById.get(member.principal_id);
      if (!base) continue;
      const overrideRow = agentRows.find((row) => row.id === member.principal_id);
      const overrides = asRecord(overrideRow?.overrides);
      const profile = asRecord(overrideRow?.profile);
      const roomToolIds = Array.isArray(overrides.toolIds) ? overrides.toolIds.map(String)
        : Array.isArray(profile.toolIds) ? profile.toolIds.map(String) : [];
      const effective = [...new Set(roomToolIds)];
      const info: AgentInfo = {
        ...base, roomRole: member.role, toolIds: effective, tools: effective,
        capabilities: [...new Set(effective.flatMap((id) => toolById.get(id)?.capabilities ?? []))]
      };
      room.agents.push(info);
      (agentsByRoom.get(room.id) ?? agentsByRoom.set(room.id, []).get(room.id)!).push(info);
      agentInfoById.set(`${room.id}:${info.id}`, info);
    } else {
      const human = humanRows.find((row) => row.id === member.principal_id);
      if (!human) continue;
      const info: HumanInfo = { id: human.id, name: human.name, email: human.email, roomRole: member.role, orgRole: human.org_role };
      room.humans.push(info);
      (humansByRoom.get(room.id) ?? humansByRoom.set(room.id, []).get(room.id)!).push(info);
    }
  }

  // --- Credenciales: sólo metadatos (nunca ciphertext) ---
  const secretRows = await q.query<{ name: string; description: string; created_at: Date; updated_at: Date; last_used_at: Date | null }>(
    "SELECT name, description, created_at, updated_at, last_used_at FROM vault_secret WHERE org_id = $1 ORDER BY name", [orgId]);
  const secretNames = new Set(secretRows.map((row) => row.name));
  const secretByName = new Map<string, SecretMeta>();
  for (const row of secretRows) {
    const usedByTools = tools.filter((tool) => toolSecretNames(tool).includes(row.name)).map((tool) => tool.id);
    const connectorDef = CONNECTOR_CATALOG.find((conn) => conn.fields.some((field) => field.name === row.name));
    const enabledInRooms: string[] = [];
    const assignedToAgents: string[] = [];
    for (const room of rooms) {
      const usesInRoom = usedByTools.some((toolId) => room.tools[toolId]?.enabled);
      if (usesInRoom) enabledInRooms.push(room.id);
      for (const agent of room.agents) {
        if (usedByTools.some((toolId) => agent.toolIds.includes(toolId))) assignedToAgents.push(`${room.id}:${agent.id}`);
      }
    }
    secretByName.set(row.name, {
      name: row.name, type: tipoDe(row.name), description: sanitizar(row.description), exists: true,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
      lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
      usedByTools, connectorId: connectorDef?.id ?? null, enabledInRooms,
      assignedToAgents: [...new Set(assignedToAgents)], unassigned: enabledInRooms.length === 0
    });
  }

  // --- Conectores ---
  const customConnectors = await q.query<{
    id: string; name: string; group: string; summary: string | null; enabled: boolean;
    fields: Array<{ name: string; label: string }>;
  }>("SELECT id, name, \"group\", summary, enabled, fields FROM app_connector WHERE org_id = $1 ORDER BY name", [orgId]);
  const connectorDefs: Array<{ id: string; name: string; group: string; enabled: boolean; fields: Array<{ name: string; label: string }> }> = [
    ...CONNECTOR_CATALOG.map((conn) => ({ id: conn.id, name: conn.name, group: conn.group, enabled: true, fields: conn.fields })),
    ...customConnectors.map((conn) => ({ id: conn.id, name: conn.name, group: conn.group, enabled: conn.enabled, fields: conn.fields ?? [] }))
  ];
  const connectors: ConnectorInfo[] = connectorDefs.map((conn) => {
    const fields = conn.fields.map((field) => ({ name: field.name, label: field.label, saved: secretNames.has(field.name) }));
    const missing = fields.filter((field) => !field.saved).map((field) => field.name);
    const saved = fields.length - missing.length;
    const relatedTools = tools.filter((tool) => {
      const prefix = tool.id.split(".")[0] ?? "";
      if (prefix === conn.id.replace(/-/g, "_")) return true;
      return toolSecretNames(tool).some((name) => conn.fields.some((field) => field.name === name));
    });
    const status: ConnectorInfo["status"] = !conn.enabled ? "deshabilitado"
      : missing.length === 0 ? "conectado" : saved > 0 ? "parcial" : "sin-conectar";
    return {
      id: conn.id, name: conn.name, group: conn.group, status, fields, missing,
      implemented: relatedTools.length > 0, tools: relatedTools.map((tool) => tool.id)
    };
  });
  const connectorById = new Map(connectors.map((conn) => [conn.id, conn]));

  // --- Tareas y proyectos ---
  const projectRows = await q.query<{
    id: string; room_id: string; title: string; status: string; coordinator_type: string; coordinator_id: string;
  }>("SELECT id, room_id, title, status, coordinator_type, coordinator_id FROM desk_project WHERE org_id = $1", [orgId]);
  const projects: ProjectInfo[] = projectRows.map((row) => ({
    id: row.id, roomId: row.room_id, title: sanitizar(row.title), status: row.status,
    coordinatorType: row.coordinator_type, coordinatorId: row.coordinator_id,
    ejemplo: /\bT-\d+\b|\b(?:ejemplo|prueba|demo|sandbox)\b/i.test(row.title)
  }));
  const projectById = new Map(projects.map((project) => [project.id, project]));

  const taskRows = await q.query<{
    id: string; project_id: string; room_id: string; title: string; stem: string; status: string;
    skill: string | null; owner_type: string | null; owner_id: string | null; block_kind: string | null;
    block_reason: string | null; idle_turns: number; details: string | null; sequence: number; updated_at: Date; created_at: Date;
  }>(
    `SELECT t.id, t.project_id, t.room_id, t.title, t.stem, t.status, t.skill, t.owner_type, t.owner_id,
            t.block_kind, t.block_reason, t.idle_turns, t.details, t.sequence, t.updated_at, t.created_at
       FROM desk_task t JOIN room r ON r.id = t.room_id WHERE r.org_id = $1`, [orgId]);
  const tasks: TaskInfo[] = taskRows.map((row) => ({
    id: row.id, projectId: row.project_id, roomId: row.room_id, title: sanitizar(row.title), stem: row.stem,
    status: row.status, skill: row.skill, ownerType: row.owner_type, ownerId: row.owner_id,
    blockKind: row.block_kind, blockReason: sanitizar(row.block_reason ?? ""), idleTurns: row.idle_turns,
    details: sanitizar(row.details ?? ""), sequence: row.sequence, createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  }));
  const taskById = new Map(tasks.map((task) => [task.id, task]));

  // --- Avisos abiertos ---
  const alertRows = await q.query<{
    id: string; room_id: string; kind: string; severity: string; task_id: string | null; project_id: string | null;
    agent_id: string | null; title: string; reason: string; needed: string; means: string | null;
    dedupe_key: string; fingerprint: string | null; occurrences: number; cause: string | null; state: string;
    assigned_to: string | null; human_request: unknown; created_at: Date; last_seen_at: Date | null;
    notified_at: Date | null; reminded_at: Date | null;
  }>(
    `SELECT a.id, a.room_id, a.kind, a.severity, a.task_id, a.project_id, a.agent_id, a.title, a.reason, a.needed,
            a.means, a.dedupe_key, a.fingerprint, a.occurrences, a.cause, a.state, a.assigned_to, a.human_request,
            a.created_at, a.last_seen_at, a.notified_at, a.reminded_at
       FROM alert a JOIN room r ON r.id = a.room_id
      WHERE a.org_id = $1 AND a.status = 'open' AND r.archived_at IS NULL
      ORDER BY a.created_at ASC LIMIT 200`, [orgId]);
  const alerts: AlertInfo[] = alertRows.map((row) => ({
    id: row.id, roomId: row.room_id, kind: row.kind, severity: row.severity, taskId: row.task_id,
    projectId: row.project_id, agentId: row.agent_id, title: sanitizar(row.title), reason: sanitizar(row.reason),
    needed: sanitizar(row.needed), means: row.means, dedupeKey: row.dedupe_key, fingerprint: row.fingerprint,
    occurrences: row.occurrences, cause: row.cause, state: row.state, assignedTo: row.assigned_to,
    humanRequest: row.human_request, createdAt: new Date(row.created_at).toISOString(),
    lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
    notifiedAt: row.notified_at ? new Date(row.notified_at).toISOString() : null,
    remindedAt: row.reminded_at ? new Date(row.reminded_at).toISOString() : null
  }));

  // --- Hosts SSH registrados ---
  let sshHosts: Inventory["sshHosts"] = [];
  try {
    const rows = await q.query<{ id: string; address: string; username: string; secret_name: string; enabled: boolean }>(
      "SELECT id, address, username, secret_name, enabled FROM ssh_host WHERE org_id = $1", [orgId]);
    sshHosts = rows.map((row) => ({ id: row.id, address: row.address, username: row.username, secretName: row.secret_name, enabled: row.enabled }));
  } catch {
    sshHosts = [];
  }

  return {
    orgId, generatedAt: new Date().toISOString(), tools, secrets: [...secretByName.values()], connectors,
    rooms, tasks, projects, alerts, sshHosts, causes: CATALOGO_CAUSAS,
    toolById, roomById, taskById, projectById, secretByName, connectorById
  };
}

export type { Causa };
