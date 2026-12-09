import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canDo, requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { GOOGLE_MIME, type GFile } from "./api.ts";
import type { ConnectionRow, GoogleAccess } from "./connections.ts";
import { GoogleEvents } from "./events.ts";
import { chunkSections, extractFile, fold, searchTerms, snippetFor } from "./extract.ts";
import { GoogleJobs, type GoogleIntegration } from "./integration.ts";

export interface LinkRow {
  id: string;
  org_id: string;
  room_id: string;
  connection_id: string;
  acting_user_id: string;
  kind: "folder" | "file" | "shared_drive";
  google_id: string;
  name: string;
  mime: string;
  web_view_link: string | null;
  status: "pending" | "syncing" | "ready" | "error" | "disconnected";
  last_error: string | null;
  item_count: number;
  last_synced_at: Date | null;
  created_by_type: "human" | "agent";
  created_by_id: string;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ItemRow {
  id: string;
  link_id: string;
  room_id: string;
  google_file_id: string;
  name: string;
  mime: string;
  parents: string[];
  revision_id: string;
  modified_at: Date | null;
  web_view_link: string | null;
  size: string | null;
  index_status: "pending" | "indexed" | "folder" | "unsupported" | "too_large" | "error";
  index_error: string | null;
  chunk_count: number;
  indexed_at: Date | null;
}

export interface LinkDto {
  id: string;
  roomId: string;
  kind: LinkRow["kind"];
  googleId: string;
  name: string;
  mime: string;
  webViewLink: string | null;
  status: LinkRow["status"];
  lastError: string | null;
  itemCount: number;
  lastSyncedAt: string | null;
  linkedBy: Principal;
  actingUserId: string;
  createdAt: string;
}

export const toLinkDto = (row: LinkRow): LinkDto => ({
  id: row.id,
  roomId: row.room_id,
  kind: row.kind,
  googleId: row.google_id,
  name: row.name,
  mime: row.mime,
  webViewLink: row.web_view_link,
  status: row.status,
  lastError: row.last_error,
  itemCount: row.item_count,
  lastSyncedAt: row.last_synced_at ? new Date(row.last_synced_at).toISOString() : null,
  linkedBy: { type: row.created_by_type, id: row.created_by_id },
  actingUserId: row.acting_user_id,
  createdAt: new Date(row.created_at).toISOString()
});

const toItemDto = (row: ItemRow) => ({
  id: row.id,
  linkId: row.link_id,
  googleFileId: row.google_file_id,
  name: row.name,
  mime: row.mime,
  revisionId: row.revision_id,
  modifiedAt: row.modified_at ? new Date(row.modified_at).toISOString() : null,
  webViewLink: row.web_view_link,
  size: row.size === null ? null : Number(row.size),
  indexStatus: row.index_status,
  indexError: row.index_error,
  chunkCount: row.chunk_count,
  indexedAt: row.indexed_at ? new Date(row.indexed_at).toISOString() : null
});

export interface Citation {
  n: number;
  linkId: string;
  itemId: string;
  googleFileId: string;
  name: string;
  mime: string;
  revisionId: string;
  anchor: Record<string, unknown>;
  anchorLabel: string;
  url: string | null;
  snippet: string;
  score: number;
}

/** Acepta el id o una URL de Drive/Docs/Sheets/Slides o de una unidad compartida. */
export function parseGoogleTarget(input: string): { id: string; hint: "folder" | "file" | "shared_drive" | null } {
  const value = input.trim();
  const patterns: Array<[RegExp, "folder" | "file" | "shared_drive" | null]> = [
    [/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)/, "folder"],
    [/drive\.google\.com\/drive\/(?:u\/\d+\/)?shared-drives\/([\w-]+)/, "shared_drive"],
    [/docs\.google\.com\/(?:document|spreadsheets|presentation)\/d\/([\w-]+)/, "file"],
    [/drive\.google\.com\/file\/d\/([\w-]+)/, "file"],
    [/[?&]id=([\w-]+)/, null]
  ];
  for (const [pattern, hint] of patterns) {
    const match = pattern.exec(value);
    if (match) return { id: match[1]!, hint };
  }
  if (/^[\w-]{1,200}$/.test(value)) return { id: value, hint: null };
  throw badRequest("invalid_google_target", "Pegá el enlace o el id de una carpeta, archivo o unidad compartida de Google Drive.");
}

const linkNotFound = () => notFound("No encontramos ese vínculo de Google Drive.");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export class DriveLinks {
  constructor(private readonly google: GoogleIntegration) {}

  private get api() {
    return this.google.api;
  }

  private get db(): Db {
    return this.google.runtime.db;
  }

  // --- Vínculos ------------------------------------------------------------------

  async list(q: Queryable, actor: Actor, roomId: string) {
    const { room } = await requireRoomAccess(q, actor, roomId);
    const rows = await q.query<LinkRow>("SELECT * FROM google_link WHERE room_id = $1 AND deleted_at IS NULL ORDER BY created_at", [room.id]);
    return rows.map(toLinkDto);
  }

  async loadLink(q: Queryable, roomId: string, linkId: string, forUpdate = false): Promise<LinkRow> {
    if (!isUuid(linkId)) throw linkNotFound();
    const [row] = await q.query<LinkRow>(
      `SELECT * FROM google_link WHERE id = $1 AND room_id = $2 AND deleted_at IS NULL${forUpdate ? " FOR UPDATE" : ""}`, [linkId, roomId]
    );
    if (!row) throw linkNotFound();
    return row;
  }

  async items(q: Queryable, actor: Actor, roomId: string, linkId: string) {
    const { room } = await requireRoomAccess(q, actor, roomId);
    const link = await this.loadLink(q, room.id, linkId);
    const rows = await q.query<ItemRow>("SELECT * FROM google_item WHERE link_id = $1 ORDER BY name", [link.id]);
    return { link: toLinkDto(link), items: rows.map(toItemDto) };
  }

  /** Vincular: sólo personas con rol de escritura y con su propio acceso a lo que vinculan. */
  async create(actor: Actor, roomId: string, input: { target: string; kind?: LinkRow["kind"] }) {
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede vincular su Google Drive a la sala.");
    const { room } = await requireRoomAccess(this.db, actor, roomId, "write");
    const parsed = parseGoogleTarget(input.target);
    const access = await this.google.connections.accessForUser(this.db, actor.orgId, actor.principal.id, ["drive_read"]);
    let kind = input.kind ?? parsed.hint;
    let name = "";
    let mime = "";
    let webViewLink: string | null = null;
    if (kind === "shared_drive" || (!kind && parsed.id.startsWith("0A"))) {
      const drive = await this.api.getSharedDrive(access.token, parsed.id);
      if (drive) {
        kind = "shared_drive";
        name = drive.name;
        mime = "application/vnd.google-apps.shared-drive";
        webViewLink = `https://drive.google.com/drive/folders/${drive.id}`;
      } else if (kind === "shared_drive") {
        throw notFound("No encontramos esa unidad compartida o no tenés acceso.");
      }
    }
    if (kind !== "shared_drive") {
      let file = await this.api.getFile(access.token, parsed.id);
      if (!file && !kind) {
        const drive = await this.api.getSharedDrive(access.token, parsed.id);
        if (drive) {
          kind = "shared_drive";
          name = drive.name;
          mime = "application/vnd.google-apps.shared-drive";
          webViewLink = `https://drive.google.com/drive/folders/${drive.id}`;
        }
      }
      if (kind !== "shared_drive") {
        if (!file) throw notFound("No encontramos ese elemento en Google Drive o no tenés acceso.");
        if (file.mimeType === GOOGLE_MIME.shortcut) throw badRequest("google_shortcut", "Vinculá el archivo original, no un acceso directo.");
        kind = file.mimeType === GOOGLE_MIME.folder ? "folder" : "file";
        ({ name, webViewLink } = file);
        mime = file.mimeType;
        file = null;
      }
    }

    return this.db.tx(async (q) => {
      await requireRoomAccess(q, actor, room.id, "write");
      const [existing] = await q.query<LinkRow>("SELECT * FROM google_link WHERE room_id = $1 AND google_id = $2 AND deleted_at IS NULL", [room.id, parsed.id]);
      if (existing) throw conflict("google_link_exists", "Ese elemento ya está vinculado a la sala.", { link: toLinkDto(existing) });
      const [row] = await q.query<LinkRow>(
        `INSERT INTO google_link (id, org_id, room_id, connection_id, acting_user_id, kind, google_id, name, mime, web_view_link, created_by_type, created_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [newId(), actor.orgId, room.id, access.connection.id, actor.principal.id, kind, parsed.id, name.slice(0, 300), mime, webViewLink,
          actor.principal.type, actor.principal.id]
      );
      const link = toLinkDto(row!);
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: GoogleEvents.linkAdded, payload: { link }, actor: actor.principal });
      const { job } = await this.google.runtime.queue.enqueueTx(q, {
        orgId: actor.orgId, roomId: room.id, kind: GoogleJobs.linkSync, idempotencyKey: `link:${row!.id}:initial`,
        payload: { linkId: row!.id }, createdBy: actor.principal
      });
      return { link, jobId: job.id };
    });
  }

  async remove(actor: Actor, roomId: string, linkId: string) {
    await this.db.tx(async (q) => {
      const { room, role } = await requireRoomAccess(q, actor, roomId, "write");
      const link = await this.loadLink(q, room.id, linkId, true);
      const mine = link.created_by_type === actor.principal.type && link.created_by_id === actor.principal.id;
      if (!mine && !canDo(role, "manage")) throw forbidden("Sólo quien vinculó la carpeta o quien es dueño de la sala puede desvincularla.");
      await q.query("UPDATE google_link SET deleted_at = now(), updated_at = now() WHERE id = $1", [link.id]);
      await q.query("DELETE FROM google_item WHERE link_id = $1", [link.id]);
      await emit(q, { orgId: actor.orgId, roomId: room.id, type: GoogleEvents.linkRemoved, payload: { linkId: link.id }, actor: actor.principal });
    });
  }

  async requestRefresh(actor: Actor, roomId: string, linkId: string) {
    return this.db.tx(async (q) => {
      const { room } = await requireRoomAccess(q, actor, roomId, "write");
      const link = await this.loadLink(q, room.id, linkId);
      if (link.status === "disconnected") {
        throw conflict("google_link_disconnected", "Quien vinculó esta carpeta desconectó su cuenta de Google. Volvé a vincularla.");
      }
      const { job, created } = await this.google.runtime.queue.enqueueTx(q, {
        orgId: actor.orgId, roomId: room.id, kind: GoogleJobs.linkSync,
        idempotencyKey: `link:${link.id}:refresh:${Math.floor(Date.now() / 10_000)}`, payload: { linkId: link.id }, createdBy: actor.principal
      });
      return { link: toLinkDto(link), jobId: job.id, created };
    });
  }

  // --- Sincronización completa de un vínculo ------------------------------------

  private async linkAccess(link: LinkRow): Promise<GoogleAccess> {
    const [connection] = await this.db.query<ConnectionRow>("SELECT * FROM google_connection WHERE id = $1", [link.connection_id]);
    if (!connection) throw new AppError(409, "google_reconnect_required", "La conexión de Google de este vínculo ya no existe.");
    return this.google.connections.accessFor(this.db, connection, link.acting_user_id, ["drive_read"]);
  }

  private async stillMember(link: LinkRow): Promise<boolean> {
    const rows = await this.db.query(
      "SELECT 1 FROM room_membership WHERE room_id = $1 AND principal_type = 'human' AND principal_id = $2", [link.room_id, link.acting_user_id]
    );
    return rows.length > 0;
  }

  private async setLinkStatus(q: Queryable, linkId: string, status: LinkRow["status"], error: string | null, extra: { synced?: boolean } = {}) {
    const [row] = await q.query<LinkRow>(
      `UPDATE google_link SET status = $2, last_error = $3,
              item_count = (SELECT count(*)::int FROM google_item WHERE link_id = $1 AND index_status <> 'folder'),
              last_synced_at = CASE WHEN $4 THEN now() ELSE last_synced_at END, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [linkId, status, error, extra.synced ?? false]
    );
    return row!;
  }

  private async purgeLink(link: LinkRow, status: LinkRow["status"], reason: string) {
    await this.db.tx(async (q) => {
      const removed = await q.query<{ google_file_id: string }>("DELETE FROM google_item WHERE link_id = $1 RETURNING google_file_id", [link.id]);
      const row = await this.setLinkStatus(q, link.id, status, reason);
      await emit(q, {
        orgId: link.org_id, roomId: link.room_id, type: GoogleEvents.syncFinished,
        payload: { link: toLinkDto(row), source: "sync", indexed: 0, unchanged: 0, removed: removed.length, failed: 0, status }, actor: { type: "system", id: null }
      });
    });
  }

  /** Recorre el vínculo con los permisos de quien lo creó, indexa lo nuevo o cambiado y saca lo que ya no ve. */
  async sync(linkId: string, progress?: (message: string) => Promise<void>) {
    const [link] = await this.db.query<LinkRow>("SELECT * FROM google_link WHERE id = $1 AND deleted_at IS NULL", [linkId]);
    if (!link) return { skipped: "link_not_found" };
    if (link.status === "disconnected") return { skipped: "disconnected" };
    if (!(await this.stillMember(link))) {
      await this.purgeLink(link, "error", "Quien vinculó esta carpeta ya no está en la sala.");
      return { skipped: "linker_left_room" };
    }
    await this.db.query("UPDATE google_link SET status = 'syncing', updated_at = now() WHERE id = $1", [link.id]);
    let access: GoogleAccess;
    try {
      access = await this.linkAccess(link);
    } catch (error) {
      if (error instanceof AppError && error.statusCode < 500) {
        await this.db.tx((q) => this.setLinkStatus(q, link.id, "error", error.message));
      }
      throw error;
    }
    await this.ensureSyncState(access);

    const files = await this.walk(access, link);
    if (files === null) {
      await this.purgeLink(link, "error", "Ya no hay acceso a este elemento de Google Drive.");
      return { removedAll: true };
    }
    const existing = new Map((await this.db.query<ItemRow>("SELECT * FROM google_item WHERE link_id = $1", [link.id])).map((row) => [row.google_file_id, row]));
    const counts = { indexed: 0, unchanged: 0, removed: 0, failed: 0 };
    for (const [index, file] of files.entries()) {
      if (progress && index % 20 === 0) await progress(`Indexando ${index + 1} de ${files.length}`);
      const result = await this.upsertItem(link, access, file, existing.get(file.id));
      counts[result] += 1;
      existing.delete(file.id);
    }
    for (const stale of existing.values()) {
      await this.removeItem(link, stale);
      counts.removed += 1;
    }
    await this.db.tx(async (q) => {
      const row = await this.setLinkStatus(q, link.id, "ready", null, { synced: true });
      await emit(q, {
        orgId: link.org_id, roomId: link.room_id, type: GoogleEvents.syncFinished,
        payload: { link: toLinkDto(row), source: "sync", ...counts }, actor: { type: "system", id: null }
      });
    });
    return counts;
  }

  /** null = el elemento raíz ya no es accesible. */
  private async walk(access: GoogleAccess, link: LinkRow): Promise<GFile[] | null> {
    const max = this.google.settings.maxItemsPerLink;
    if (link.kind === "file") {
      const file = await this.api.getFile(access.token, link.google_id);
      return file && !file.trashed ? [file] : null;
    }
    if (link.kind === "shared_drive") {
      if (!(await this.api.getSharedDrive(access.token, link.google_id))) return null;
    } else {
      const root = await this.api.getFile(access.token, link.google_id);
      if (!root || root.trashed) return null;
    }
    const out: GFile[] = [];
    const driveId = link.kind === "shared_drive" ? link.google_id : null;
    let frontier = [link.google_id];
    for (let depth = 0; depth <= this.google.settings.maxDepth && frontier.length && out.length < max; depth += 1) {
      const next: string[] = [];
      for (const folderId of frontier) {
        for (const child of await this.api.listChildren(access.token, folderId, driveId)) {
          if (child.trashed || child.mimeType === GOOGLE_MIME.shortcut) continue;
          out.push(child);
          if (child.mimeType === GOOGLE_MIME.folder) next.push(child.id);
          if (out.length >= max) break;
        }
        if (out.length >= max) break;
      }
      frontier = next;
    }
    return out;
  }

  private async upsertItem(link: LinkRow, access: GoogleAccess, file: GFile, current: ItemRow | undefined): Promise<"indexed" | "unchanged" | "failed"> {
    const isFolder = file.mimeType === GOOGLE_MIME.folder;
    const changed = !current || current.revision_id !== file.revisionId || current.index_status === "pending" || current.index_status === "error";
    if (!changed) {
      if (current.name !== file.name || current.parents.join(",") !== file.parents.join(",")) {
        await this.db.query("UPDATE google_item SET name = $2, parents = $3, updated_at = now() WHERE id = $1", [current.id, file.name, file.parents]);
        await this.db.query("UPDATE google_chunk SET tsv = to_tsvector('simple', $2 || ' ' || anchor_label || ' ' || content) WHERE item_id = $1", [current.id, fold(file.name)]);
      }
      return "unchanged";
    }
    let extraction: Awaited<ReturnType<typeof extractFile>> | { status: "error"; reason: string };
    try {
      extraction = isFolder ? { status: "folder", reason: "" } : await extractFile(this.api, access.token, file, this.google.settings);
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
      extraction = { status: "error", reason: error.message };
    }
    const chunks = extraction.status === "indexed" ? chunkSections(extraction.sections) : [];
    await this.db.tx(async (q) => {
      const [item] = await q.query<ItemRow>(
        `INSERT INTO google_item (id, link_id, room_id, google_file_id, name, mime, parents, revision_id, modified_at, web_view_link, size, index_status, index_error, chunk_count, indexed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, CASE WHEN $12 = 'indexed' THEN now() END)
         ON CONFLICT (link_id, google_file_id) DO UPDATE SET
           name = EXCLUDED.name, mime = EXCLUDED.mime, parents = EXCLUDED.parents, revision_id = EXCLUDED.revision_id,
           modified_at = EXCLUDED.modified_at, web_view_link = EXCLUDED.web_view_link, size = EXCLUDED.size,
           index_status = EXCLUDED.index_status, index_error = EXCLUDED.index_error, chunk_count = EXCLUDED.chunk_count,
           indexed_at = EXCLUDED.indexed_at, updated_at = now()
         RETURNING *`,
        [newId(), link.id, link.room_id, file.id, file.name.slice(0, 500), file.mimeType, file.parents, file.revisionId,
          file.modifiedTime || null, file.webViewLink, file.size ?? null, extraction.status,
          "reason" in extraction && extraction.reason ? extraction.reason : null, chunks.length]
      );
      await q.query("DELETE FROM google_chunk WHERE item_id = $1", [item!.id]);
      for (const chunk of chunks) {
        await q.query(
          `INSERT INTO google_chunk (id, item_id, room_id, google_file_id, revision_id, position, anchor, anchor_label, web_view_link, content, tsv)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, to_tsvector('simple', $11))`,
          [newId(), item!.id, link.room_id, file.id, file.revisionId, chunk.position, json(chunk.anchor), chunk.label,
            chunk.url ?? file.webViewLink, chunk.content, `${fold(file.name)} ${fold(chunk.label)} ${fold(chunk.content)}`]
        );
      }
      if (!isFolder) {
        await emit(q, {
          orgId: link.org_id, roomId: link.room_id, type: GoogleEvents.fileIndexed,
          payload: { linkId: link.id, item: toItemDto(item!) }, actor: { type: "system", id: null }
        });
      }
    });
    return extraction.status === "error" ? "failed" : "indexed";
  }

  private async removeItem(link: Pick<LinkRow, "id" | "org_id" | "room_id">, item: Pick<ItemRow, "id" | "google_file_id" | "mime" | "name">) {
    await this.db.tx(async (q) => {
      const removed = await q.query("DELETE FROM google_item WHERE id = $1 RETURNING id", [item.id]);
      if (removed.length && item.mime !== GOOGLE_MIME.folder) {
        await emit(q, {
          orgId: link.org_id, roomId: link.room_id, type: GoogleEvents.fileRemoved,
          payload: { linkId: link.id, itemId: item.id, googleFileId: item.google_file_id, name: item.name }, actor: { type: "system", id: null }
        });
      }
    });
  }

  // --- Changes API (incremental) -------------------------------------------------

  async ensureSyncState(access: GoogleAccess) {
    const [state] = await this.db.query<{ page_token: string; channel_id: string | null; channel_expires_at: Date | null }>(
      "SELECT page_token, channel_id, channel_expires_at FROM google_sync_state WHERE connection_id = $1 AND acting_user_id = $2",
      [access.connection.id, access.actingUserId]
    );
    let pageToken = state?.page_token;
    if (!pageToken) {
      pageToken = await this.api.startPageToken(access.token);
      await this.db.query(
        `INSERT INTO google_sync_state (connection_id, acting_user_id, page_token) VALUES ($1, $2, $3)
         ON CONFLICT (connection_id, acting_user_id) DO NOTHING`,
        [access.connection.id, access.actingUserId, pageToken]
      );
      this.scheduleChanges(access.connection.org_id, access.connection.id, access.actingUserId).catch(() => undefined);
    }
    await this.ensureWatch(access, pageToken, state?.channel_id ?? null, state?.channel_expires_at ?? null);
  }

  /** Canal push de Drive (changes.watch) si hay GOOGLE_WEBHOOK_URL; se renueva antes de vencer. */
  private async ensureWatch(access: GoogleAccess, pageToken: string, channelId: string | null, expiresAt: Date | null) {
    const address = this.google.settings.webhookUrl;
    if (!address) return;
    if (channelId && expiresAt && new Date(expiresAt).getTime() > Date.now() + 86_400_000) return;
    const id = newId();
    const token = randomBytes(24).toString("base64url");
    const result = await this.api.watchChanges(access.token, pageToken, { id, address, token, expirationMs: 6 * 86_400_000 });
    await this.db.query(
      `UPDATE google_sync_state SET channel_id = $3, channel_token_hash = $4, channel_resource_id = $5, channel_expires_at = $6, updated_at = now()
        WHERE connection_id = $1 AND acting_user_id = $2`,
      [access.connection.id, access.actingUserId, id, sha256(token), result.resourceId, new Date(Number(result.expiration))]
    );
  }

  /** Programa el próximo sondeo de cambios (el trabajo se reprograma solo mientras haya vínculos). */
  async scheduleChanges(orgId: string, connectionId: string, actingUserId: string, delayMs = this.google.settings.syncIntervalMs) {
    if (!this.google.runtime.env.autorun) return;
    const runAt = new Date(Date.now() + delayMs);
    await this.google.runtime.queue.enqueue({
      orgId, kind: GoogleJobs.driveChanges, idempotencyKey: `changes:${connectionId}:${actingUserId}:${Math.floor(runAt.getTime() / delayMs)}`,
      payload: { connectionId, actingUserId }, runAt, maxAttempts: 3
    });
  }

  /** Notificación push: valida canal y token y encola el sondeo de cambios. */
  async handlePush(headers: { channelId?: string; token?: string; state?: string; messageNumber?: string }) {
    if (!headers.channelId || !isUuid(headers.channelId) || !headers.token) return false;
    const [state] = await this.db.query<{ connection_id: string; acting_user_id: string; channel_token_hash: string; org_id: string }>(
      `SELECT s.connection_id, s.acting_user_id, s.channel_token_hash, c.org_id FROM google_sync_state s
         JOIN google_connection c ON c.id = s.connection_id WHERE s.channel_id = $1`,
      [headers.channelId]
    );
    if (!state) return false;
    const given = Buffer.from(sha256(headers.token));
    const expected = Buffer.from(state.channel_token_hash);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    if (headers.state === "sync") return true;
    await this.google.runtime.queue.enqueue({
      orgId: state.org_id, kind: GoogleJobs.driveChanges,
      idempotencyKey: `push:${headers.channelId}:${headers.messageNumber ?? Date.now()}`,
      payload: { connectionId: state.connection_id, actingUserId: state.acting_user_id }, maxAttempts: 3
    });
    return true;
  }

  /**
   * Aplica la Changes API desde el último pageToken: lo borrado, enviado a la papelera o
   * dejado de compartir sale del índice; lo modificado se reindexa; lo nuevo dentro de una
   * carpeta vinculada se suma.
   */
  async applyChanges(connectionId: string, actingUserId: string) {
    const [connection] = await this.db.query<ConnectionRow>("SELECT * FROM google_connection WHERE id = $1", [connectionId]);
    const [state] = await this.db.query<{ page_token: string }>(
      "SELECT page_token FROM google_sync_state WHERE connection_id = $1 AND acting_user_id = $2", [connectionId, actingUserId]
    );
    if (!connection || !state) return { skipped: "no_state" };
    const links = await this.db.query<LinkRow>(
      "SELECT * FROM google_link WHERE connection_id = $1 AND acting_user_id = $2 AND deleted_at IS NULL AND status <> 'disconnected'",
      [connectionId, actingUserId]
    );
    if (!links.length) return { skipped: "no_links" };
    const access = await this.google.connections.accessFor(this.db, connection, actingUserId, ["drive_read"]);

    const changes = [];
    let pageToken: string | null = state.page_token;
    let newStart: string | null = null;
    while (pageToken) {
      const page = await this.api.listChanges(access.token, pageToken);
      changes.push(...page.changes);
      pageToken = page.nextPageToken;
      newStart = page.newStartPageToken ?? newStart;
    }

    const byLink = new Map(links.map((link) => [link.id, link]));
    const stats = new Map<string, { indexed: number; removed: number; unchanged: number; failed: number }>();
    const bump = (linkId: string, key: "indexed" | "removed" | "unchanged" | "failed") => {
      const entry = stats.get(linkId) ?? { indexed: 0, removed: 0, unchanged: 0, failed: 0 };
      entry[key] += 1;
      stats.set(linkId, entry);
    };

    for (const change of changes) {
      const file = change.removed || !change.file || change.file.trashed ? null : change.file;
      const rootLinks = links.filter((link) => link.google_id === change.fileId);
      if (!file) {
        for (const link of rootLinks) {
          await this.purgeLink(link, "error", "Ya no hay acceso a este elemento de Google Drive.");
          byLink.delete(link.id);
        }
      }
      const items = await this.db.query<ItemRow>(
        `SELECT i.* FROM google_item i WHERE i.google_file_id = $1 AND i.link_id = ANY($2::uuid[])`,
        [change.fileId, [...byLink.keys()]]
      );
      if (!file) {
        for (const item of items) {
          await this.removeItem(byLink.get(item.link_id)!, item);
          await this.removeDescendants(byLink.get(item.link_id)!, item.google_file_id);
          bump(item.link_id, "removed");
        }
        continue;
      }
      for (const link of byLink.values()) {
        if (link.kind === "file") {
          if (link.google_id === file.id) {
            const item = items.find((row) => row.link_id === link.id);
            bump(link.id, await this.upsertItem(link, access, file, item));
          }
          continue;
        }
        const item = items.find((row) => row.link_id === link.id);
        const inside = await this.isInside(link, file);
        if (item && !inside) {
          await this.removeItem(link, item);
          await this.removeDescendants(link, item.google_file_id);
          bump(link.id, "removed");
        } else if (inside) {
          bump(link.id, await this.upsertItem(link, access, file, item));
        }
      }
    }

    await this.db.query(
      "UPDATE google_sync_state SET page_token = $3, last_polled_at = now(), updated_at = now() WHERE connection_id = $1 AND acting_user_id = $2",
      [connectionId, actingUserId, newStart ?? state.page_token]
    );
    for (const [linkId, counts] of stats) {
      const link = byLink.get(linkId);
      if (!link) continue;
      await this.db.tx(async (q) => {
        const row = await this.setLinkStatus(q, link.id, "ready", null, { synced: true });
        await emit(q, {
          orgId: link.org_id, roomId: link.room_id, type: GoogleEvents.syncFinished,
          payload: { link: toLinkDto(row), source: "changes", ...counts }, actor: { type: "system", id: null }
        });
      });
    }
    await this.ensureWatch(access, newStart ?? state.page_token, null, null).catch(() => undefined);
    return { changes: changes.length, links: stats.size };
  }

  private async isInside(link: LinkRow, file: GFile): Promise<boolean> {
    if (link.kind === "shared_drive" && file.driveId === link.google_id) return true;
    if (file.parents.includes(link.google_id)) return true;
    const rows = await this.db.query(
      "SELECT 1 FROM google_item WHERE link_id = $1 AND index_status = 'folder' AND google_file_id = ANY($2::text[]) AND google_file_id <> $3 LIMIT 1",
      [link.id, file.parents, file.id]
    );
    return rows.length > 0;
  }

  private async removeDescendants(link: LinkRow, folderId: string, depth = 0) {
    if (depth > 20) return;
    const children = await this.db.query<ItemRow>("SELECT * FROM google_item WHERE link_id = $1 AND $2 = ANY(parents)", [link.id, folderId]);
    for (const child of children) {
      await this.removeItem(link, child);
      if (child.mime === GOOGLE_MIME.folder) await this.removeDescendants(link, child.google_file_id, depth + 1);
    }
  }

  /** Al desconectar una cuenta: sus vínculos dejan de verse y su índice se borra. */
  async disconnectLinks(q: Queryable, connection: ConnectionRow, actingUserId: string | null) {
    const links = await q.query<LinkRow>(
      `UPDATE google_link SET status = 'disconnected', item_count = 0, last_error = $3, updated_at = now()
        WHERE connection_id = $1 AND ($2::uuid IS NULL OR acting_user_id = $2) AND deleted_at IS NULL RETURNING *`,
      [connection.id, actingUserId, "La cuenta de Google se desconectó."]
    );
    for (const link of links) {
      await q.query("DELETE FROM google_item WHERE link_id = $1", [link.id]);
      await emit(q, {
        orgId: link.org_id, roomId: link.room_id, type: GoogleEvents.syncFinished,
        payload: { link: toLinkDto(link), source: "disconnect", indexed: 0, unchanged: 0, removed: link.item_count, failed: 0, status: "disconnected" },
        actor: { type: "system", id: null }
      });
    }
    await q.query("DELETE FROM google_sync_state WHERE connection_id = $1 AND ($2::uuid IS NULL OR acting_user_id = $2)", [connection.id, actingUserId]);
  }

  // --- Búsqueda con citas ---------------------------------------------------------

  searchRoom(q: Queryable, roomId: string, query: string, limit = 8): Promise<Citation[]> {
    return searchIndex(q, roomId, query, limit);
  }

  async search(q: Queryable, actor: Actor, roomId: string, query: string, limit = 8) {
    const { room } = await requireRoomAccess(q, actor, roomId);
    return searchIndex(q, room.id, query, limit);
  }
}

/** Sólo lo indexado en vínculos vigentes de esta sala. */
export async function searchIndex(q: Queryable, roomId: string, query: string, limit = 8): Promise<Citation[]> {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const tsquery = terms.map((term) => `${term}:*`).join(" | ");
  const rows = await q.query<{
    id: string; item_id: string; link_id: string; google_file_id: string; name: string; mime: string; revision_id: string;
    anchor: Record<string, unknown>; anchor_label: string; web_view_link: string | null; content: string; score: number;
  }>(
    `SELECT c.id, c.item_id, i.link_id, c.google_file_id, i.name, i.mime, c.revision_id, c.anchor, c.anchor_label, c.web_view_link, c.content,
            ts_rank(c.tsv, to_tsquery('simple', $2)) AS score
       FROM google_chunk c
       JOIN google_item i ON i.id = c.item_id
       JOIN google_link l ON l.id = i.link_id
      WHERE c.room_id = $1 AND l.room_id = $1 AND l.deleted_at IS NULL AND l.status <> 'disconnected'
        AND c.tsv @@ to_tsquery('simple', $2)
      ORDER BY score DESC, i.name, c.position
      LIMIT $3`,
    [roomId, tsquery, Math.min(Math.max(limit, 1), 50)]
  );
  return rows.map((row, index) => ({
    n: index + 1,
    linkId: row.link_id,
    itemId: row.item_id,
    googleFileId: row.google_file_id,
    name: row.name,
    mime: row.mime,
    revisionId: row.revision_id,
    anchor: row.anchor,
    anchorLabel: row.anchor_label,
    url: row.web_view_link,
    snippet: snippetFor(row.content, terms),
    score: Number(Number(row.score).toFixed(4))
  }));
}

export const formatCitations = (citations: Citation[]) =>
  citations.map((c) => `[${c.n}] «${c.name}»${c.anchorLabel ? ` (${c.anchorLabel})` : ""}: ${c.snippet}${c.url ? ` — ${c.url}` : ""}`).join("\n");
