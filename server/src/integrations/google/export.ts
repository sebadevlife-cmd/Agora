import { badRequest } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import type { ToolContext } from "../../modules/tools/registry.ts";
import { GOOGLE_MIME, type GFile } from "./api.ts";
import { toolAccess } from "./delegate.ts";
import { GoogleEvents } from "./events.ts";
import { defaultTarget, renderDocHtml, renderSheetCsv, renderSlides, type ExportTarget } from "./exporter.ts";
import { googleFor } from "./integration.ts";
import { linkedFolder } from "./rooms.ts";

export interface ExportRow {
  id: string;
  room_id: string;
  artifact_id: string;
  revision_id: string | null;
  target: ExportTarget;
  google_file_id: string;
  web_view_link: string | null;
  on_behalf_of: string | null;
  exported_by_type: "human" | "agent";
  exported_by_id: string;
  created_at: Date;
  updated_at: Date;
}

export const toExportDto = (row: ExportRow, title = "") => ({
  id: row.id,
  roomId: row.room_id,
  artifactId: row.artifact_id,
  revisionId: row.revision_id,
  target: row.target,
  title,
  googleFileId: row.google_file_id,
  webViewLink: row.web_view_link,
  onBehalfOf: row.on_behalf_of,
  exportedBy: { type: row.exported_by_type, id: row.exported_by_id },
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString()
});

/**
 * Exporta una versión de la pieza. La misma pieza y destino reutilizan el archivo vinculado
 * (se actualiza su contenido); si un intento anterior se cortó después de crear el archivo,
 * appProperties.agoraExport evita duplicarlo.
 */
export async function exportArtifact(ctx: ToolContext, input: { artifactId?: string; revisionId?: string; target?: ExportTarget; folderId?: string; title?: string }) {
  const list = input.artifactId ? null : await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId);
  const artifact = input.artifactId ? await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, input.artifactId) : list?.[0];
  if (!artifact) throw badRequest("no_artifact", "La sala todavía no tiene una pieza para exportar.");
  const revision = input.revisionId
    ? await artifacts.getRevision(ctx.db, ctx.actor, ctx.roomId, artifact.id, input.revisionId)
    : artifact.currentRevision;
  if (!revision) throw badRequest("no_revision", "La pieza no tiene versiones.");
  const target = input.target ?? defaultTarget(artifact.type);
  const parents = await linkedFolder(ctx.db, ctx.roomId, input.folderId);
  const access = await toolAccess(ctx, ["drive_write"]);
  const api = googleFor(ctx.env).api;
  const title = input.title ?? artifact.title;
  const marker = `${artifact.id}:${target}`;

  const [existing] = await ctx.db.query<ExportRow>("SELECT * FROM google_export WHERE artifact_id = $1 AND target = $2", [artifact.id, target]);
  let file: GFile | null = null;
  if (existing) file = await api.getFile(access.token, existing.google_file_id);
  file ??= await api.findByAppProperty(access.token, "agoraExport", marker);
  const updated = Boolean(file);
  const appProperties = { agoraExport: marker, agoraRoom: ctx.roomId };

  if (target === "slides") {
    file = await api.writeSlides(access.token, { presentationId: file?.id, title, slides: renderSlides(artifact, revision), parents, appProperties });
  } else {
    const [content, contentType, mimeType] = target === "docs"
      ? [renderDocHtml(artifact, revision), "text/html", GOOGLE_MIME.doc]
      : [renderSheetCsv(artifact, revision), "text/csv", GOOGLE_MIME.sheet];
    file = file
      ? await api.updateFileContent(access.token, file.id, Buffer.from(content), contentType)
      : await api.createFile(access.token, { name: title, mimeType, parents, content: Buffer.from(content), contentType, appProperties });
  }

  const saved = await ctx.db.tx(async (q) => {
    const [row] = await q.query<ExportRow>(
      `INSERT INTO google_export (id, org_id, room_id, artifact_id, revision_id, target, google_file_id, web_view_link, connection_id, on_behalf_of, exported_by_type, exported_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (artifact_id, target) DO UPDATE SET revision_id = EXCLUDED.revision_id, google_file_id = EXCLUDED.google_file_id,
         web_view_link = EXCLUDED.web_view_link, connection_id = EXCLUDED.connection_id, on_behalf_of = EXCLUDED.on_behalf_of,
         exported_by_type = EXCLUDED.exported_by_type, exported_by_id = EXCLUDED.exported_by_id, updated_at = now()
       RETURNING *`,
      [newId(), ctx.actor.orgId, ctx.roomId, artifact.id, revision.id, target, file!.id, file!.webViewLink, access.connection.id,
        access.actingUserId, ctx.actor.principal.type, ctx.actor.principal.id]
    );
    const dto = toExportDto(row!, title);
    await emit(q, { orgId: ctx.actor.orgId, roomId: ctx.roomId, type: GoogleEvents.exportFinished, payload: { export: dto, updated, revisionLabel: revision.label }, actor: ctx.actor.principal });
    return dto;
  });
  return { export: saved, updated, url: saved.webViewLink };
}
