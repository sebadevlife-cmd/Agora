import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Db, type Queryable } from "../../lib/db.ts";
import { forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { toJobDto, type JobRow } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import {
  loadAgentConfig, loadAgentConfigs, mergeLayer, saveProfile, saveRoomOverrides, withKnowledgeIds,
  type AgentConfig, type ConfigLayer, type ConfigLayerInput, type ConfigSource, type ResolvedConfig
} from "./config.ts";
import { AgentEvents } from "./events.ts";

export const AGENT_TASK_JOB = "agent.task";

export interface AgentConfigDto extends AgentConfig {
  agentId: string;
  roomId: string | null;
  templateKey: string | null;
  /** Capa de la sala tal como está guardada (sólo los campos sobrescritos). */
  overrides: ConfigLayer;
  /** Capa de la organización (perfil del agente). */
  inherited: ConfigLayer;
  sources: Record<keyof AgentConfig, ConfigSource>;
  version: number;
}

const toConfigDto = (agentId: string, roomId: string | null, resolved: ResolvedConfig): AgentConfigDto => ({
  agentId,
  roomId,
  ...resolved.config,
  templateKey: resolved.templateKey,
  overrides: resolved.room,
  inherited: resolved.org,
  sources: resolved.sources,
  version: resolved.roomVersion
});

interface RoomAgentRow {
  id: string;
  slug: string;
  name: string;
  role: string;
  department: string | null;
  initials: string;
  avatar_color: string;
  member_role: "agent" | "viewer";
}

export async function roomAgents(q: Queryable, orgId: string, roomId: string): Promise<RoomAgentRow[]> {
  return q.query<RoomAgentRow>(
    `SELECT a.id, a.slug, a.name, a.role, a.department, a.initials, a.avatar_color, m.role AS member_role
       FROM room_membership m JOIN agent a ON a.id = m.principal_id AND a.org_id = $2
      WHERE m.room_id = $1 AND m.principal_type = 'agent' AND a.archived_at IS NULL
      ORDER BY m.created_at, a.name`,
    [roomId, orgId]
  );
}

async function requireRoomAgent(q: Queryable, actor: Actor, roomId: string, agentId: string) {
  const access = await requireRoomAccess(q, actor, roomId);
  if (!isUuid(agentId)) throw notFound("Ese agente no participa de la sala.");
  const agent = (await roomAgents(q, actor.orgId, access.room.id)).find((row) => row.id === agentId);
  if (!agent) throw notFound("Ese agente no participa de la sala.");
  return { ...access, agent };
}

/** Configurar agentes de la sala: persona con rol owner o editor. */
function requireConfigurer(actor: Actor, role: string) {
  if (actor.principal.type !== "human" || (role !== "owner" && role !== "editor")) {
    throw forbidden("Sólo quienes editan la sala pueden configurar a sus agentes.");
  }
}

export async function listRoomAgents(runtime: Runtime, actor: Actor, roomId: string) {
  const { db, env } = runtime;
  const { room } = await requireRoomAccess(db, actor, roomId);
  const agents = await roomAgents(db, actor.orgId, room.id);
  const configs = await loadAgentConfigs(db, actor.orgId, room.id, agents.map((agent) => agent.id), env.defaultModel);
  return agents.map((agent) => {
    const resolved = configs.get(agent.id)!;
    return {
      id: agent.id,
      slug: agent.slug,
      name: agent.name,
      role: agent.role,
      department: agent.department,
      initials: agent.initials,
      color: agent.avatar_color,
      membershipRole: agent.member_role,
      hasOverrides: Object.keys(resolved.room).length > 0,
      config: toConfigDto(agent.id, room.id, resolved)
    };
  });
}

export async function getRoomAgentConfig(runtime: Runtime, actor: Actor, roomId: string, agentId: string) {
  const { room, agent } = await requireRoomAgent(runtime.db, actor, roomId, agentId);
  const resolved = await loadAgentConfig(runtime.db, actor.orgId, room.id, agent.id, runtime.env.defaultModel);
  return toConfigDto(agent.id, room.id, resolved!);
}

export async function updateRoomAgentConfig(runtime: Runtime, actor: Actor, roomId: string, agentId: string, patch: ConfigLayerInput, options: { replace?: boolean } = {}) {
  return runtime.db.tx(async (q) => {
    const { room, role, agent } = await requireRoomAgent(q, actor, roomId, agentId);
    if (room.archived_at) throw forbidden("La sala está archivada.");
    requireConfigurer(actor, role);
    const [current] = await q.query<{ overrides: ConfigLayer }>(
      "SELECT overrides FROM room_agent_config WHERE room_id = $1 AND agent_id = $2 FOR UPDATE",
      [room.id, agent.id]
    );
    const next = mergeLayer(options.replace ? {} : current?.overrides ?? {}, withKnowledgeIds(patch));
    await saveRoomOverrides(q, room.id, agent.id, next, actor.principal);
    const resolved = await loadAgentConfig(q, actor.orgId, room.id, agent.id, runtime.env.defaultModel);
    const dto = toConfigDto(agent.id, room.id, resolved!);
    await emit(q, {
      orgId: actor.orgId, roomId: room.id, type: AgentEvents.configUpdated,
      payload: { agentId: agent.id, fields: Object.keys(patch), version: dto.version }, actor: actor.principal
    });
    return dto;
  });
}

async function requireAdmin(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden();
  const [row] = await q.query<{ org_role: string }>("SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId]);
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede editar el perfil de un agente.");
}

export async function getAgentProfile(runtime: Runtime, actor: Actor, agentId: string) {
  if (!isUuid(agentId)) throw notFound("No encontramos al agente.");
  const resolved = await loadAgentConfig(runtime.db, actor.orgId, null, agentId, runtime.env.defaultModel);
  if (!resolved) throw notFound("No encontramos al agente.");
  return toConfigDto(agentId, null, resolved);
}

export async function updateAgentProfile(runtime: Runtime, actor: Actor, agentId: string, patch: ConfigLayerInput, templateKey?: string | null) {
  if (!isUuid(agentId)) throw notFound("No encontramos al agente.");
  return runtime.db.tx(async (q) => {
    await requireAdmin(q, actor);
    const [row] = await q.query<{ config: ConfigLayer | null; found: string }>(
      `SELECT p.config, a.id AS found FROM agent a LEFT JOIN agent_profile p ON p.agent_id = a.id
        WHERE a.id = $1 AND a.org_id = $2 FOR UPDATE OF a`,
      [agentId, actor.orgId]
    );
    if (!row) throw notFound("No encontramos al agente.");
    await saveProfile(q, actor.orgId, agentId, templateKey, mergeLayer(row.config ?? {}, withKnowledgeIds(patch)), actor.principal);
    const resolved = await loadAgentConfig(q, actor.orgId, null, agentId, runtime.env.defaultModel);
    return toConfigDto(agentId, null, resolved!);
  });
}

/** Pide a un agente una tarea explícita (fuera del ruteo automático de mensajes). */
export async function requestAgentTask(
  runtime: Runtime,
  actor: Actor,
  roomId: string,
  agentId: string,
  input: { instruction: string; model?: string; idempotencyKey?: string }
) {
  return runtime.db.tx(async (q) => {
    const { room, agent } = await requireRoomAgent(q, actor, roomId, agentId);
    const access = await requireRoomAccess(q, actor, room.id, "write");
    if (agent.member_role !== "agent") throw forbidden("Ese agente tiene rol de lectura en la sala.");
    const { job, created } = await runtime.queue.enqueueTx(q, {
      orgId: actor.orgId,
      roomId: access.room.id,
      agentId: agent.id,
      kind: AGENT_TASK_JOB,
      idempotencyKey: input.idempotencyKey ?? `task:${newId()}`,
      payload: { instruction: input.instruction, model: input.model ?? null },
      createdBy: actor.principal
    });
    return { job: toJobDto(job), created };
  });
}

export async function listRoomJobs(db: Db, actor: Actor, roomId: string, options: { active?: boolean; limit?: number } = {}) {
  const { room } = await requireRoomAccess(db, actor, roomId);
  const rows = await db.query<JobRow>(
    `SELECT * FROM job WHERE room_id = $1 AND agent_id IS NOT NULL
        AND (NOT $2 OR status IN ('queued', 'running', 'waiting'))
      ORDER BY created_at DESC LIMIT $3`,
    [room.id, options.active ?? false, options.limit ?? 50]
  );
  return rows.map(toJobDto);
}

export async function agentJobsSnapshot(q: Queryable, roomId: string) {
  const rows = await q.query<JobRow>(
    `SELECT * FROM job WHERE room_id = $1 AND agent_id IS NOT NULL AND status IN ('queued', 'running', 'waiting')
      ORDER BY created_at LIMIT 50`,
    [roomId]
  );
  return { agentJobs: rows.map(toJobDto) };
}
