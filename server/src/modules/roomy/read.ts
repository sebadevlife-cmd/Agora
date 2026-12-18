import { requireRoomAccess } from "../../lib/access.ts";
import type { Queryable } from "../../lib/db.ts";
import { forbidden, notFound } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";
import { getOwnUsage } from "./service.ts";

interface Owner {
  orgId: string;
  userId: string;
}

function ownerOf(actor: Actor): Owner {
  if (actor.principal.type !== "human") {
    throw forbidden("Roomy sólo trabaja para una persona de la organización.");
  }
  return { orgId: actor.orgId, userId: actor.principal.id };
}

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

function clip(value: string | null | undefined, max: number): { text: string; truncated: boolean } {
  const text = value ?? "";
  return text.length > max ? { text: text.slice(0, max) + "…", truncated: true } : { text, truncated: false };
}

export interface RoomReadRow {
  id: string;
  slug: string;
  name: string;
  kind: "department" | "project";
  description: string;
  role: string;
  archived: boolean;
  members: number;
  lastMessageAt: string | null;
  lastMessage: string | null;
}

export async function listRoomsRead(
  q: Queryable,
  actor: Actor,
  options: { kind?: "department" | "project"; query?: string; includeArchived?: boolean; limit?: number } = {}
): Promise<RoomReadRow[]> {
  const owner = ownerOf(actor);
  const rows = await q.query<{
    id: string; slug: string; name: string; kind: "department" | "project"; description: string; role: string;
    archived_at: Date | null; members: number; last_message_at: Date | null; last_message: string | null;
  }>(
    `SELECT r.id, r.slug, r.name, r.kind, r.description, m.role, r.archived_at,
            (SELECT count(*)::int FROM room_membership x WHERE x.room_id = r.id) AS members,
            (SELECT max(ms.created_at) FROM message ms WHERE ms.room_id = r.id) AS last_message_at,
            (SELECT left(ms.text, 180) FROM message ms
              WHERE ms.room_id = r.id AND ms.text <> ''
              ORDER BY ms.created_at DESC, ms.seq DESC LIMIT 1) AS last_message
       FROM room r
       JOIN room_membership m
         ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
      WHERE r.org_id = $1
        AND ($3::boolean OR r.archived_at IS NULL)
      ORDER BY CASE r.kind WHEN 'department' THEN 0 ELSE 1 END, r.name, r.id
      LIMIT 200`,
    [owner.orgId, owner.userId, options.includeArchived === true]
  );
  const needle = options.query?.trim().toLowerCase();
  return rows
    .filter((row) => !options.kind || row.kind === options.kind)
    .filter((row) => !needle || `${row.name} ${row.description}`.toLowerCase().includes(needle))
    .slice(0, Math.min(Math.max(options.limit ?? 100, 1), 200))
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      kind: row.kind,
      description: row.description,
      role: row.role,
      archived: Boolean(row.archived_at),
      members: Number(row.members),
      lastMessageAt: iso(row.last_message_at),
      lastMessage: row.last_message
    }));
}

export interface AgentReadRow {
  id: string;
  name: string;
  role: string;
  department: string | null;
  rooms: Array<{ id: string; name: string }>;
}

export async function listAgentsRead(q: Queryable, actor: Actor, roomId?: string): Promise<AgentReadRow[]> {
  const owner = ownerOf(actor);
  if (roomId) await requireRoomAccess(q, actor, roomId, "read");
  const rows = await q.query<{ id: string; name: string; role: string; department: string | null; rooms: Array<{ id: string; name: string }> | null }>(
    `SELECT a.id, a.name, a.role, a.department,
            jsonb_agg(DISTINCT jsonb_build_object('id', r.id, 'name', r.name)) AS rooms
       FROM agent a
       JOIN room_membership am ON am.principal_type = 'agent' AND am.principal_id = a.id
       JOIN room r ON r.id = am.room_id AND r.org_id = a.org_id AND r.archived_at IS NULL
       JOIN room_membership me ON me.room_id = r.id AND me.principal_type = 'human' AND me.principal_id = $2
      WHERE a.org_id = $1 AND a.archived_at IS NULL
        AND ($3::uuid IS NULL OR r.id = $3)
      GROUP BY a.id, a.name, a.role, a.department
      ORDER BY a.name, a.id
      LIMIT 100`,
    [owner.orgId, owner.userId, roomId ?? null]
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    role: row.role,
    department: row.department,
    rooms: Array.isArray(row.rooms) ? row.rooms : []
  }));
}

export interface TaskReadRow {
  id: string;
  title: string;
  status: string;
  project: string;
  room: { id: string; name: string };
  owner: { type: "human" | "agent" | null; id: string | null; name: string };
  blockReason: string;
  updatedAt: string;
}

export async function listTasksRead(
  q: Queryable,
  actor: Actor,
  options: { roomId?: string; status?: string; ownerType?: "human" | "agent"; query?: string; limit?: number } = {}
): Promise<TaskReadRow[]> {
  const owner = ownerOf(actor);
  if (options.roomId) await requireRoomAccess(q, actor, options.roomId, "read");
  const rows = await q.query<{
    id: string; title: string; status: string; project_title: string; room_id: string; room_name: string;
    owner_type: "human" | "agent" | null; owner_id: string | null; owner_name: string | null;
    block_reason: string; updated_at: Date;
  }>(
    `SELECT t.id, t.title, t.status, p.title AS project_title, r.id AS room_id, r.name AS room_name,
            t.owner_type, t.owner_id, coalesce(u.name, a.name) AS owner_name,
            t.block_reason, t.updated_at
       FROM desk_task t
       JOIN desk_project p ON p.id = t.project_id AND p.room_id = t.room_id
       JOIN room r ON r.id = t.room_id AND r.org_id = $1
       JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
       LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id AND u.org_id = r.org_id
       LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id AND a.org_id = r.org_id
      WHERE r.archived_at IS NULL
        AND p.status <> 'archivado'
        AND ($3::uuid IS NULL OR r.id = $3)
        AND ($4::text IS NULL OR t.status = $4)
        AND ($5::text IS NULL OR t.owner_type = $5)
        AND ($6::text IS NULL OR t.title ILIKE '%' || $6 || '%')
      ORDER BY CASE t.status WHEN 'bloqueado' THEN 0 WHEN 'en curso' THEN 1 WHEN 'pendiente' THEN 2 WHEN 'en revision' THEN 3 ELSE 4 END,
               t.updated_at DESC, t.id
      LIMIT $7`,
    [owner.orgId, owner.userId, options.roomId ?? null, options.status ?? null, options.ownerType ?? null,
      options.query?.trim() || null, Math.min(Math.max(options.limit ?? 80, 1), 150)]
  );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    project: row.project_title,
    room: { id: row.room_id, name: row.room_name },
    owner: { type: row.owner_type, id: row.owner_id, name: row.owner_name ?? "Sin dueño" },
    blockReason: row.block_reason,
    updatedAt: new Date(row.updated_at).toISOString()
  }));
}

export async function readRoomMessages(
  q: Queryable,
  actor: Actor,
  roomId: string,
  limit = 30
) {
  const owner = ownerOf(actor);
  const { room } = await requireRoomAccess(q, actor, roomId, "read");
  const size = Math.min(Math.max(Math.trunc(limit), 1), 50);
  const rows = await q.query<{
    id: string; author_type: "human" | "agent"; author_id: string; author_name: string | null;
    text: string; attachments: number; created_at: Date;
  }>(
    `SELECT ms.id, ms.author_type, ms.author_id, coalesce(u.name, a.name) AS author_name,
            ms.text, jsonb_array_length(ms.attachments) AS attachments, ms.created_at
       FROM message ms
       LEFT JOIN app_user u ON ms.author_type = 'human' AND u.id = ms.author_id AND u.org_id = $3
       LEFT JOIN agent a ON ms.author_type = 'agent' AND a.id = ms.author_id AND a.org_id = $3
      WHERE ms.room_id = $1
      ORDER BY ms.created_at DESC, ms.seq DESC
      LIMIT $2`,
    [room.id, size, owner.orgId]
  );
  const messages = rows.reverse().map((row) => {
    const body = clip(row.text, 1200);
    return {
      author: { type: row.author_type, id: row.author_id, name: row.author_name ?? "Participante" },
      text: body.text,
      truncated: body.truncated,
      attachments: Number(row.attachments),
      createdAt: new Date(row.created_at).toISOString()
    };
  });
  return {
    room: { id: room.id, name: room.name, kind: room.kind, description: room.description },
    messages,
    returned: messages.length,
    note: messages.length >= size ? "Se muestran los mensajes más recientes de la sala." : "Se muestran todos los mensajes disponibles."
  };
}

export async function searchMessagesRead(
  q: Queryable,
  actor: Actor,
  input: { query: string; roomId?: string; limit?: number }
) {
  const owner = ownerOf(actor);
  if (input.roomId) await requireRoomAccess(q, actor, input.roomId, "read");
  const query = input.query.trim();
  if (query.length < 2) throw notFound("No encontramos mensajes con esa búsqueda.");
  const rows = await q.query<{
    id: string; room_id: string; room_name: string; author_type: "human" | "agent"; author_id: string; author_name: string | null;
    text: string; created_at: Date;
  }>(
    `SELECT ms.id, r.id AS room_id, r.name AS room_name, ms.author_type, ms.author_id,
            coalesce(u.name, a.name) AS author_name, ms.text, ms.created_at
       FROM message ms
       JOIN room r ON r.id = ms.room_id AND r.org_id = $1
       JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
       LEFT JOIN app_user u ON ms.author_type = 'human' AND u.id = ms.author_id AND u.org_id = $1
       LEFT JOIN agent a ON ms.author_type = 'agent' AND a.id = ms.author_id AND a.org_id = $1
      WHERE r.archived_at IS NULL
        AND ($3::uuid IS NULL OR r.id = $3)
        AND ms.text ILIKE '%' || $4 || '%'
      ORDER BY ms.created_at DESC, ms.seq DESC
      LIMIT $5`,
    [owner.orgId, owner.userId, input.roomId ?? null, query.slice(0, 80), Math.min(Math.max(input.limit ?? 20, 1), 40)]
  );
  return rows.map((row) => {
    const body = clip(row.text, 600);
    return {
      room: { id: row.room_id, name: row.room_name },
      author: { type: row.author_type, id: row.author_id, name: row.author_name ?? "Participante" },
      text: body.text,
      truncated: body.truncated,
      createdAt: new Date(row.created_at).toISOString()
    };
  });
}

export async function getStatusOverview(q: Queryable, actor: Actor) {
  const owner = ownerOf(actor);
  const [jobs, tasks, failedJobs, doneJobs, doneTasks, blockedTasks, alerts] = await Promise.all([
    q.query<{ id: string; kind: string; status: string; agent_name: string | null; room_id: string; room_name: string; progress: Record<string, unknown> | null; updated_at: Date }>(
      `SELECT j.id, j.kind, j.status, a.name AS agent_name, r.id AS room_id, r.name AS room_name, j.progress, j.updated_at
         FROM job j
         JOIN room r ON r.id = j.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
         LEFT JOIN agent a ON a.id = j.agent_id AND a.org_id = $1
        WHERE j.org_id = $1 AND j.status IN ('queued', 'running', 'waiting')
        ORDER BY j.updated_at DESC, j.id LIMIT 20`,
      [owner.orgId, owner.userId]
    ),
    q.query<{ id: string; title: string; project_title: string; room_id: string; room_name: string; owner_name: string | null; owner_type: "human" | "agent" | null; updated_at: Date }>(
      `SELECT t.id, t.title, p.title AS project_title, r.id AS room_id, r.name AS room_name,
              coalesce(u.name, a.name) AS owner_name, t.owner_type, t.updated_at
         FROM desk_task t
         JOIN desk_project p ON p.id = t.project_id AND p.room_id = t.room_id
         JOIN room r ON r.id = t.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
         LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id AND u.org_id = $1
         LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id AND a.org_id = $1
        WHERE p.status <> 'archivado' AND t.status = 'en curso'
        ORDER BY t.updated_at DESC, t.id LIMIT 20`,
      [owner.orgId, owner.userId]
    ),
    q.query<{ id: string; kind: string; agent_name: string | null; room_id: string; room_name: string; error: Record<string, unknown> | null; updated_at: Date; status: string }>(
      `SELECT j.id, j.kind, a.name AS agent_name, r.id AS room_id, r.name AS room_name, j.error, j.updated_at, j.status
         FROM job j
         JOIN room r ON r.id = j.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
         LEFT JOIN agent a ON a.id = j.agent_id AND a.org_id = $1
        WHERE j.org_id = $1 AND j.status IN ('failed', 'cancelled')
          AND j.updated_at >= now() - interval '7 days'
        ORDER BY j.updated_at DESC, j.id LIMIT 15`,
      [owner.orgId, owner.userId]
    ),
    q.query<{ id: string; kind: string; agent_name: string | null; room_id: string; room_name: string; finished_at: Date | null }>(
      `SELECT j.id, j.kind, a.name AS agent_name, r.id AS room_id, r.name AS room_name, j.finished_at
         FROM job j
         JOIN room r ON r.id = j.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
         LEFT JOIN agent a ON a.id = j.agent_id AND a.org_id = $1
        WHERE j.org_id = $1 AND j.status = 'succeeded'
          AND j.finished_at >= now() - interval '24 hours'
        ORDER BY j.finished_at DESC, j.id LIMIT 15`,
      [owner.orgId, owner.userId]
    ),
    q.query<{ id: string; title: string; room_id: string; room_name: string; updated_at: Date }>(
      `SELECT t.id, t.title, r.id AS room_id, r.name AS room_name, t.updated_at
         FROM desk_task t
         JOIN desk_project p ON p.id = t.project_id AND p.room_id = t.room_id
         JOIN room r ON r.id = t.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
        WHERE p.status <> 'archivado' AND t.status = 'listo'
          AND t.updated_at >= now() - interval '24 hours'
        ORDER BY t.updated_at DESC, t.id LIMIT 15`,
      [owner.orgId, owner.userId]
    ),
    q.query<{
      id: string; title: string; block_reason: string; block_kind: string | null; room_id: string; room_name: string;
      project_title: string; owner_type: "human" | "agent" | null; owner_id: string | null; owner_name: string | null; updated_at: Date;
    }>(
      `SELECT t.id, t.title, t.block_reason, t.block_kind, r.id AS room_id, r.name AS room_name,
              p.title AS project_title, t.owner_type, t.owner_id, coalesce(u.name, a.name) AS owner_name, t.updated_at
         FROM desk_task t
         JOIN desk_project p ON p.id = t.project_id AND p.room_id = t.room_id
         JOIN room r ON r.id = t.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
         LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id AND u.org_id = $1
         LEFT JOIN agent a ON t.owner_type = 'agent' AND a.id = t.owner_id AND a.org_id = $1
        WHERE p.status <> 'archivado' AND t.status = 'bloqueado'
        ORDER BY t.updated_at DESC, t.id LIMIT 30`,
      [owner.orgId, owner.userId]
    ),
    q.query<{
      id: string; title: string; kind: string; reason: string; needed: string; room_id: string; room_name: string;
      task_id: string | null; owner_type: "human" | "agent" | null; owner_id: string | null; owner_name: string | null; created_at: Date;
    }>(
      `SELECT al.id, al.title, al.kind, al.reason, al.needed, r.id AS room_id, r.name AS room_name,
              al.task_id,
              coalesce(t.owner_type, CASE WHEN al.agent_id IS NOT NULL THEN 'agent' ELSE NULL END) AS owner_type,
              coalesce(t.owner_id, al.agent_id) AS owner_id,
              coalesce(ag_task.name, u.name, ag_alert.name) AS owner_name,
              al.created_at
         FROM alert al
         JOIN room r ON r.id = al.room_id AND r.org_id = $1 AND r.archived_at IS NULL
         JOIN room_membership m ON m.room_id = r.id AND m.principal_type = 'human' AND m.principal_id = $2
         LEFT JOIN desk_task t ON t.id = al.task_id AND t.room_id = r.id
         LEFT JOIN app_user u ON t.owner_type = 'human' AND u.id = t.owner_id AND u.org_id = $1
         LEFT JOIN agent ag_task ON t.owner_type = 'agent' AND ag_task.id = t.owner_id AND ag_task.org_id = $1
         LEFT JOIN agent ag_alert ON ag_alert.id = al.agent_id AND ag_alert.org_id = $1
        WHERE al.org_id = $1 AND al.status = 'open' AND al.severity = 'action'
          AND (t.id IS NULL OR t.status <> 'bloqueado')
        ORDER BY al.created_at DESC, al.id LIMIT 30`,
      [owner.orgId, owner.userId]
    )
  ]);

  const errorOf = (error: Record<string, unknown> | null) => {
    if (!error) return null;
    const code = typeof error.code === "string" ? error.code : typeof error.kind === "string" ? error.kind : null;
    const message = typeof error.message === "string" ? error.message.slice(0, 300) : null;
    return code || message ? { code, message } : null;
  };

  const blockers = [
    ...blockedTasks.map((task) => ({
      source: "task" as const,
      id: task.id,
      title: task.title,
      room: { id: task.room_id, name: task.room_name },
      project: task.project_title,
      owner: { type: task.owner_type, id: task.owner_id, name: task.owner_name ?? "Sin dueño" },
      reason: task.block_reason || task.block_kind || "La tarea está marcada como bloqueada.",
      action: task.block_reason || "Revisar el bloqueo y definir la próxima acción."
    })),
    ...alerts.map((alert) => ({
      source: "alert" as const,
      id: alert.id,
      title: alert.title,
      room: { id: alert.room_id, name: alert.room_name },
      kind: alert.kind,
      owner: { type: alert.owner_type, id: alert.owner_id, name: alert.owner_name ?? "Sin dueño" },
      reason: alert.reason || alert.title,
      action: alert.needed || alert.reason || "Revisar el aviso y asignar una acción."
    }))
  ].sort((a, b) => Number(a.owner.name === "Sin dueño") - Number(b.owner.name === "Sin dueño"));

  return {
    generatedAt: new Date().toISOString(),
    workingNow: {
      count: jobs.length + tasks.length,
      jobs: jobs.map((job) => ({
        id: job.id,
        kind: job.kind,
        status: job.status,
        agent: job.agent_name ?? "Sin agente",
        room: { id: job.room_id, name: job.room_name },
        detail: typeof job.progress?.message === "string" ? job.progress.message : null,
        updatedAt: new Date(job.updated_at).toISOString()
      })),
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        project: task.project_title,
        owner: task.owner_name ?? "Sin dueño",
        room: { id: task.room_id, name: task.room_name },
        updatedAt: new Date(task.updated_at).toISOString()
      }))
    },
    failedOrStopped: {
      count: failedJobs.length,
      jobs: failedJobs.map((job) => ({
        id: job.id,
        kind: job.kind,
        status: job.status,
        agent: job.agent_name ?? "Sin agente",
        room: { id: job.room_id, name: job.room_name },
        error: errorOf(job.error),
        updatedAt: new Date(job.updated_at).toISOString()
      }))
    },
    recentlyFinished: {
      count: doneJobs.length + doneTasks.length,
      jobs: doneJobs.map((job) => ({
        id: job.id,
        kind: job.kind,
        agent: job.agent_name ?? "Sin agente",
        room: { id: job.room_id, name: job.room_name },
        finishedAt: iso(job.finished_at)
      })),
      tasks: doneTasks.map((task) => ({
        id: task.id,
        title: task.title,
        room: { id: task.room_id, name: task.room_name },
        updatedAt: new Date(task.updated_at).toISOString()
      }))
    },
    blocked: {
      count: blockers.length,
      items: blockers,
      unowned: blockers.filter((item) => item.owner.name === "Sin dueño").length
    }
  };
}

export type StatusOverview = Awaited<ReturnType<typeof getStatusOverview>>;

export async function getUsageRead(q: Queryable, actor: Actor) {
  return getOwnUsage(q, actor);
}
