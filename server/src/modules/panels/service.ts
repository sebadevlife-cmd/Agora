import { canDo, requireRoomAccess, type RoomRole, type RoomRow } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { badRequest, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import type { Actor } from "../../lib/principal.ts";
import {
  assertKnownHostsLines,
  SSH_ADDRESS,
  SSH_HOST_SLUG,
  SSH_SECRET,
  SSH_USER,
  sshKeyscan
} from "../superadmin/ssh-hosts.ts";
import {
  catalogFor,
  defaultConfigFor,
  normalizeCtiConfig,
  normalizePack,
  PACK_LABELS,
  templateFor,
  widgetAllowed,
  widgetEntry,
  type CtiControls,
  type PackKey,
  type WidgetSize
} from "./catalog.ts";
import { PanelEvents } from "./events.ts";

// --- Tipos públicos -----------------------------------------------------------

export interface PanelDto {
  enabled: boolean;
  hoverPreview: boolean;
  pack: PackKey;
  packLabel: string;
  updatedAt: string;
}

export interface PanelWidgetBase {
  id: string;
  kind: string;
  title: string;
  size: WidgetSize;
  position: number;
  config: Record<string, unknown>;
  source: "template" | "human" | "agent";
}

export interface WidgetMetric {
  label: string;
  value: string;
  tone?: "ok" | "warn" | "bad" | "neutral";
}

export interface WidgetItem {
  title: string;
  subtitle?: string;
  badge?: string;
  tone?: "ok" | "warn" | "bad" | "neutral";
  at?: string;
}

export interface ServerView {
  id: string;
  label: string;
  address: string;
  port: number;
  user: string;
  secretName: string;
  enabled: boolean;
  keyStored: boolean;
}

export interface WidgetData {
  metrics?: WidgetMetric[];
  items?: WidgetItem[];
  empty?: string;
  note?: string;
  servers?: ServerView[];
  controls?: CtiControls;
}

export interface PanelWidgetDto extends PanelWidgetBase {
  data: WidgetData;
}

export interface PanelPayload {
  room: { id: string; name: string; slug: string; kind: string; pack: PackKey; packLabel: string };
  panel: PanelDto;
  canEdit: boolean;
  canManage: boolean;
  catalog: Array<{ kind: string; label: string; description: string; defaultSize: WidgetSize; added: boolean }>;
  widgets: PanelWidgetDto[];
}

export type PulseServiceState = "ok" | "warn" | "off";

export interface PulseService {
  id: string;
  label: string;
  state: PulseServiceState;
  detail: string;
}

export interface PulseAlert {
  id: string;
  kind: string;
  title: string;
  detail: string;
  needed: string;
  at?: string;
}

export interface PanelPulse {
  roomId: string;
  services: PulseService[];
  emergency: { active: boolean; count: number; alerts: PulseAlert[] };
  serversInPanel: boolean;
  updatedAt: string;
}

interface PanelRow {
  room_id: string;
  org_id: string;
  pack: string;
  enabled: boolean;
  hover_preview: boolean;
  updated_by_type: "human" | "agent" | null;
  updated_by_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface WidgetRow {
  id: string;
  org_id: string;
  room_id: string;
  kind: string;
  title: string;
  size: WidgetSize;
  position: number;
  config: Record<string, unknown> | null;
  source: "template" | "human" | "agent";
  created_at: Date | string;
  updated_at: Date | string;
}

// --- Utilidades ---------------------------------------------------------------

const iso = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const count = async (q: Queryable, sql: string, params: readonly unknown[]): Promise<number> => {
  const [row] = await q.query<{ n: number | string }>(sql, params);
  return Number(row?.n ?? 0);
};

const cleanTitle = (value: string | undefined, fallback: string): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return text || fallback.slice(0, 80);
};

const TOOL_LABELS: Record<string, string> = {
  "ssh.host_register": "Registrar un servidor SSH",
  "ssh.host_list": "Listar servidores SSH",
  "ssh.read": "Lectura por SSH",
  "ops.server_command": "Comando en un servidor",
  "ops.server_read": "Lectura del servidor",
  "desk.add_task": "Agregar una tarea a la mesa",
  "desk.update_task": "Actualizar una tarea de la mesa",
  "websocket.send": "Enviar por WebSocket"
};

const MEMBER_ROLE_LABELS: Record<string, string> = {
  owner: "Dueño/a de la sala",
  editor: "Editor/a",
  viewer: "Lectura",
  agent: "Agente"
};

function toWidgetBase(row: WidgetRow): PanelWidgetBase {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    size: row.size,
    position: row.position,
    config: row.config && typeof row.config === "object" ? row.config : {},
    source: row.source
  };
}

function mergeConfig(
  kind: string,
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined
): Record<string, unknown> {
  const base: Record<string, unknown> = kind === "cti.rules"
    ? normalizeCtiConfig({ ...defaultConfigFor(kind), ...(existing ?? {}) })
    : { ...(existing ?? {}) };
  if (!patch) return base;
  const merged = { ...base, ...patch };
  return kind === "cti.rules" ? normalizeCtiConfig(merged) : merged;
}

function toPanelDto(panel: PanelRow): PanelDto {
  const pack = (panel.pack || "default") as PackKey;
  return {
    enabled: panel.enabled,
    hoverPreview: panel.hover_preview,
    pack,
    packLabel: PACK_LABELS[pack] ?? PACK_LABELS.default,
    updatedAt: iso(panel.updated_at) ?? new Date().toISOString()
  };
}

async function namesFor(
  q: Queryable,
  orgId: string,
  refs: Array<{ type: string | null; id: string | null }>
): Promise<Map<string, string>> {
  const valid: Array<{ type: "human" | "agent"; id: string }> = [];
  for (const ref of refs) {
    if (ref.id && (ref.type === "human" || ref.type === "agent")) valid.push({ type: ref.type, id: ref.id });
  }
  if (!valid.length) return new Map();
  const people = await findPeople(q, orgId, valid);
  const names = new Map<string, string>();
  for (const [key, person] of people) names.set(key, person.name);
  return names;
}

// --- Lectura y datos por widget -----------------------------------------------

/** Servidores SSH de la organización con indicador de clave en bóveda (nunca la clave). */
async function listOrgServers(q: Queryable, orgId: string): Promise<ServerView[]> {
  const rows = await q.query<{
    id: string; label: string; address: string; port: number; username: string; secret_name: string; enabled: boolean;
  }>(
    `SELECT id, label, address, port, username, secret_name, enabled FROM ssh_host
      WHERE org_id = $1 ORDER BY created_at, id`,
    [orgId]
  );
  const stored = new Set<string>();
  if (rows.length) {
    const secrets = await q.query<{ name: string }>(
      "SELECT name FROM vault_secret WHERE org_id = $1 AND name = ANY($2::text[])",
      [orgId, rows.map((row) => row.secret_name)]
    );
    for (const secret of secrets) stored.add(secret.name);
  }
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    address: row.address,
    port: Number(row.port),
    user: row.username,
    secretName: row.secret_name,
    enabled: row.enabled,
    keyStored: stored.has(row.secret_name)
  }));
}

async function widgetData(
  q: Queryable,
  actor: Actor,
  room: RoomRow,
  widget: WidgetRow,
  _pack: PackKey
): Promise<WidgetData> {
  const orgId = actor.orgId;
  switch (widget.kind) {
    case "status": {
      const [row] = await q.query<{
        humans: number; agents: number; open_tasks: number; blocked_tasks: number;
        alerts: number; approvals: number; artifacts: number; last_message: Date | string | null;
      }>(
        `SELECT
           (SELECT count(*)::int FROM room_membership WHERE room_id = $1 AND principal_type = 'human') AS humans,
           (SELECT count(*)::int FROM room_membership WHERE room_id = $1 AND principal_type = 'agent') AS agents,
           (SELECT count(*)::int FROM desk_task WHERE room_id = $1 AND status <> 'listo') AS open_tasks,
           (SELECT count(*)::int FROM desk_task WHERE room_id = $1 AND status = 'bloqueado') AS blocked_tasks,
           (SELECT count(*)::int FROM alert WHERE room_id = $1 AND status = 'open') AS alerts,
           (SELECT count(*)::int FROM tool_approval WHERE room_id = $1 AND status = 'pending') AS approvals,
           (SELECT count(*)::int FROM artifact WHERE room_id = $1 AND archived_at IS NULL) AS artifacts,
           (SELECT max(created_at) FROM message WHERE room_id = $1) AS last_message`,
        [room.id]
      );
      const r = row ?? { humans: 0, agents: 0, open_tasks: 0, blocked_tasks: 0, alerts: 0, approvals: 0, artifacts: 0, last_message: null };
      const last = iso(r.last_message);
      return {
        metrics: [
          { label: "Personas", value: String(Number(r.humans)), tone: "neutral" },
          { label: "Agentes", value: String(Number(r.agents)), tone: "neutral" },
          { label: "Tareas abiertas", value: String(Number(r.open_tasks)), tone: Number(r.open_tasks) ? "neutral" : "ok" },
          { label: "Bloqueadas", value: String(Number(r.blocked_tasks)), tone: Number(r.blocked_tasks) ? "bad" : "ok" },
          { label: "Avisos", value: String(Number(r.alerts)), tone: Number(r.alerts) ? "warn" : "ok" },
          { label: "Aprobaciones", value: String(Number(r.approvals)), tone: Number(r.approvals) ? "warn" : "ok" }
        ],
        items: last ? [{ title: "Última actividad en la sala", at: last }] : [],
        empty: last ? undefined : "Todavía no hay mensajes en esta sala."
      };
    }

    case "tasks": {
      const rows = await q.query<{
        id: string; title: string; status: string; owner_type: string | null; owner_id: string | null;
        updated_at: Date | string; project_title: string | null;
      }>(
        `SELECT t.id, t.title, t.status, t.owner_type, t.owner_id, t.updated_at, p.title AS project_title
           FROM desk_task t JOIN desk_project p ON p.id = t.project_id
          WHERE t.room_id = $1 AND p.status <> 'archivado' AND t.status <> 'listo'
          ORDER BY CASE t.status WHEN 'bloqueado' THEN 0 WHEN 'en curso' THEN 1 WHEN 'en revision' THEN 2 ELSE 3 END,
                   t.updated_at DESC
          LIMIT 8`,
        [room.id]
      );
      const [counts] = await q.query<{ open: number; doing: number; blocked: number }>(
        `SELECT
           count(*) FILTER (WHERE status <> 'listo')::int AS open,
           count(*) FILTER (WHERE status IN ('en curso', 'en revision'))::int AS doing,
           count(*) FILTER (WHERE status = 'bloqueado')::int AS blocked
         FROM desk_task WHERE room_id = $1`,
        [room.id]
      );
      const names = await namesFor(q, orgId, rows.map((row) => ({ type: row.owner_type, id: row.owner_id })));
      const toneOf = (status: string): WidgetItem["tone"] =>
        status === "bloqueado" ? "bad" : status === "en curso" || status === "en revision" ? "warn" : "neutral";
      return {
        metrics: [
          { label: "Abiertas", value: String(Number(counts?.open ?? 0)), tone: "neutral" },
          { label: "En curso", value: String(Number(counts?.doing ?? 0)), tone: "neutral" },
          { label: "Bloqueadas", value: String(Number(counts?.blocked ?? 0)), tone: Number(counts?.blocked ?? 0) ? "bad" : "ok" }
        ],
        items: rows.map((row) => {
          const owner = row.owner_type && row.owner_id
            ? names.get(personKey({ type: row.owner_type, id: row.owner_id })) ?? "Sin dueño"
            : "Sin dueño";
          return {
            title: row.title,
            subtitle: [owner, row.project_title].filter(Boolean).join(" · "),
            badge: row.status,
            tone: toneOf(row.status),
            at: iso(row.updated_at)
          };
        }),
        empty: rows.length ? undefined : "No hay tareas abiertas en la mesa."
      };
    }

    case "alerts": {
      const rows = await q.query<{ id: string; title: string; reason: string; severity: string; created_at: Date | string }>(
        `SELECT id, title, reason, severity, created_at FROM alert
          WHERE room_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 8`,
        [room.id]
      );
      const total = await count(q, "SELECT count(*)::int AS n FROM alert WHERE room_id = $1 AND status = 'open'", [room.id]);
      return {
        metrics: [{ label: "Avisos abiertos", value: String(total), tone: total ? "warn" : "ok" }],
        items: rows.map((row) => ({
          title: row.title,
          subtitle: row.reason || undefined,
          badge: row.severity === "action" ? "Acción" : "Info",
          tone: row.severity === "action" ? "warn" : "neutral",
          at: iso(row.created_at)
        })),
        empty: rows.length ? undefined : "No hay avisos abiertos en esta sala."
      };
    }

    case "approvals": {
      const rows = await q.query<{
        id: string; tool_id: string; requested_by_type: string; requested_by_id: string; created_at: Date | string;
      }>(
        `SELECT id, tool_id, requested_by_type, requested_by_id, created_at FROM tool_approval
          WHERE room_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 8`,
        [room.id]
      );
      const names = await namesFor(q, orgId, rows.map((row) => ({ type: row.requested_by_type, id: row.requested_by_id })));
      const total = await count(q, "SELECT count(*)::int AS n FROM tool_approval WHERE room_id = $1 AND status = 'pending'", [room.id]);
      return {
        metrics: [{ label: "Pendientes", value: String(total), tone: total ? "warn" : "ok" }],
        items: rows.map((row) => {
          const who = names.get(personKey({ type: row.requested_by_type, id: row.requested_by_id }));
          return {
            title: TOOL_LABELS[row.tool_id] ?? row.tool_id,
            subtitle: who ? `Pide ${who}` : "Pide un agente",
            badge: "Pendiente",
            tone: "warn",
            at: iso(row.created_at)
          };
        }),
        empty: rows.length ? undefined : "No hay aprobaciones pendientes."
      };
    }

    case "artifacts": {
      const rows = await q.query<{ title: string; type: string; label: string | null; updated_at: Date | string }>(
        `SELECT a.title, a.type, t.label, a.updated_at
           FROM artifact a LEFT JOIN artifact_type t ON t.key = a.type
          WHERE a.room_id = $1 AND a.archived_at IS NULL
          ORDER BY a.updated_at DESC LIMIT 8`,
        [room.id]
      );
      const total = await count(q, "SELECT count(*)::int AS n FROM artifact WHERE room_id = $1 AND archived_at IS NULL", [room.id]);
      return {
        metrics: [{ label: "Piezas vigentes", value: String(total), tone: "neutral" }],
        items: rows.map((row) => ({
          title: row.title,
          badge: row.label ?? row.type,
          tone: "neutral",
          at: iso(row.updated_at)
        })),
        empty: rows.length ? undefined : "Todavía no hay piezas en la mesa."
      };
    }

    case "activity": {
      const rows = await q.query<{
        text: string; author_type: string; author_id: string; attachments: unknown; created_at: Date | string;
      }>(
        `SELECT text, author_type, author_id, attachments, created_at FROM message
          WHERE room_id = $1 ORDER BY seq DESC LIMIT 8`,
        [room.id]
      );
      rows.reverse();
      const names = await namesFor(q, orgId, rows.map((row) => ({ type: row.author_type, id: row.author_id })));
      return {
        items: rows.map((row) => {
          const clean = String(row.text ?? "").replace(/\s+/g, " ").trim();
          const hasFile = Array.isArray(row.attachments) && row.attachments.length > 0;
          const subtitle = clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
          return {
            title: names.get(personKey({ type: row.author_type, id: row.author_id })) ?? "Alguien",
            subtitle: subtitle || (hasFile ? "Compartió un archivo." : undefined),
            badge: hasFile ? "Archivo" : undefined,
            tone: "neutral",
            at: iso(row.created_at)
          };
        }),
        empty: rows.length ? undefined : "Todavía no hay mensajes en esta sala."
      };
    }

    case "agents": {
      const rows = await q.query<{ principal_type: string; principal_id: string; role: string }>(
        `SELECT principal_type, principal_id, role FROM room_membership
          WHERE room_id = $1
          ORDER BY CASE principal_type WHEN 'human' THEN 0 ELSE 1 END, role, principal_id`,
        [room.id]
      );
      const names = await namesFor(q, orgId, rows.map((row) => ({ type: row.principal_type, id: row.principal_id })));
      const humans = rows.filter((row) => row.principal_type === "human").length;
      return {
        metrics: [
          { label: "Personas", value: String(humans), tone: "neutral" },
          { label: "Agentes", value: String(rows.length - humans), tone: "neutral" }
        ],
        items: rows.map((row) => ({
          title: names.get(personKey({ type: row.principal_type, id: row.principal_id })) ?? "Participante",
          subtitle: MEMBER_ROLE_LABELS[row.role] ?? row.role,
          badge: row.principal_type === "human" ? "Persona" : "Agente",
          tone: row.principal_type === "agent" ? "neutral" : "ok"
        })),
        empty: rows.length ? undefined : "La sala todavía no tiene participantes."
      };
    }

    case "usage": {
      const [row] = await q.query<{ cost_today: string | number; cost_7d: string | number; calls_7d: number | string; tokens_7d: string | number }>(
        `SELECT
           COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= date_trunc('day', now())), 0) AS cost_today,
           COALESCE(SUM(cost_usd), 0) AS cost_7d,
           count(*)::int AS calls_7d,
           COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens_7d
         FROM llm_usage
         WHERE org_id = $1 AND room_id = $2 AND created_at >= now() - interval '7 days'`,
        [orgId, room.id]
      );
      const money = (value: unknown) => `US$ ${Number(value ?? 0).toFixed(2)}`;
      return {
        metrics: [
          { label: "Gasto hoy", value: money(row?.cost_today), tone: "neutral" },
          { label: "Gasto 7 días", value: money(row?.cost_7d), tone: "neutral" },
          { label: "Llamadas (7 d)", value: String(Number(row?.calls_7d ?? 0)), tone: "neutral" },
          { label: "Tokens (7 d)", value: String(Number(row?.tokens_7d ?? 0)), tone: "neutral" }
        ],
        note: "Consumo atribuido a esta sala en llm_usage."
      };
    }

    case "servers": {
      const servers = await listOrgServers(q, orgId);
      const withKey = servers.filter((server) => server.keyStored).length;
      const missing = servers.length - withKey;
      const disabled = servers.filter((server) => !server.enabled).length;
      return {
        metrics: [
          { label: "Registrados", value: String(servers.length), tone: "neutral" },
          { label: "Con clave", value: String(withKey), tone: servers.length && withKey === servers.length ? "ok" : "neutral" },
          { label: "Falta clave", value: String(missing), tone: missing ? "bad" : "ok" },
          { label: "Deshabilitados", value: String(disabled), tone: disabled ? "warn" : "ok" }
        ],
        servers,
        empty: servers.length ? undefined : "Todavía no hay servidores conectados. Sumá el primero para verlo acá.",
        note: "La clave privada se carga en la bóveda con el nombre del secreto: nunca se pega en el panel ni en el chat. La vigilancia automática se activa con el collector de servidores (Fase 1)."
      };
    }

    case "cti.findings": {
      const rows = await q.query<{ title: string; updated_at: Date | string; status: string | null; applicable: boolean | null }>(
        `SELECT a.title, a.updated_at, r.content->>'status' AS status, (r.content->>'applicable')::boolean AS applicable
           FROM artifact a JOIN artifact_revision r ON r.id = a.current_revision_id
          WHERE a.room_id = $1 AND a.type = 'cti_finding' AND a.archived_at IS NULL
          ORDER BY a.updated_at DESC LIMIT 8`,
        [room.id]
      );
      const pending = await count(q, "SELECT count(*)::int AS n FROM cti_decision WHERE room_id = $1 AND status = 'pending'", [room.id]);
      const baselines = await count(q, "SELECT count(*)::int AS n FROM cti_baseline WHERE org_id = $1", [orgId]);
      const labels: Record<string, string> = {
        nuevo: "Nuevo",
        actualizado: "Actualizado",
        contradiccion: "Contradicción",
        sin_aplicabilidad: "Sin aplicabilidad"
      };
      const toneOf = (status: string | null): WidgetItem["tone"] =>
        status === "contradiccion" ? "bad" : status === "nuevo" ? "warn" : status === "sin_aplicabilidad" ? "ok" : "neutral";
      return {
        metrics: [
          { label: "Hallazgos", value: String(rows.length), tone: rows.length ? "neutral" : "ok" },
          { label: "Decisiones pendientes", value: String(pending), tone: pending ? "warn" : "ok" },
          { label: "Líneas base", value: String(baselines), tone: "neutral" }
        ],
        items: rows.map((row) => ({
          title: row.title,
          subtitle: row.applicable ? "Aplicable" : "Sin aplicabilidad",
          badge: labels[row.status ?? ""] ?? row.status ?? "Hallazgo",
          tone: toneOf(row.status),
          at: iso(row.updated_at)
        })),
        empty: rows.length ? undefined : "Todavía no hay hallazgos CTI en esta sala."
      };
    }

    case "cti.rules": {
      const controls = normalizeCtiConfig({ ...defaultConfigFor("cti.rules"), ...(widget.config ?? {}) });
      return {
        controls,
        note: "Estos controles quedan guardados para el collector de servidores. Todavía no ejecuta chequeos: se activa en la Fase 1. El umbral de disco por defecto es 92 % para todos los servidores."
      };
    }

    case "prospecting": {
      const campaigns = await q.query<{
        id: string; active: boolean; created_at: Date | string; name: string;
      }>(
        `SELECT id, active, created_at,
                COALESCE(NULLIF(brief->>'name', ''), NULLIF(brief->>'campaign', ''), 'Campaña ' || left(id::text, 8)) AS name
           FROM gtm_campaign WHERE room_id = $1 AND NOT archived
          ORDER BY created_at DESC LIMIT 8`,
        [room.id]
      );
      const stages = await q.query<{ stage: string; n: number }>(
        `SELECT c.stage, count(*)::int AS n
           FROM gtm_contact c JOIN gtm_campaign g ON g.id = c.campaign_id
          WHERE g.room_id = $1 AND NOT g.archived
          GROUP BY c.stage`,
        [room.id]
      );
      const byStage = new Map(stages.map((row) => [row.stage, Number(row.n)]));
      const contacts = [...byStage.values()].reduce((total, value) => total + value, 0);
      const sent = byStage.get("sent") ?? 0;
      const replies = (byStage.get("reply") ?? 0) + (byStage.get("interested") ?? 0) + (byStage.get("booked") ?? 0);
      const active = campaigns.filter((row) => row.active).length;
      return {
        metrics: [
          { label: "Campañas activas", value: String(active), tone: active ? "ok" : "neutral" },
          { label: "Contactos", value: String(contacts), tone: "neutral" },
          { label: "Enviados", value: String(sent), tone: "neutral" },
          { label: "Respuestas", value: String(replies), tone: replies ? "ok" : "neutral" }
        ],
        items: campaigns.map((row) => ({
          title: row.name,
          subtitle: row.active ? "Campaña activa" : "Campaña en pausa",
          badge: row.active ? "Activa" : "Pausada",
          tone: row.active ? "ok" : "neutral",
          at: iso(row.created_at)
        })),
        empty: campaigns.length ? undefined : "Todavía no hay campañas de prospección en esta sala."
      };
    }

    default:
      return { note: "Este widget no tiene datos disponibles." };
  }
}

// --- Asegurar panel y plantilla ------------------------------------------------

async function insertTemplate(q: Queryable, room: RoomRow, pack: PackKey, source: "template" | "human" | "agent" = "template"): Promise<void> {
  const template = templateFor(pack);
  for (const [index, item] of template.entries()) {
    const entry = widgetEntry(item.kind);
    if (!entry) continue;
    await q.query(
      `INSERT INTO room_panel_widget (id, org_id, room_id, kind, title, size, position, config, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       ON CONFLICT (room_id, kind) DO NOTHING`,
      [newId(), room.org_id, room.id, item.kind, entry.label, item.size ?? entry.defaultSize, index,
        json(defaultConfigFor(item.kind)), source]
    );
  }
}

async function ensurePanel(q: Queryable, room: RoomRow): Promise<PanelRow> {
  const pack = normalizePack(room);
  const [existing] = await q.query<PanelRow>("SELECT * FROM room_panel WHERE room_id = $1", [room.id]);
  if (existing) {
    if (existing.pack === pack) return existing;
    const [updated] = await q.query<PanelRow>(
      "UPDATE room_panel SET pack = $2, updated_at = now() WHERE room_id = $1 RETURNING *",
      [room.id, pack]
    );
    return updated ?? existing;
  }
  const [inserted] = await q.query<PanelRow>(
    `INSERT INTO room_panel (room_id, org_id, pack) VALUES ($1, $2, $3)
     ON CONFLICT (room_id) DO NOTHING RETURNING *`,
    [room.id, room.org_id, pack]
  );
  if (inserted) {
    await insertTemplate(q, room, pack);
    return inserted;
  }
  const [again] = await q.query<PanelRow>("SELECT * FROM room_panel WHERE room_id = $1", [room.id]);
  if (!again) throw new Error("No se pudo crear el panel de la sala.");
  return again;
}

async function buildPanel(
  q: Queryable,
  actor: Actor,
  room: RoomRow,
  role: RoomRole,
  panel: PanelRow
): Promise<PanelPayload> {
  const pack = normalizePack(room);
  const rows = await q.query<WidgetRow>(
    "SELECT * FROM room_panel_widget WHERE room_id = $1 ORDER BY position, created_at",
    [room.id]
  );
  const widgets: PanelWidgetDto[] = [];
  for (const row of rows) {
    widgets.push({ ...toWidgetBase(row), data: await widgetData(q, actor, room, row, pack) });
  }
  return {
    room: { id: room.id, name: room.name, slug: room.slug, kind: room.kind, pack, packLabel: PACK_LABELS[pack] },
    panel: { ...toPanelDto(panel), pack, packLabel: PACK_LABELS[pack] },
    canEdit: canDo(role, "write"),
    canManage: canDo(role, "manage"),
    catalog: catalogFor(pack, rows),
    widgets
  };
}

export async function getPanel(db: Db, actor: Actor, roomId: string): Promise<PanelPayload> {
  return db.tx(async (q) => {
    const { room, role } = await requireRoomAccess(q, actor, roomId, "read");
    await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [room.id]);
    const panel = await ensurePanel(q, room);
    return buildPanel(q, actor, room, role, panel);
  });
}

/**
 * Pulso liviano para la barra superior de la sala: estado de los servicios
 * supervisados (servidores registrados + clave en bóveda) y avisos abiertos
 * que requieren acción humana. La sección de emergencia sólo se activa con
 * esos avisos; los informativos no salen acá. No crea filas ni toca el panel.
 */
export async function getPanelPulse(db: Db, actor: Actor, roomId: string): Promise<PanelPulse> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "read");
    const pack = normalizePack(room);
    const servers = await listOrgServers(q, actor.orgId);
    const services: PulseService[] = servers.map((server) => ({
      id: server.id,
      label: server.label || server.id,
      state: !server.enabled ? "off" : server.keyStored ? "ok" : "warn",
      detail: !server.enabled
        ? "Vigilancia pausada"
        : server.keyStored
          ? "Vigilado, clave en bóveda"
          : "Falta la clave en la bóveda"
    }));
    const [stats] = await q.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM alert WHERE room_id = $1 AND org_id = $2 AND status = 'open' AND severity = 'action'",
      [room.id, actor.orgId]
    );
    const count = Number(stats?.total ?? 0);
    const rows = count
      ? await q.query<{
          id: string; kind: string; title: string; reason: string; needed: string; created_at: Date | string;
        }>(
          `SELECT id, kind, title, reason, needed, created_at FROM alert
            WHERE room_id = $1 AND org_id = $2 AND status = 'open' AND severity = 'action'
            ORDER BY created_at DESC LIMIT 3`,
          [room.id, actor.orgId]
        )
      : [];
    const clean = (value: string | null | undefined, max: number) =>
      String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
    return {
      roomId: room.id,
      services,
      emergency: {
        active: count > 0,
        count,
        alerts: rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          title: clean(row.title, 180),
          detail: clean(row.reason || row.needed, 240),
          needed: clean(row.needed, 160),
          at: iso(row.created_at)
        }))
      },
      serversInPanel: widgetAllowed("servers", pack),
      updatedAt: new Date().toISOString()
    };
  });
}

// --- Mutaciones del panel y widgets -------------------------------------------

export interface WidgetInput {
  kind: string;
  title?: string;
  size?: WidgetSize;
  config?: Record<string, unknown>;
  position?: number;
}

export interface WidgetPatch {
  title?: string;
  size?: WidgetSize;
  config?: Record<string, unknown>;
  position?: number;
}

async function findWidget(q: Queryable, roomId: string, target: string): Promise<WidgetRow | undefined> {
  const [row] = isUuid(target)
    ? await q.query<WidgetRow>("SELECT * FROM room_panel_widget WHERE room_id = $1 AND id = $2", [roomId, target])
    : await q.query<WidgetRow>("SELECT * FROM room_panel_widget WHERE room_id = $1 AND kind = $2", [roomId, target]);
  return row;
}

export async function addWidget(db: Db, actor: Actor, roomId: string, input: WidgetInput): Promise<PanelWidgetBase> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [room.id]);
    const pack = normalizePack(room);
    const entry = widgetEntry(input.kind);
    if (!entry || !widgetAllowed(input.kind, pack)) {
      const options = catalogFor(pack, []).map((item) => item.kind).join(", ");
      throw badRequest("panel_widget_unknown", `El widget «${input.kind}» no está disponible en esta sala. Opciones: ${options}.`);
    }
    await ensurePanel(q, room);
    const [existing] = await q.query<WidgetRow>(
      "SELECT * FROM room_panel_widget WHERE room_id = $1 AND kind = $2",
      [room.id, input.kind]
    );
    const title = cleanTitle(input.title, existing?.title ?? entry.label);
    const size = input.size ?? existing?.size ?? entry.defaultSize;
    const config = mergeConfig(input.kind, existing?.config ?? undefined, input.config);
    let saved: WidgetRow;
    if (existing) {
      const [updated] = await q.query<WidgetRow>(
        `UPDATE room_panel_widget SET title = $2, size = $3, config = $4::jsonb, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [existing.id, title, size, json(config)]
      );
      saved = updated ?? existing;
    } else {
      const [next] = await q.query<{ next: number }>(
        "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM room_panel_widget WHERE room_id = $1",
        [room.id]
      );
      const position = input.position ?? Number(next?.next ?? 0);
      const source: "human" | "agent" = actor.principal.type === "agent" ? "agent" : "human";
      const [inserted] = await q.query<WidgetRow>(
        `INSERT INTO room_panel_widget (id, org_id, room_id, kind, title, size, position, config, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9) RETURNING *`,
        [newId(), actor.orgId, room.id, input.kind, title, size, position, json(config), source]
      );
      if (!inserted) throw new Error("No se pudo guardar el widget.");
      saved = inserted;
    }
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: existing ? "widget_updated" : "widget_added", widget: { id: saved.id, kind: saved.kind } },
      actor: actor.principal
    });
    return toWidgetBase(saved);
  });
}

export async function updateWidget(
  db: Db,
  actor: Actor,
  roomId: string,
  target: string,
  patch: WidgetPatch
): Promise<PanelWidgetBase> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [room.id]);
    const widget = await findWidget(q, room.id, target);
    if (!widget) throw notFound("No encontramos ese widget en el panel de la sala.");
    const title = patch.title !== undefined ? cleanTitle(patch.title, widget.title) : widget.title;
    const size = patch.size ?? widget.size;
    const config = patch.config ? mergeConfig(widget.kind, widget.config ?? undefined, patch.config) : widget.config ?? {};
    const position = patch.position ?? widget.position;
    const [updated] = await q.query<WidgetRow>(
      `UPDATE room_panel_widget SET title = $2, size = $3, config = $4::jsonb, position = $5, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [widget.id, title, size, json(config), position]
    );
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: "widget_updated", widget: { id: widget.id, kind: widget.kind } },
      actor: actor.principal
    });
    return toWidgetBase(updated ?? { ...widget, title, size, config, position });
  });
}

export async function removeWidget(db: Db, actor: Actor, roomId: string, target: string): Promise<{ id: string; kind: string }> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [room.id]);
    const widget = await findWidget(q, room.id, target);
    if (!widget) throw notFound("No encontramos ese widget en el panel de la sala.");
    await q.query("DELETE FROM room_panel_widget WHERE id = $1", [widget.id]);
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: "widget_removed", widget: { id: widget.id, kind: widget.kind } },
      actor: actor.principal
    });
    return { id: widget.id, kind: widget.kind };
  });
}

export async function resetPanel(db: Db, actor: Actor, roomId: string): Promise<void> {
  await db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [room.id]);
    const pack = normalizePack(room);
    await ensurePanel(q, room);
    await q.query("DELETE FROM room_panel_widget WHERE room_id = $1", [room.id]);
    await q.query(
      `UPDATE room_panel SET pack = $2, updated_by_type = $3, updated_by_id = $4, updated_at = now()
        WHERE room_id = $1`,
      [room.id, pack, actor.principal.type, actor.principal.id]
    );
    await insertTemplate(q, room, pack);
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: "panel_reset" },
      actor: actor.principal
    });
  });
}

export async function updatePanelSettings(
  db: Db,
  actor: Actor,
  roomId: string,
  input: { enabled?: boolean; hoverPreview?: boolean }
): Promise<PanelDto> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "write");
    await q.query("SELECT id FROM room WHERE id = $1 FOR UPDATE", [room.id]);
    await ensurePanel(q, room);
    const [updated] = await q.query<PanelRow>(
      `UPDATE room_panel
          SET enabled = COALESCE($2::boolean, enabled),
              hover_preview = COALESCE($3::boolean, hover_preview),
              updated_by_type = $4, updated_by_id = $5, updated_at = now()
        WHERE room_id = $1 RETURNING *`,
      [room.id, input.enabled ?? null, input.hoverPreview ?? null, actor.principal.type, actor.principal.id]
    );
    if (!updated) throw new Error("No se pudo actualizar el panel.");
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: "settings", enabled: updated.enabled, hoverPreview: updated.hover_preview },
      actor: actor.principal
    });
    return toPanelDto(updated);
  });
}

// --- Servidores desde el panel (humanos con rol owner) ------------------------

export interface RegisterServerInput {
  host: string;
  address: string;
  user: string;
  port?: number;
  label?: string;
  secretName?: string;
  knownHosts?: string;
}

export async function registerServerFromPanel(
  db: Db,
  actor: Actor,
  roomId: string,
  input: RegisterServerInput
): Promise<ServerView> {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona dueña de la sala puede conectar un servidor.");
    if (!SSH_HOST_SLUG.test(input.host)) throw badRequest("ssh_host_invalid", "Usá minúsculas, números y guiones (por ejemplo odoo-ised).");
    if (!SSH_ADDRESS.test(input.address)) throw badRequest("ssh_address_invalid", "Dirección o nombre de host inválido.");
    if (!SSH_USER.test(input.user)) throw badRequest("ssh_user_invalid", "Usuario SSH inválido.");
    const port = input.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest("ssh_port_invalid", "Puerto SSH inválido.");
    const secretName = input.secretName ?? `ssh.${input.host.replace(/-/g, "_")}`;
    if (!SSH_SECRET.test(secretName)) throw badRequest("ssh_secret_invalid", "El secreto debe empezar con ssh. (por ejemplo ssh.odoo_ised).");
    const rawKnownHosts = input.knownHosts?.trim() ? input.knownHosts.trim() : await sshKeyscan(input.address, port);
    const knownHosts = assertKnownHostsLines(input.address, port, rawKnownHosts);
    const label = cleanTitle(input.label, input.host);
    const [row] = await q.query<{
      id: string; label: string; address: string; port: number; username: string; secret_name: string; enabled: boolean;
    }>(
      `INSERT INTO ssh_host (id, org_id, label, address, port, username, secret_name, known_hosts, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (org_id, id) DO UPDATE SET
         label = EXCLUDED.label, address = EXCLUDED.address, port = EXCLUDED.port, username = EXCLUDED.username,
         secret_name = EXCLUDED.secret_name, known_hosts = EXCLUDED.known_hosts, enabled = true, updated_at = now()
       RETURNING id, label, address, port, username, secret_name, enabled`,
      [input.host, actor.orgId, label, input.address, port, input.user, secretName, knownHosts,
        actor.principal.type, actor.principal.id]
    );
    if (!row) throw new Error("No se pudo guardar el servidor.");
    const keyStored = (await count(q, "SELECT count(*)::int AS n FROM vault_secret WHERE org_id = $1 AND name = $2", [actor.orgId, row.secret_name])) > 0;
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: "server_registered", host: { id: row.id, enabled: row.enabled } },
      actor: actor.principal
    });
    return {
      id: row.id,
      label: row.label,
      address: row.address,
      port: Number(row.port),
      user: row.username,
      secretName: row.secret_name,
      enabled: row.enabled,
      keyStored
    };
  });
}

export async function setServerEnabled(
  db: Db,
  actor: Actor,
  roomId: string,
  hostId: string,
  enabled: boolean
): Promise<void> {
  await db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona dueña de la sala puede cambiar un servidor.");
    if (!SSH_HOST_SLUG.test(hostId)) throw badRequest("ssh_host_invalid", "Identificador de servidor inválido.");
    const rows = await q.query<{ id: string }>(
      "UPDATE ssh_host SET enabled = $3, updated_at = now() WHERE org_id = $1 AND id = $2 RETURNING id",
      [actor.orgId, hostId, enabled]
    );
    if (!rows.length) throw notFound("No encontramos ese servidor en la organización.");
    await emit(q, {
      orgId: actor.orgId,
      roomId: room.id,
      type: PanelEvents.updated,
      payload: { action: "server_toggled", host: { id: hostId, enabled } },
      actor: actor.principal
    });
  });
}
