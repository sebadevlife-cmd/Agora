import { z } from "zod";
import "./inventory.ts";
import { AppError, badRequest, forbidden } from "../../lib/errors.ts";
import * as artifacts from "../artifacts/service.ts";
import * as messages from "../messages/service.ts";
import { applyArtifactPatch, sameContent } from "./patch.ts";
import { registerTool, type ToolContext } from "./registry.ts";

async function resolveArtifact(ctx: ToolContext, artifactId: string | undefined) {
  if (artifactId) return artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, artifactId);
  const [first] = await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId);
  if (!first) throw badRequest("no_artifact", "La sala todavía no tiene una pieza en la mesa de trabajo.");
  return first;
}

registerTool({
  id: "artifact.read",
  name: "Leer la pieza",
  description: "Lee la pieza de la mesa de trabajo (la principal o la indicada) y su versión vigente.",
  category: "artifact",
  risk: "read",
  input: z.object({
    artifactId: z.string().uuid().optional(),
    revisionId: z.string().uuid().optional()
  }),
  async handler(input, ctx) {
    const artifact = await resolveArtifact(ctx, input.artifactId);
    const revision = input.revisionId
      ? await artifacts.getRevision(ctx.db, ctx.actor, ctx.roomId, artifact.id, input.revisionId)
      : artifact.currentRevision;
    return {
      data: { artifact: { id: artifact.id, type: artifact.type, title: artifact.title }, revision },
      artifactId: artifact.id,
      revisionId: revision?.id ?? null,
      summary: `Leí «${artifact.title}» (${revision?.label ?? "sin versión"}).`
    };
  }
});

registerTool({
  id: "artifact.propose_revision",
  name: "Proponer una versión",
  description:
    "Crea una nueva versión de la pieza aplicando un parche (campos a cambiar; en documentos, addPoints suma puntos) o un contenido completo. Usa baseRevisionId para concurrencia optimista.",
  category: "artifact",
  risk: "write",
  input: z.object({
    artifactId: z.string().uuid().optional(),
    baseRevisionId: z.string().uuid().optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    content: z.record(z.string(), z.unknown()).optional(),
    note: z.string().max(300).optional(),
    title: z.string().min(1).max(140).optional()
  }).refine((value) => value.patch || value.content, { message: "Enviá patch o content." }),
  async handler(input, ctx) {
    let artifact = await resolveArtifact(ctx, input.artifactId);
    let base: string | null = input.baseRevisionId ?? artifact.currentRevisionId;
    let current = artifact.currentRevision?.content ?? {};
    for (let attempt = 0; ; attempt += 1) {
      const next = input.content ?? applyArtifactPatch(artifact.type, current, input.patch ?? {});
      if (sameContent(next, current) && base === artifact.currentRevisionId) {
        return {
          data: { changed: false, artifactId: artifact.id, revision: artifact.currentRevision ?? null },
          artifactId: artifact.id,
          revisionId: artifact.currentRevisionId,
          summary: "La pieza ya tenía ese ajuste."
        };
      }
      try {
        const created = await artifacts.createRevision(ctx.db, ctx.actor, ctx.roomId, artifact.id, {
          baseRevisionId: base, content: next, note: input.note ?? "Edición de la pieza", title: input.title
        });
        return {
          data: { changed: true, artifactId: artifact.id, revision: created.revision, retriedAfterConflict: attempt > 0 },
          artifactId: artifact.id,
          revisionId: created.revision.id,
          summary: `Creé la versión ${created.revision.label} de «${created.artifact.title}».`
        };
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "revision_conflict" || attempt > 0) throw error;
        // 409: releo la versión vigente y reaplico el parche una sola vez.
        artifact = await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, artifact.id);
        base = artifact.currentRevisionId;
        current = artifact.currentRevision?.content ?? {};
      }
    }
  }
});

registerTool({
  id: "room.post_message",
  name: "Publicar en la sala",
  description: "Publica un mensaje en la conversación de la sala.",
  category: "room",
  risk: "write",
  input: z.object({
    text: z.string().trim().min(1).max(12000),
    replyTo: z.string().uuid().optional(),
    artifactRevisionId: z.string().uuid().optional()
  }),
  async handler(input, ctx) {
    const { message } = await messages.postMessage(ctx.db, ctx.actor, ctx.roomId, {
      idempotencyKey: ctx.idempotencyKey.slice(0, 200),
      text: input.text,
      replyTo: input.replyTo ?? null,
      artifactRevisionId: input.artifactRevisionId ?? null
    });
    return { data: { messageId: message.id }, revisionId: message.artifactRevisionId, summary: "Publiqué el mensaje en la sala." };
  }
});

const MAX_BODY = 20_000;

registerTool({
  id: "http.fetch",
  name: "Consultar una URL",
  description: "Hace una solicitud HTTPS a un dominio permitido (HTTP_FETCH_ALLOWLIST). Puede autenticarse con un secreto de la bóveda.",
  category: "integrations",
  risk: "external",
  defaultEnabled: false,
  secrets: "room-config",
  input: z.object({
    url: z.string().url().max(2000),
    method: z.enum(["GET", "POST"]).default("GET"),
    body: z.string().max(20_000).optional(),
    headers: z.record(z.string(), z.string().max(500)).optional(),
    auth: z.object({
      secret: z.string().min(1).max(63),
      header: z.string().max(60).default("Authorization"),
      scheme: z.string().max(20).default("Bearer")
    }).optional()
  }),
  async handler(input, ctx) {
    const url = new URL(input.url);
    const host = url.hostname.toLowerCase();
    const roomHosts = Array.isArray(ctx.config.allowedHosts) ? (ctx.config.allowedHosts as string[]).map((h) => h.toLowerCase()) : null;
    const allowed = ctx.env.httpFetchAllowlist.includes(host) && (!roomHosts || roomHosts.includes(host));
    if (url.protocol !== "https:" || !allowed) throw forbidden(`El dominio ${host} no está permitido para esta herramienta.`);
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    if (input.auth) headers[input.auth.header] = `${input.auth.scheme} ${await ctx.secret(input.auth.secret)}`.trim();
    const response = await fetch(url, {
      method: input.method,
      headers,
      body: input.method === "POST" ? input.body : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    });
    const text = (await response.text()).slice(0, MAX_BODY);
    return {
      data: { status: response.status, contentType: response.headers.get("content-type"), body: text },
      summary: `GET ${host} respondió ${response.status}.`
    };
  }
});
