import { createHash } from "node:crypto";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Queryable } from "../../lib/db.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import {
  emptyRoomyFeatures,
  ROOMY_ACTION_STATUSES,
  ROOMY_DEFAULTS,
  ROOMY_FEATURES,
  ROOMY_TERMINAL_STATUSES,
  type RoomyActionStatus,
  type RoomyFeature
} from "./constants.ts";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_MEMORY = 2000;

interface Owner {
  orgId: string;
  userId: string;
}

interface ConfigRow {
  org_id: string;
  enabled: boolean;
  default_name: string;
  default_tone: string;
  default_locale: string;
  hourly_reply_limit: number;
  daily_cost_limit_usd: string;
  hourly_wake_limit: number;
  updated_by_user_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface ProfileRow {
  id: string;
  org_id: string;
  user_id: string;
  enabled: boolean;
  name_override: string | null;
  tone_override: string | null;
  locale_override: string | null;
  created_at: Date;
  updated_at: Date;
}

interface ThreadRow {
  id: string;
  org_id: string;
  user_id: string;
  created_at: Date;
  updated_at: Date;
  last_message_at: Date | null;
}

interface MessageRow {
  id: string;
  thread_id: string;
  org_id: string;
  user_id: string;
  role: "user" | "assistant" | "event";
  turn_id: string;
  body: string;
  context_room_id: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}

interface MemoryRow {
  id: string;
  org_id: string;
  user_id: string;
  kind: "preference" | "fact" | "reminder";
  content: string;
  source_message_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface ConfirmationRow {
  id: string;
  org_id: string;
  user_id: string;
  thread_id: string;
  action_type: string;
  target_room_id: string | null;
  summary: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  status: "pending" | "confirmed" | "cancelled" | "expired" | "consumed";
  expires_at: Date;
  decided_at: Date | null;
  consumed_at: Date | null;
  created_at: Date;
}

interface ActionRow {
  id: string;
  org_id: string;
  user_id: string;
  on_behalf_of_user_id: string;
  actor_kind: "roomy";
  thread_id: string;
  message_id: string | null;
  request_key: string;
  action_type: string;
  target_room_id: string | null;
  target_type: string | null;
  target_id: string | null;
  status: RoomyActionStatus;
  summary: string;
  args_hash: string;
  confirmation_id: string | null;
  parent_action_id: string | null;
  result_summary: string;
  error_code: string | null;
  cost_usd: string;
  created_at: Date;
  finished_at: Date | null;
}

interface WakeRow {
  id: string;
  org_id: string;
  owner_user_id: string;
  action_id: string;
  thread_id: string;
  room_id: string;
  agent_id: string;
  reason: string;
  status: "proposed" | "pending_confirmation" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
  depth: number;
  parent_wake_id: string | null;
  job_id: string | null;
  cause_job_id: string | null;
  estimated_cost_usd: string;
  actual_cost_usd: string;
  idempotency_key: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

/** Hash estable de un contenido JSON ya validado. El mismo contenido da el mismo hash. */
export function confirmationHash(payload: unknown): string {
  const normalized: unknown = JSON.parse(JSON.stringify(payload ?? null));
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

function ownerOf(actor: Actor): Owner {
  if (actor.principal.type !== "human") {
    throw forbidden("Roomy sólo trabaja para una persona de la organización.");
  }
  return { orgId: actor.orgId, userId: actor.principal.id };
}

function ownerActor(owner: Owner): Actor {
  return { orgId: owner.orgId, principal: { type: "human", id: owner.userId } };
}

export async function requireRoomyAdmin(q: Queryable, actor: Actor): Promise<Owner> {
  const owner = ownerOf(actor);
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [owner.userId, owner.orgId]
  );
  if (row?.org_role !== "admin") {
    throw forbidden("Sólo la administración de la organización puede configurar Roomy.");
  }
  return owner;
}

async function assertActiveUser(q: Queryable, orgId: string, userId: string): Promise<void> {
  const [row] = await q.query(
    "SELECT 1 FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [userId, orgId]
  );
  if (!row) throw notFound("No encontramos a esa persona.");
}

function normalizeName(value: string): string {
  const name = value.trim();
  if (name.length < 1 || name.length > 60) throw badRequest("invalid_roomy_name", "El nombre tiene que tener entre 1 y 60 caracteres.");
  return name;
}

function normalizeTone(value: string): string {
  const tone = value.trim();
  if (tone.length < 1 || tone.length > 600) throw badRequest("invalid_roomy_tone", "El tono tiene que tener entre 1 y 600 caracteres.");
  return tone;
}

function normalizeLocale(value: string): string {
  const locale = value.trim();
  if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(locale)) throw badRequest("invalid_roomy_locale", "El idioma tiene que tener un código como es-AR o en.");
  return locale;
}

function configDto(row: ConfigRow | null) {
  if (!row) {
    return {
      enabled: ROOMY_DEFAULTS.enabled,
      defaultName: ROOMY_DEFAULTS.name,
      defaultTone: ROOMY_DEFAULTS.tone,
      defaultLocale: ROOMY_DEFAULTS.locale,
      hourlyReplyLimit: ROOMY_DEFAULTS.hourlyReplyLimit,
      dailyCostLimitUsd: ROOMY_DEFAULTS.dailyCostLimitUsd,
      hourlyWakeLimit: ROOMY_DEFAULTS.hourlyWakeLimit,
      updatedAt: null
    };
  }
  return {
    enabled: row.enabled,
    defaultName: row.default_name,
    defaultTone: row.default_tone,
    defaultLocale: row.default_locale,
    hourlyReplyLimit: row.hourly_reply_limit,
    dailyCostLimitUsd: Number(row.daily_cost_limit_usd),
    hourlyWakeLimit: row.hourly_wake_limit,
    updatedAt: row.updated_at
  };
}

async function configRow(q: Queryable, orgId: string): Promise<ConfigRow | null> {
  const [row] = await q.query<ConfigRow>("SELECT * FROM roomy_config WHERE org_id = $1", [orgId]);
  return row ?? null;
}

export async function getOrgConfig(q: Queryable, actor: Actor) {
  const owner = ownerOf(actor);
  return configDto(await configRow(q, owner.orgId));
}

function profileDto(row: ProfileRow) {
  return {
    id: row.id,
    enabled: row.enabled,
    nameOverride: row.name_override,
    toneOverride: row.tone_override,
    localeOverride: row.locale_override,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function threadDto(row: ThreadRow) {
  return {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastMessageAt: row.last_message_at
  };
}

function messageDto(row: MessageRow) {
  return {
    id: row.id,
    threadId: row.thread_id,
    role: row.role,
    turnId: row.turn_id,
    body: row.body,
    contextRoomId: row.context_room_id,
    metadata: row.metadata,
    createdAt: row.created_at
  };
}

function memoryDto(row: MemoryRow) {
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    sourceMessageId: row.source_message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface ConfirmationWakeDetails {
  roomId: string;
  roomName: string;
  agentId: string;
  agentName: string;
  reason: string;
  estimatedCostUsd: number;
}

function confirmationDto(row: ConfirmationRow, wake?: ConfirmationWakeDetails | null) {
  const expired = row.status === "pending" && row.expires_at.getTime() <= Date.now();
  return {
    id: row.id,
    threadId: row.thread_id,
    actionType: row.action_type,
    targetRoomId: row.target_room_id,
    summary: row.summary,
    payload: row.payload,
    payloadHash: row.payload_hash,
    status: expired ? "expired" : row.status,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
    ...(wake ? { wake } : {})
  };
}

function actionDto(row: ActionRow) {
  return {
    id: row.id,
    actor: "roomy" as const,
    onBehalfOfUserId: row.on_behalf_of_user_id,
    threadId: row.thread_id,
    messageId: row.message_id,
    requestKey: row.request_key,
    actionType: row.action_type,
    targetRoomId: row.target_room_id,
    targetType: row.target_type,
    targetId: row.target_id,
    status: row.status,
    summary: row.summary,
    argsHash: row.args_hash,
    confirmationId: row.confirmation_id,
    parentActionId: row.parent_action_id,
    resultSummary: row.result_summary,
    errorCode: row.error_code,
    costUsd: Number(row.cost_usd),
    createdAt: row.created_at,
    finishedAt: row.finished_at
  };
}

function wakeDto(row: WakeRow) {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    actionId: row.action_id,
    threadId: row.thread_id,
    roomId: row.room_id,
    agentId: row.agent_id,
    reason: row.reason,
    status: row.status,
    depth: row.depth,
    jobId: row.job_id,
    causeJobId: row.cause_job_id,
    estimatedCostUsd: Number(row.estimated_cost_usd),
    actualCostUsd: Number(row.actual_cost_usd),
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  };
}

export async function ensureProfile(q: Queryable, orgId: string, userId: string): Promise<ProfileRow> {
  await assertActiveUser(q, orgId, userId);
  const [row] = await q.query<ProfileRow>(
    `INSERT INTO roomy_profile (id, org_id, user_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, user_id) DO UPDATE SET updated_at = roomy_profile.updated_at
     RETURNING *`,
    [newId(), orgId, userId]
  );
  return row!;
}

export async function ensureThread(q: Queryable, orgId: string, userId: string): Promise<ThreadRow> {
  await assertActiveUser(q, orgId, userId);
  const [row] = await q.query<ThreadRow>(
    `INSERT INTO roomy_thread (id, org_id, user_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, user_id) DO UPDATE SET updated_at = roomy_thread.updated_at
     RETURNING *`,
    [newId(), orgId, userId]
  );
  return row!;
}

async function switchRows(q: Queryable, orgId: string, userId: string): Promise<Array<{ user_id: string | null; feature: RoomyFeature; enabled: boolean }>> {
  const rows = await q.query<{ user_id: string | null; feature: RoomyFeature; enabled: boolean }>(
    `SELECT user_id, feature, enabled
       FROM roomy_feature_switch
      WHERE org_id = $1 AND (user_id IS NULL OR user_id = $2)`,
    [orgId, userId]
  );
  return rows;
}

async function featuresFor(q: Queryable, orgId: string, userId: string, config: ConfigRow | null, profile: ProfileRow | null): Promise<Record<RoomyFeature, boolean>> {
  const result = emptyRoomyFeatures();
  if (!config?.enabled || !profile?.enabled) return result;
  const rows = await switchRows(q, orgId, userId);
  for (const feature of ROOMY_FEATURES) {
    const orgOn = rows.some((row) => row.user_id === null && row.feature === feature && row.enabled);
    const userOn = rows.some((row) => row.user_id === userId && row.feature === feature && row.enabled);
    result[feature] = orgOn && userOn;
  }
  return result;
}

async function effectiveSettings(q: Queryable, orgId: string, profile: ProfileRow | null) {
  const config = configDto(await configRow(q, orgId));
  return {
    name: profile?.name_override ?? config.defaultName,
    tone: profile?.tone_override ?? config.defaultTone,
    locale: profile?.locale_override ?? config.defaultLocale,
    hourlyReplyLimit: config.hourlyReplyLimit,
    dailyCostLimitUsd: config.dailyCostLimitUsd,
    hourlyWakeLimit: config.hourlyWakeLimit
  };
}

export interface MeDto {
  profile: ReturnType<typeof profileDto>;
  settings: Awaited<ReturnType<typeof effectiveSettings>>;
  features: Record<RoomyFeature, boolean>;
  thread: ReturnType<typeof threadDto>;
  orgEnabled: boolean;
}

export async function getMe(q: Queryable, actor: Actor): Promise<MeDto> {
  const owner = ownerOf(actor);
  const profile = await ensureProfile(q, owner.orgId, owner.userId);
  const thread = await ensureThread(q, owner.orgId, owner.userId);
  const config = await configRow(q, owner.orgId);
  return {
    profile: profileDto(profile),
    settings: await effectiveSettings(q, owner.orgId, profile),
    features: await featuresFor(q, owner.orgId, owner.userId, config, profile),
    thread: threadDto(thread),
    orgEnabled: config?.enabled ?? false
  };
}

export async function updateOwnFeatures(
  q: Queryable,
  actor: Actor,
  input: { features?: Partial<Record<RoomyFeature, boolean>> }
): Promise<MeDto> {
  const owner = ownerOf(actor);
  const config = await configRow(q, owner.orgId);
  if (!config?.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado en esta organización. Pedile al administrador que lo prenda.");
  const profile = await ensureProfile(q, owner.orgId, owner.userId);
  if (!profile.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado para esta persona. Pedile al administrador que lo prenda.");
  const orgFeatures = await getOrgFeatures(q, owner.orgId);
  if (input.features) {
    for (const feature of ROOMY_FEATURES) {
      const value = input.features[feature];
      if (value === undefined) continue;
      if (value && !orgFeatures[feature]) {
        throw new AppError(403, "roomy_feature_disabled", `La función "${feature}" no está habilitada en la organización. Pedile al administrador que la prenda.`);
      }
      await setFeature(q, owner.orgId, owner.userId, feature, value, owner.userId);
    }
  }
  return getMe(q, actor);
}

export async function updateOwnSettings(
  q: Queryable,
  actor: Actor,
  input: { nameOverride?: string | null; toneOverride?: string | null; localeOverride?: string | null }
): Promise<MeDto> {
  const owner = ownerOf(actor);
  const profile = await ensureProfile(q, owner.orgId, owner.userId);
  const name = input.nameOverride === undefined ? profile.name_override : input.nameOverride === null ? null : normalizeName(input.nameOverride);
  const tone = input.toneOverride === undefined ? profile.tone_override : input.toneOverride === null ? null : normalizeTone(input.toneOverride);
  const locale = input.localeOverride === undefined ? profile.locale_override : input.localeOverride === null ? null : normalizeLocale(input.localeOverride);
  await q.query(
    `UPDATE roomy_profile
        SET name_override = $3, tone_override = $4, locale_override = $5, updated_at = now()
      WHERE id = $1 AND org_id = $2`,
    [profile.id, owner.orgId, name, tone, locale]
  );
  return getMe(q, actor);
}

export interface OrgConfigInput {
  enabled?: boolean;
  defaultName?: string;
  defaultTone?: string;
  defaultLocale?: string;
  hourlyReplyLimit?: number;
  dailyCostLimitUsd?: number;
  hourlyWakeLimit?: number;
  features?: Partial<Record<RoomyFeature, boolean>>;
}

async function setFeature(q: Queryable, orgId: string, userId: string | null, feature: RoomyFeature, enabled: boolean, updatedBy: string): Promise<void> {
  if (!ROOMY_FEATURES.includes(feature)) throw badRequest("invalid_roomy_feature", "Esa función de Roomy no existe.");
  await q.query(
    `INSERT INTO roomy_feature_switch (id, org_id, user_id, feature, enabled, updated_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING`,
    [newId(), orgId, userId, feature, enabled, updatedBy]
  );
  await q.query(
    `UPDATE roomy_feature_switch
        SET enabled = $4, updated_by_user_id = $5, updated_at = now()
      WHERE org_id = $1 AND user_id IS NOT DISTINCT FROM $2 AND feature = $3`,
    [orgId, userId, feature, enabled, updatedBy]
  );
}

export async function getOrgFeatures(q: Queryable, orgId: string): Promise<Record<RoomyFeature, boolean>> {
  const result = emptyRoomyFeatures();
  const rows = await q.query<{ feature: RoomyFeature; enabled: boolean }>(
    "SELECT feature, enabled FROM roomy_feature_switch WHERE org_id = $1 AND user_id IS NULL",
    [orgId]
  );
  for (const row of rows) result[row.feature] = row.enabled;
  return result;
}

export async function getAdminConfig(q: Queryable, actor: Actor) {
  const owner = await requireRoomyAdmin(q, actor);
  return {
    config: configDto(await configRow(q, owner.orgId)),
    features: await getOrgFeatures(q, owner.orgId)
  };
}

export async function updateOrgConfig(q: Queryable, actor: Actor, input: OrgConfigInput) {
  const owner = await requireRoomyAdmin(q, actor);
  const current = await configRow(q, owner.orgId);
  const base = configDto(current);
  const next = {
    enabled: input.enabled ?? base.enabled,
    defaultName: input.defaultName === undefined ? base.defaultName : normalizeName(input.defaultName),
    defaultTone: input.defaultTone === undefined ? base.defaultTone : normalizeTone(input.defaultTone),
    defaultLocale: input.defaultLocale === undefined ? base.defaultLocale : normalizeLocale(input.defaultLocale),
    hourlyReplyLimit: input.hourlyReplyLimit ?? base.hourlyReplyLimit,
    dailyCostLimitUsd: input.dailyCostLimitUsd ?? base.dailyCostLimitUsd,
    hourlyWakeLimit: input.hourlyWakeLimit ?? base.hourlyWakeLimit
  };
  await q.query(
    `INSERT INTO roomy_config
       (org_id, enabled, default_name, default_tone, default_locale, hourly_reply_limit, daily_cost_limit_usd, hourly_wake_limit, updated_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (org_id) DO UPDATE SET
       enabled = excluded.enabled,
       default_name = excluded.default_name,
       default_tone = excluded.default_tone,
       default_locale = excluded.default_locale,
       hourly_reply_limit = excluded.hourly_reply_limit,
       daily_cost_limit_usd = excluded.daily_cost_limit_usd,
       hourly_wake_limit = excluded.hourly_wake_limit,
       updated_by_user_id = excluded.updated_by_user_id,
       updated_at = now()`,
    [owner.orgId, next.enabled, next.defaultName, next.defaultTone, next.defaultLocale,
      next.hourlyReplyLimit, next.dailyCostLimitUsd, next.hourlyWakeLimit, owner.userId]
  );
  if (input.features) {
    for (const feature of ROOMY_FEATURES) {
      const value = input.features[feature];
      if (value !== undefined) await setFeature(q, owner.orgId, null, feature, value, owner.userId);
    }
  }
  return getAdminConfig(q, actor);
}

export interface AdminUserDto {
  userId: string;
  name: string;
  email: string;
  enabled: boolean;
  nameOverride: string | null;
  toneOverride: string | null;
  localeOverride: string | null;
  features: Record<RoomyFeature, boolean>;
}

async function adminUserDto(q: Queryable, orgId: string, userId: string): Promise<AdminUserDto> {
  const [user] = await q.query<{ id: string; name: string; email: string }>(
    "SELECT id, name, email FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [userId, orgId]
  );
  if (!user) throw notFound("No encontramos a esa persona.");
  const [profile] = await q.query<ProfileRow>("SELECT * FROM roomy_profile WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  const rows = await switchRows(q, orgId, userId);
  const stored = new Map(rows.filter((row) => row.user_id === userId).map((row) => [row.feature, row.enabled]));
  const features = emptyRoomyFeatures();
  for (const feature of ROOMY_FEATURES) features[feature] = stored.get(feature) ?? false;
  return {
    userId: user.id,
    name: user.name,
    email: user.email,
    enabled: profile?.enabled ?? false,
    nameOverride: profile?.name_override ?? null,
    toneOverride: profile?.tone_override ?? null,
    localeOverride: profile?.locale_override ?? null,
    features
  };
}

export async function listRoomyUsers(q: Queryable, actor: Actor): Promise<AdminUserDto[]> {
  const owner = await requireRoomyAdmin(q, actor);
  const users = await q.query<{ id: string }>(
    "SELECT id FROM app_user WHERE org_id = $1 AND disabled_at IS NULL ORDER BY name, id",
    [owner.orgId]
  );
  return Promise.all(users.map((user) => adminUserDto(q, owner.orgId, user.id)));
}

export async function updateRoomyUser(
  q: Queryable,
  actor: Actor,
  targetUserId: string,
  input: { enabled?: boolean; features?: Partial<Record<RoomyFeature, boolean>> }
): Promise<AdminUserDto> {
  const owner = await requireRoomyAdmin(q, actor);
  const profile = await ensureProfile(q, owner.orgId, targetUserId);
  if (input.enabled !== undefined) {
    await q.query("UPDATE roomy_profile SET enabled = $2, updated_at = now() WHERE id = $1", [profile.id, input.enabled]);
    if (input.enabled) await ensureThread(q, owner.orgId, targetUserId);
  }
  if (input.features) {
    for (const feature of ROOMY_FEATURES) {
      const value = input.features[feature];
      if (value !== undefined) await setFeature(q, owner.orgId, targetUserId, feature, value, owner.userId);
    }
  }
  return adminUserDto(q, owner.orgId, targetUserId);
}

async function featureRow(q: Queryable, orgId: string, userId: string | null, feature: RoomyFeature): Promise<boolean> {
  const [row] = await q.query<{ enabled: boolean }>(
    "SELECT enabled FROM roomy_feature_switch WHERE org_id = $1 AND user_id IS NOT DISTINCT FROM $2 AND feature = $3",
    [orgId, userId, feature]
  );
  return row?.enabled ?? false;
}

export async function getEffectiveFeatures(q: Queryable, actor: Actor): Promise<Record<RoomyFeature, boolean>> {
  const owner = ownerOf(actor);
  const config = await configRow(q, owner.orgId);
  const [profile] = await q.query<ProfileRow>("SELECT * FROM roomy_profile WHERE org_id = $1 AND user_id = $2", [owner.orgId, owner.userId]);
  return featuresFor(q, owner.orgId, owner.userId, config, profile ?? null);
}

/**
 * Única guarda para habilitar una función de Roomy. Exige organización y persona activas,
 * y el interruptor de la función en ambos niveles. En la etapa 1 no hay funciones que la usen.
 */
export async function requireRoomyFeature(q: Queryable, actor: Actor, feature: RoomyFeature): Promise<void> {
  if (!ROOMY_FEATURES.includes(feature)) throw badRequest("invalid_roomy_feature", "Esa función de Roomy no existe.");
  const owner = ownerOf(actor);
  const config = await configRow(q, owner.orgId);
  if (!config?.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado en esta organización.");
  const [profile] = await q.query<ProfileRow>("SELECT * FROM roomy_profile WHERE org_id = $1 AND user_id = $2", [owner.orgId, owner.userId]);
  if (!profile?.enabled) throw new AppError(403, "roomy_disabled", "Roomy no está habilitado para esta persona.");
  const orgOn = await featureRow(q, owner.orgId, null, feature);
  const userOn = await featureRow(q, owner.orgId, owner.userId, feature);
  const enabled = orgOn && userOn;
  if (!enabled) {
    if (!orgOn) throw new AppError(403, "roomy_feature_disabled", `Roomy no tiene habilitada la función "${feature}" en esta organización. Pedile al administrador que la prenda.`);
    throw new AppError(403, "roomy_feature_disabled", `Roomy no tiene habilitada la función "${feature}" para vos. Podés prenderla en tus ajustes de Roomy.`);
  }
}

export interface AppendMessageInput {
  role: "user" | "assistant" | "event";
  body: string;
  turnId?: string;
  contextRoomId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function appendMessage(q: Queryable, actor: Actor, input: AppendMessageInput) {
  const owner = ownerOf(actor);
  if (!["user", "assistant", "event"].includes(input.role)) throw badRequest("invalid_roomy_role", "El tipo de mensaje no es válido.");
  if (typeof input.body !== "string" || input.body.length < 1 || input.body.length > 20000) {
    throw badRequest("invalid_roomy_message", "El mensaje tiene que tener entre 1 y 20000 caracteres.");
  }
  if (input.contextRoomId) await requireRoomAccess(q, ownerActor(owner), input.contextRoomId, "read");
  const thread = await ensureThread(q, owner.orgId, owner.userId);
  const turnId = input.turnId ?? newId();
  const [row] = await q.query<MessageRow>(
    `INSERT INTO roomy_message (id, thread_id, org_id, user_id, role, turn_id, body, context_room_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING *`,
    [newId(), thread.id, owner.orgId, owner.userId, input.role, turnId, input.body, input.contextRoomId ?? null,
      JSON.stringify(input.metadata ?? {})]
  );
  await q.query(
    "UPDATE roomy_thread SET last_message_at = now(), updated_at = now() WHERE id = $1 AND org_id = $2 AND user_id = $3",
    [thread.id, owner.orgId, owner.userId]
  );
  return messageDto(row!);
}

export async function listThreadMessages(q: Queryable, actor: Actor, limit = 50) {
  const owner = ownerOf(actor);
  const thread = await ensureThread(q, owner.orgId, owner.userId);
  const size = Math.min(Math.max(Math.trunc(limit), 1), 200);
  const rows = await q.query<MessageRow>(
    `SELECT * FROM roomy_message
      WHERE thread_id = $1 AND org_id = $2 AND user_id = $3
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [thread.id, owner.orgId, owner.userId, size]
  );
  return { thread: threadDto(thread), messages: rows.reverse().map(messageDto) };
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
  /\b(?:api[_-]?key|password|passwd|contraseña|secret|token)\s*(?:=|:|es)\s*\S{4,}/i
];

export interface AddMemoryInput {
  kind: "preference" | "fact" | "reminder";
  content: string;
  sourceMessageId?: string | null;
}

function normalizeMemoryContent(value: string): string {
  const content = value.trim();
  if (content.length < 1 || content.length > MAX_MEMORY) {
    throw badRequest("invalid_roomy_memory", "La memoria tiene que tener entre 1 y 2000 caracteres.");
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(content))) {
    throw badRequest("memory_secret_rejected", "No puedo guardar credenciales en la memoria. Cambiá el texto y probá de nuevo.");
  }
  return content;
}

export async function addMemory(q: Queryable, actor: Actor, input: AddMemoryInput) {
  const owner = ownerOf(actor);
  if (!["preference", "fact", "reminder"].includes(input.kind)) throw badRequest("invalid_roomy_memory_kind", "El tipo de memoria no es válido.");
  const content = normalizeMemoryContent(input.content);
  if (input.sourceMessageId) {
    const [source] = await q.query(
      `SELECT 1 FROM roomy_message m JOIN roomy_thread t ON t.id = m.thread_id
        WHERE m.id = $1 AND m.org_id = $2 AND m.user_id = $3 AND t.org_id = $2 AND t.user_id = $3`,
      [input.sourceMessageId, owner.orgId, owner.userId]
    );
    if (!source) throw notFound("No encontramos el mensaje de origen.");
  }
  await ensureProfile(q, owner.orgId, owner.userId);
  const [row] = await q.query<MemoryRow>(
    `INSERT INTO roomy_memory (id, org_id, user_id, kind, content, source_message_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [newId(), owner.orgId, owner.userId, input.kind, content, input.sourceMessageId ?? null]
  );
  return memoryDto(row!);
}

export async function listMemory(q: Queryable, actor: Actor) {
  const owner = ownerOf(actor);
  const rows = await q.query<MemoryRow>(
    "SELECT * FROM roomy_memory WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT 500",
    [owner.orgId, owner.userId]
  );
  return rows.map(memoryDto);
}

export async function forgetMemory(q: Queryable, actor: Actor, memoryId: string): Promise<void> {
  const owner = ownerOf(actor);
  const rows = await q.query(
    "DELETE FROM roomy_memory WHERE id = $1 AND org_id = $2 AND user_id = $3 RETURNING id",
    [memoryId, owner.orgId, owner.userId]
  );
  if (!rows.length) throw notFound("No encontramos ese recuerdo.");
}

export async function forgetAllMemory(q: Queryable, actor: Actor): Promise<number> {
  const owner = ownerOf(actor);
  const rows = await q.query(
    "DELETE FROM roomy_memory WHERE org_id = $1 AND user_id = $2 RETURNING id",
    [owner.orgId, owner.userId]
  );
  return rows.length;
}

export interface ProposeConfirmationInput {
  actionType: string;
  targetRoomId?: string | null;
  summary: string;
  payload: Record<string, unknown>;
  expiresAt: Date;
}

export async function proposeConfirmation(q: Queryable, actor: Actor, input: ProposeConfirmationInput) {
  const owner = ownerOf(actor);
  if (!/^[a-z][a-z0-9_.]{1,79}$/.test(input.actionType)) throw badRequest("invalid_roomy_action_type", "El tipo de acción no es válido.");
  if (input.summary.trim().length < 1 || input.summary.length > 1000) throw badRequest("invalid_roomy_confirmation", "El resumen tiene que tener entre 1 y 1000 caracteres.");
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) throw badRequest("invalid_roomy_confirmation", "El contenido a confirmar tiene que ser un objeto.");
  if (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime()) || input.expiresAt.getTime() <= Date.now()) {
    throw badRequest("invalid_roomy_expiry", "El vencimiento tiene que estar en el futuro.");
  }
  if (input.targetRoomId) await requireRoomAccess(q, ownerActor(owner), input.targetRoomId, "read");
  const thread = await ensureThread(q, owner.orgId, owner.userId);
  const hash = confirmationHash(input.payload);
  const [row] = await q.query<ConfirmationRow>(
    `INSERT INTO roomy_confirmation
       (id, org_id, user_id, thread_id, action_type, target_room_id, summary, payload, payload_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     RETURNING *`,
    [newId(), owner.orgId, owner.userId, thread.id, input.actionType, input.targetRoomId ?? null,
      input.summary.trim(), JSON.stringify(input.payload), hash, input.expiresAt]
  );
  return confirmationDto(row!);
}

export async function decideConfirmation(q: Queryable, actor: Actor, id: string, decision: "confirm" | "cancel", payloadHash?: string) {
  const owner = ownerOf(actor);
  const [row] = await q.query<ConfirmationRow>(
    "SELECT * FROM roomy_confirmation WHERE id = $1 AND org_id = $2 AND user_id = $3 FOR UPDATE",
    [id, owner.orgId, owner.userId]
  );
  if (!row) throw notFound("No encontramos esa confirmación.");
  if (row.status !== "pending") throw conflict("confirmation_not_pending", "La confirmación ya no está pendiente.");
  if (row.expires_at.getTime() <= Date.now()) throw conflict("confirmation_expired", "La confirmación venció. Pedí una nueva.");
  if (decision === "confirm") {
    if (!payloadHash || payloadHash !== row.payload_hash) {
      throw conflict("confirmation_changed", "Cambió algo de lo que ibas a confirmar. Revisalo de nuevo.");
    }
    const [updated] = await q.query<ConfirmationRow>(
      "UPDATE roomy_confirmation SET status = 'confirmed', decided_at = now() WHERE id = $1 AND org_id = $2 AND user_id = $3 RETURNING *",
      [id, owner.orgId, owner.userId]
    );
    return confirmationDto(updated!);
  }
  const [updated] = await q.query<ConfirmationRow>(
    "UPDATE roomy_confirmation SET status = 'cancelled', decided_at = now() WHERE id = $1 AND org_id = $2 AND user_id = $3 RETURNING *",
    [id, owner.orgId, owner.userId]
  );
  return confirmationDto(updated!);
}

export async function consumeConfirmation(q: Queryable, actor: Actor, id: string, payloadHash: string) {
  const owner = ownerOf(actor);
  const [row] = await q.query<ConfirmationRow>(
    "SELECT * FROM roomy_confirmation WHERE id = $1 AND org_id = $2 AND user_id = $3 FOR UPDATE",
    [id, owner.orgId, owner.userId]
  );
  if (!row) throw notFound("No encontramos esa confirmación.");
  if (row.status !== "confirmed" || row.consumed_at) throw conflict("confirmation_not_confirmed", "La confirmación no está lista para usarse.");
  if (row.expires_at.getTime() <= Date.now()) throw conflict("confirmation_expired", "La confirmación venció. Pedí una nueva.");
  if (payloadHash !== row.payload_hash) throw conflict("confirmation_changed", "Cambió algo de lo que ibas a confirmar. Revisalo de nuevo.");
  const [updated] = await q.query<ConfirmationRow>(
    "UPDATE roomy_confirmation SET status = 'consumed', consumed_at = now() WHERE id = $1 AND org_id = $2 AND user_id = $3 RETURNING *",
    [id, owner.orgId, owner.userId]
  );
  return confirmationDto(updated!);
}

export async function listOwnConfirmations(q: Queryable, actor: Actor, options: { limit?: number } = {}) {
  const owner = ownerOf(actor);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 200);
  const rows = await q.query<ConfirmationRow>(
    "SELECT * FROM roomy_confirmation WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3",
    [owner.orgId, owner.userId, limit]
  );
  const wakeDetails = new Map<string, ConfirmationWakeDetails>();
  const wakeRows = rows.filter((row) => row.action_type === "agent.wake" && row.payload && typeof row.payload === "object" && !Array.isArray(row.payload));
  if (wakeRows.length) {
    const roomIds = [...new Set(wakeRows.map((row) => String(row.payload.roomId ?? "")).filter((id) => isUuid(id)))];
    const agentIds = [...new Set(wakeRows.map((row) => String(row.payload.agentId ?? "")).filter((id) => isUuid(id)))];
    const rooms = roomIds.length
      ? await q.query<{ id: string; name: string }>("SELECT id, name FROM room WHERE org_id = $1 AND id = ANY($2::uuid[])", [owner.orgId, roomIds])
      : [];
    const agents = agentIds.length
      ? await q.query<{ id: string; name: string }>("SELECT id, name FROM agent WHERE org_id = $1 AND id = ANY($2::uuid[])", [owner.orgId, agentIds])
      : [];
    const roomNames = new Map(rooms.map((room) => [room.id, room.name]));
    const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
    for (const row of wakeRows) {
      const roomId = String(row.payload.roomId ?? "");
      const agentId = String(row.payload.agentId ?? "");
      if (!roomNames.has(roomId) || !agentNames.has(agentId)) continue;
      const estimated = Number(row.payload.estimatedCostUsd ?? 0);
      wakeDetails.set(row.id, {
        roomId,
        roomName: roomNames.get(roomId)!,
        agentId,
        agentName: agentNames.get(agentId)!,
        reason: String(row.payload.reason ?? ""),
        estimatedCostUsd: Number.isFinite(estimated) && estimated >= 0 ? estimated : 0
      });
    }
  }
  return rows.map((row) => confirmationDto(row, wakeDetails.get(row.id)));
}

export interface RecordActionInput {
  requestKey: string;
  actionType: string;
  messageId?: string | null;
  targetRoomId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  status?: "proposed" | "pending_confirmation";
  summary?: string;
  args: Record<string, unknown>;
  confirmationId?: string | null;
  parentActionId?: string | null;
  costUsd?: number;
}

function checkActionKey(value: string, label: string, max: number): string {
  const text = value.trim();
  if (text.length < 1 || text.length > max) throw badRequest("invalid_roomy_action", `${label} tiene que tener entre 1 y ${max} caracteres.`);
  return text;
}

export async function recordRoomyAction(q: Queryable, actor: Actor, input: RecordActionInput) {
  const owner = ownerOf(actor);
  const requestKey = checkActionKey(input.requestKey, "La clave de idempotencia", 200);
  if (!/^[a-z][a-z0-9_.]{1,79}$/.test(input.actionType)) throw badRequest("invalid_roomy_action_type", "El tipo de acción no es válido.");
  const status = input.status ?? "proposed";
  if (status !== "proposed" && status !== "pending_confirmation") {
    throw badRequest("invalid_roomy_action_status", "Una acción nueva sólo puede quedar propuesta o pendiente de confirmación.");
  }
  if (input.summary && input.summary.length > 1000) throw badRequest("invalid_roomy_action", "El resumen no puede superar 1000 caracteres.");
  if (!input.args || typeof input.args !== "object" || Array.isArray(input.args)) throw badRequest("invalid_roomy_action", "Los argumentos tienen que ser un objeto.");
  const costUsd = input.costUsd ?? 0;
  if (!Number.isFinite(costUsd) || costUsd < 0) throw badRequest("invalid_roomy_action", "El costo no puede ser negativo.");
  if (input.targetRoomId) await requireRoomAccess(q, ownerActor(owner), input.targetRoomId, "read");
  const thread = await ensureThread(q, owner.orgId, owner.userId);
  if (input.messageId) {
    const [message] = await q.query(
      "SELECT 1 FROM roomy_message WHERE id = $1 AND thread_id = $2 AND org_id = $3 AND user_id = $4",
      [input.messageId, thread.id, owner.orgId, owner.userId]
    );
    if (!message) throw notFound("No encontramos el mensaje.");
  }
  if (input.confirmationId) {
    const [confirmation] = await q.query(
      "SELECT 1 FROM roomy_confirmation WHERE id = $1 AND org_id = $2 AND user_id = $3",
      [input.confirmationId, owner.orgId, owner.userId]
    );
    if (!confirmation) throw notFound("No encontramos la confirmación.");
  }
  if (input.parentActionId) {
    const [parent] = await q.query(
      "SELECT 1 FROM roomy_action WHERE id = $1 AND org_id = $2 AND user_id = $3",
      [input.parentActionId, owner.orgId, owner.userId]
    );
    if (!parent) throw notFound("No encontramos la acción anterior.");
  }
  const argsHash = confirmationHash(input.args);
  const [inserted] = await q.query<ActionRow>(
    `INSERT INTO roomy_action
       (id, org_id, user_id, on_behalf_of_user_id, actor_kind, thread_id, message_id, request_key, action_type,
        target_room_id, target_type, target_id, status, summary, args_hash, confirmation_id, parent_action_id, cost_usd)
     VALUES ($1, $2, $3, $3, 'roomy', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (org_id, user_id, request_key) DO NOTHING
     RETURNING *`,
    [newId(), owner.orgId, owner.userId, thread.id, input.messageId ?? null, requestKey, input.actionType,
      input.targetRoomId ?? null, input.targetType ?? null, input.targetId ?? null, status, (input.summary ?? "").trim(),
      argsHash, input.confirmationId ?? null, input.parentActionId ?? null, costUsd]
  );
  if (inserted) return actionDto(inserted);
  const [existing] = await q.query<ActionRow>(
    "SELECT * FROM roomy_action WHERE org_id = $1 AND user_id = $2 AND request_key = $3",
    [owner.orgId, owner.userId, requestKey]
  );
  if (existing && (existing.action_type !== input.actionType || existing.args_hash !== argsHash || existing.status !== status)) {
    throw conflict("action_idempotency_conflict", "Esa clave ya se usó para otra acción. Usá una clave distinta.");
  }
  return actionDto(existing!);
}

export async function finishRoomyAction(
  q: Queryable,
  actor: Actor,
  id: string,
  input: { status: "executed" | "failed" | "cancelled" | "rejected"; resultSummary?: string; errorCode?: string | null; costUsd?: number; targetType?: string | null; targetId?: string | null }
) {
  const owner = ownerOf(actor);
  if (!ROOMY_TERMINAL_STATUSES.includes(input.status)) {
    throw badRequest("invalid_roomy_action_status", "El estado final de la acción no es válido.");
  }
  if (input.resultSummary && input.resultSummary.length > 1000) throw badRequest("invalid_roomy_action", "El resultado no puede superar 1000 caracteres.");
  const costUsd = input.costUsd ?? 0;
  if (!Number.isFinite(costUsd) || costUsd < 0) throw badRequest("invalid_roomy_action", "El costo no puede ser negativo.");
  const [updated] = await q.query<ActionRow>(
    `UPDATE roomy_action
        SET status = $4, result_summary = $5, error_code = $6, cost_usd = $7,
            target_type = coalesce($8, target_type), target_id = coalesce($9, target_id), finished_at = now()
      WHERE id = $1 AND org_id = $2 AND user_id = $3 AND status IN ('proposed', 'pending_confirmation', 'confirmed')
      RETURNING *`,
    [id, owner.orgId, owner.userId, input.status, (input.resultSummary ?? "").trim(), input.errorCode ?? null, costUsd,
      input.targetType ?? null, input.targetId ?? null]
  );
  if (updated) return actionDto(updated);
  const [existing] = await q.query("SELECT id FROM roomy_action WHERE id = $1 AND org_id = $2 AND user_id = $3", [id, owner.orgId, owner.userId]);
  if (!existing) throw notFound("No encontramos esa acción.");
  throw conflict("action_already_finished", "La acción ya tiene un resultado registrado.");
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  return Math.min(Math.max(Math.trunc(limit), 1), 500);
}

export async function listOwnActions(q: Queryable, actor: Actor, limit?: number) {
  const owner = ownerOf(actor);
  const rows = await q.query<ActionRow>(
    "SELECT * FROM roomy_action WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3",
    [owner.orgId, owner.userId, normalizeLimit(limit)]
  );
  return rows.map(actionDto);
}

export async function listOrgActions(q: Queryable, actor: Actor, filter: { userId?: string; limit?: number } = {}) {
  const owner = await requireRoomyAdmin(q, actor);
  if (filter.userId) await assertActiveUser(q, owner.orgId, filter.userId);
  const params: unknown[] = [owner.orgId];
  const where = ["org_id = $1"];
  if (filter.userId) where.push(`user_id = $${params.push(filter.userId)}`);
  params.push(normalizeLimit(filter.limit));
  const rows = await q.query<ActionRow>(
    `SELECT * FROM roomy_action WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params
  );
  return rows.map(actionDto);
}

export interface RecordWakeInput {
  actionId: string;
  roomId: string;
  agentId: string;
  reason: string;
  estimatedCostUsd?: number;
  idempotencyKey: string;
}

/**
 * Guarda una intención de despertar. No crea trabajos ni despierta agentes: eso llega en la etapa 5.
 * La base impide cadenas: depth siempre es 1 y no admite un despertar padre.
 */
export async function recordWakeIntent(q: Queryable, actor: Actor, input: RecordWakeInput) {
  const owner = ownerOf(actor);
  const idempotencyKey = checkActionKey(input.idempotencyKey, "La clave de idempotencia", 200);
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 1000) throw badRequest("invalid_roomy_wake", "El motivo tiene que tener entre 1 y 1000 caracteres.");
  const estimated = input.estimatedCostUsd ?? 0;
  if (!Number.isFinite(estimated) || estimated < 0) throw badRequest("invalid_roomy_wake", "El costo estimado no puede ser negativo.");
  const [action] = await q.query<ActionRow>(
    "SELECT * FROM roomy_action WHERE id = $1 AND org_id = $2 AND user_id = $3",
    [input.actionId, owner.orgId, owner.userId]
  );
  if (!action) throw notFound("No encontramos esa acción.");
  await requireRoomAccess(q, ownerActor(owner), input.roomId, "read");
  const [agent] = await q.query("SELECT 1 FROM agent WHERE id = $1 AND org_id = $2 AND archived_at IS NULL", [input.agentId, owner.orgId]);
  if (!agent) throw notFound("No encontramos ese agente.");
  const [inserted] = await q.query<WakeRow>(
    `INSERT INTO roomy_wake
       (id, org_id, owner_user_id, action_id, thread_id, room_id, agent_id, reason, status, estimated_cost_usd, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'proposed', $9, $10)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [newId(), owner.orgId, owner.userId, action.id, action.thread_id, input.roomId, input.agentId, reason, estimated, idempotencyKey]
  );
  if (inserted) return wakeDto(inserted);
  const [existing] = await q.query<WakeRow>(
    "SELECT * FROM roomy_wake WHERE org_id = $1 AND idempotency_key = $2",
    [owner.orgId, idempotencyKey]
  );
  if (existing && (
    existing.owner_user_id !== owner.userId || existing.action_id !== action.id || existing.room_id !== input.roomId ||
    existing.agent_id !== input.agentId || existing.reason !== reason || Number(existing.estimated_cost_usd) !== estimated
  )) {
    throw conflict("wake_idempotency_conflict", "Esa clave ya se usó para otro despertar. Usá una clave distinta.");
  }
  return wakeDto(existing!);
}

export async function getOwnUsage(q: Queryable, actor: Actor) {
  const owner = ownerOf(actor);
  const [usage] = await q.query<{
    calls: string;
    errors: string;
    input_tokens: string;
    output_tokens: string;
    cost_usd: string;
    today_calls: string;
    today_cost_usd: string;
    last_hour_calls: string;
    last_hour_replies: string;
    last_hour_wakes: string;
  }>(
    `SELECT count(*) AS calls,
            count(*) FILTER (WHERE status = 'error') AS errors,
            coalesce(sum(input_tokens), 0) AS input_tokens,
            coalesce(sum(output_tokens), 0) AS output_tokens,
            coalesce(sum(cost_usd), 0) AS cost_usd,
            count(*) FILTER (WHERE created_at >= date_trunc('day', now())) AS today_calls,
            coalesce(sum(cost_usd) FILTER (WHERE created_at >= date_trunc('day', now())), 0) AS today_cost_usd,
            count(*) FILTER (WHERE created_at >= now() - interval '1 hour') AS last_hour_calls,
            (SELECT count(*) FROM roomy_message msg JOIN roomy_thread t ON t.id = msg.thread_id
              WHERE t.org_id = $1 AND t.user_id = $2 AND msg.org_id = $1 AND msg.user_id = $2
                AND msg.role = 'assistant' AND msg.created_at >= now() - interval '1 hour') AS last_hour_replies,
            (SELECT count(*) FROM roomy_wake w
              WHERE w.org_id = $1 AND w.owner_user_id = $2 AND w.created_at >= now() - interval '1 hour'
                AND w.status IN ('queued', 'running', 'succeeded', 'failed')) AS last_hour_wakes
       FROM llm_usage
      WHERE org_id = $1 AND roomy_owner_user_id = $2`,
    [owner.orgId, owner.userId]
  );
  const [profile] = await q.query<ProfileRow>("SELECT * FROM roomy_profile WHERE org_id = $1 AND user_id = $2", [owner.orgId, owner.userId]);
  const settings = await effectiveSettings(q, owner.orgId, profile ?? null);
  const calls = Number(usage?.calls ?? 0);
  const todayCostUsd = Number(usage?.today_cost_usd ?? 0);
  const lastHourCalls = Number(usage?.last_hour_calls ?? 0);
  const lastHourReplies = Number(usage?.last_hour_replies ?? 0);
  const lastHourWakes = Number(usage?.last_hour_wakes ?? 0);
  return {
    calls,
    errors: Number(usage?.errors ?? 0),
    inputTokens: Number(usage?.input_tokens ?? 0),
    outputTokens: Number(usage?.output_tokens ?? 0),
    costUsd: Number(usage?.cost_usd ?? 0),
    todayCalls: Number(usage?.today_calls ?? 0),
    todayCostUsd,
    lastHourCalls,
    lastHourReplies,
    lastHourWakes,
    limits: {
      hourlyReplyLimit: settings.hourlyReplyLimit,
      dailyCostLimitUsd: settings.dailyCostLimitUsd,
      hourlyWakeLimit: settings.hourlyWakeLimit,
      remainingHourlyReplies: Math.max(0, settings.hourlyReplyLimit - lastHourReplies),
      remainingHourlyWakes: Math.max(0, settings.hourlyWakeLimit - lastHourWakes),
      remainingDailyUsd: Math.max(0, Number((settings.dailyCostLimitUsd - todayCostUsd).toFixed(6)))
    }
  };
}

// La lista se usa en pruebas de contrato para verificar que no se agregaron estados fuera del esquema.
export const roomyActionStatuses = ROOMY_ACTION_STATUSES;
