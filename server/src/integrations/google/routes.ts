import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import type { Queryable } from "../../lib/db.ts";
import { notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { ModuleContext } from "../../lib/module.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import { toConnectionDto } from "./connections.ts";
import { DriveLinks, toLinkDto, type LinkRow } from "./drive.ts";
import { GoogleEvents } from "./events.ts";
import { toExportDto, type ExportRow } from "./export.ts";
import { GoogleJobs, type GoogleIntegration } from "./integration.ts";
import { MeetImports } from "./meet.ts";
import { googleFeatures, parseFeatures, type GoogleFeature } from "./scopes.ts";

const roomParams = z.object({ roomId: z.string() });
const linkParams = roomParams.extend({ linkId: z.string() });
const artifactParams = roomParams.extend({ artifactId: z.string() });
const featureList = z.array(z.enum(googleFeatures as [GoogleFeature, ...GoogleFeature[]])).max(20);

const startQuery = z.object({
  features: z.string().max(300).optional(),
  redirect: z.string().max(500).optional(),
  format: z.enum(["json", "redirect"]).optional()
});
const callbackQuery = z.object({
  state: z.string().max(300).optional(),
  code: z.string().max(2000).optional(),
  error: z.string().max(200).optional()
});
const serviceAccountKey = z.object({ client_email: z.string().email(), private_key: z.string().max(10_000).optional(), token_uri: z.string().url().optional() });
const connectBody = z.discriminatedUnion("method", [
  z.object({ method: z.literal("oauth"), features: featureList.default(["drive_read"]), redirect: z.string().max(500).optional() }),
  z.object({
    method: z.literal("service_account"),
    serviceAccountKey: z.union([serviceAccountKey, z.string().max(20_000)]),
    domain: z.string().min(3).max(200),
    features: featureList.min(1)
  })
]);
const linkBody = z.object({
  target: z.string().trim().min(1).max(500).optional(),
  googleId: z.string().trim().min(1).max(200).optional(),
  url: z.string().trim().min(1).max(500).optional(),
  kind: z.enum(["folder", "file", "shared_drive"]).optional()
}).refine((value) => value.target || value.googleId || value.url, { message: "Indicá target, googleId o url." });
const searchQuery = z.object({ q: z.string().trim().min(1).max(500), limit: z.coerce.number().int().min(1).max(50).optional() });
const browseQuery = z.object({ parentId: z.string().max(200).optional(), q: z.string().max(200).optional() });
const exportBody = z.object({
  target: z.enum(["docs", "slides", "sheets"]).optional(),
  revisionId: z.string().uuid().optional(),
  folderId: z.string().max(200).optional(),
  title: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).optional()
});
const importBody = z.object({
  meetingId: z.string().optional(),
  meetingCode: z.string().max(100).optional(),
  title: z.string().min(1).max(200).optional()
});
const consentQuery = z.object({
  redirect_uri: z.string().url(),
  state: z.string().max(300),
  code_challenge: z.string().max(200),
  scope: z.string().max(4000),
  login_hint: z.string().max(320).optional()
});

const withParam = (path: string, key: string, value: string) => `${path}${path.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;

export function googleRoutes(api: FastifyInstance, ctx: ModuleContext, google: GoogleIntegration) {
  const { db } = ctx;
  const links = new DriveLinks(google);
  const meetings = new MeetImports(google);
  const connections = google.connections;

  // --- Conexión ----------------------------------------------------------------

  api.get("/integrations/google/status", async (request) => connections.status(db, actorOf(request)));

  api.get("/integrations/google/oauth/start", async (request, reply) => {
    const query = startQuery.parse(request.query);
    const features = parseFeatures(query.features);
    const started = await connections.startOAuth(db, actorOf(request), { features: features.length ? features : ["drive_read"], redirectTo: query.redirect });
    if (query.format === "json") return { authorizeUrl: started.url, features: started.features, expiresAt: started.expiresAt };
    return reply.redirect(started.url, 302);
  });

  api.post("/integrations/google/connect", async (request, reply) => {
    const body = connectBody.parse(request.body ?? {});
    const actor = actorOf(request);
    if (body.method === "oauth") {
      const started = await connections.startOAuth(db, actor, { features: body.features, redirectTo: body.redirect });
      return { method: "oauth", authorizeUrl: started.url, features: started.features, expiresAt: started.expiresAt };
    }
    let key: z.infer<typeof serviceAccountKey>;
    try {
      key = typeof body.serviceAccountKey === "string" ? serviceAccountKey.parse(JSON.parse(body.serviceAccountKey)) : body.serviceAccountKey;
    } catch {
      return reply.status(400).send({ error: { code: "invalid_service_account", message: "La clave de la cuenta de servicio no es un JSON válido." } });
    }
    const connection = await db.tx((q) => connections.connectServiceAccount(q, actor, {
      key: { ...key, private_key: key.private_key ?? "" }, domain: body.domain, features: body.features
    }));
    return reply.status(201).send({ method: "service_account", connection });
  });

  /** Vuelve de Google: valida state (un solo uso, 10 min, misma sesión) y canjea el código con el verificador PKCE. */
  api.get("/integrations/google/oauth/callback", async (request, reply) => {
    const query = callbackQuery.parse(request.query);
    const result = await db.tx((q) => connections.finishOAuth(q, actorOf(request), query));
    return reply.redirect(withParam(result.redirectTo, "google", result.denied ? "denied" : "connected"), 302);
  });

  api.delete("/integrations/google/connection", async (request, reply) => {
    const actor = actorOf(request);
    await db.tx(async (q) => {
      const row = await connections.disconnectUser(q, actor);
      if (!row) throw notFound("No tenés una cuenta de Google conectada.");
      await links.disconnectLinks(q, row, actor.principal.id);
      await emit(q, { orgId: actor.orgId, roomId: null, type: GoogleEvents.disconnected, payload: { connectionId: row.id, kind: row.kind }, actor: actor.principal });
    });
    return reply.status(204).send();
  });

  api.delete("/integrations/google/service-account", async (request, reply) => {
    const actor = actorOf(request);
    await db.tx(async (q) => {
      const row = await connections.disconnectServiceAccount(q, actor);
      if (!row) throw notFound("No hay una cuenta de servicio de Google configurada.");
      await links.disconnectLinks(q, row, null);
      await emit(q, { orgId: actor.orgId, roomId: null, type: GoogleEvents.disconnected, payload: { connection: toConnectionDto({ ...row, status: "revoked" }) }, actor: actor.principal });
    });
    return reply.status(204).send();
  });

  /** Pantalla de consentimiento del Google falso (sólo en modo mock). */
  api.get("/integrations/google/mock/consent", { config: { public: true } }, async (request, reply) => {
    if (!google.fake) throw notFound();
    const query = consentQuery.parse(request.query);
    if (!query.login_hint) throw notFound();
    const code = google.fake.consent({ email: query.login_hint, scopes: query.scope.split(" "), challenge: query.code_challenge, redirectUri: query.redirect_uri });
    return reply.redirect(withParam(withParam(query.redirect_uri, "code", code), "state", query.state), 302);
  });

  /** Notificaciones push de Drive (changes.watch). Siempre 204: no revelamos si el canal existe. */
  api.post("/integrations/google/webhooks/drive", { config: { public: true } }, async (request, reply) => {
    const header = (name: string) => {
      const value = request.headers[name];
      return typeof value === "string" ? value : undefined;
    };
    await links.handlePush({
      channelId: header("x-goog-channel-id"), token: header("x-goog-channel-token"),
      state: header("x-goog-resource-state"), messageNumber: header("x-goog-message-number")
    });
    return reply.status(204).send();
  });

  // --- Drive vinculado ------------------------------------------------------------

  api.get("/rooms/:roomId/google/links", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { links: await links.list(db, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/google/links", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = linkBody.parse(request.body ?? {});
    const created = await links.create(actorOf(request), roomId, { target: (body.target ?? body.url ?? body.googleId)!, kind: body.kind });
    google.runtime.queue.wake();
    return reply.status(201).send(created);
  });

  api.get("/rooms/:roomId/google/links/:linkId", async (request) => {
    const { roomId, linkId } = linkParams.parse(request.params);
    return links.items(db, actorOf(request), roomId, linkId);
  });

  api.delete("/rooms/:roomId/google/links/:linkId", async (request, reply) => {
    const { roomId, linkId } = linkParams.parse(request.params);
    await links.remove(actorOf(request), roomId, linkId);
    return reply.status(204).send();
  });

  api.post("/rooms/:roomId/google/links/:linkId/refresh", async (request, reply) => {
    const { roomId, linkId } = linkParams.parse(request.params);
    const result = await links.requestRefresh(actorOf(request), roomId, linkId);
    google.runtime.queue.wake();
    return reply.status(202).send({ link: result.link, jobId: result.jobId });
  });

  api.get("/rooms/:roomId/google/search", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const query = searchQuery.parse(request.query);
    return { query: query.q, results: await links.search(db, actorOf(request), roomId, query.q, query.limit) };
  });

  /** Selector para vincular: lo que la persona ve en su propio Google Drive. */
  api.get("/rooms/:roomId/google/browse", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const query = browseQuery.parse(request.query);
    const actor = actorOf(request);
    await requireRoomAccess(db, actor, roomId, "write");
    const access = await connections.accessForUser(db, actor.orgId, actor.principal.id, ["drive_read"]);
    return google.api.browse(access.token, { parentId: query.parentId, query: query.q });
  });

  // --- Exportar piezas --------------------------------------------------------------

  api.post("/rooms/:roomId/artifacts/:artifactId/google-export", async (request, reply) => {
    const { roomId, artifactId } = artifactParams.parse(request.params);
    const body = exportBody.parse(request.body ?? {});
    const actor = actorOf(request);
    const header = request.headers["idempotency-key"];
    const artifact = await artifacts.getArtifact(db, actor, roomId, artifactId);
    await requireRoomAccess(db, actor, roomId, "write");
    if (actor.principal.type === "human") await connections.accessForUser(db, actor.orgId, actor.principal.id, ["drive_write"]);
    const { job, created } = await google.runtime.queue.enqueue({
      orgId: actor.orgId, roomId, kind: GoogleJobs.export,
      idempotencyKey: `export:${typeof header === "string" ? header.slice(0, 150) : body.idempotencyKey ?? newId()}`,
      payload: { args: { artifactId: artifact.id, revisionId: body.revisionId, target: body.target, folderId: body.folderId, title: body.title } },
      createdBy: actor.principal, maxAttempts: 3
    });
    return reply.status(created ? 202 : 200).send({ jobId: job.id, status: job.status });
  });

  api.get("/rooms/:roomId/google/exports", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const { room } = await requireRoomAccess(db, actorOf(request), roomId);
    const rows = await db.query<ExportRow & { title: string }>(
      `SELECT e.*, a.title FROM google_export e JOIN artifact a ON a.id = e.artifact_id WHERE e.room_id = $1 ORDER BY e.updated_at DESC`, [room.id]
    );
    return { exports: rows.map((row) => toExportDto(row, row.title)) };
  });

  // --- Google Meet -----------------------------------------------------------------

  api.get("/rooms/:roomId/google/meetings", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    return { meetings: await meetings.list(db, actorOf(request), roomId) };
  });

  api.post("/rooms/:roomId/google/meetings/import", async (request, reply) => {
    const { roomId } = roomParams.parse(request.params);
    const body = importBody.parse(request.body ?? {});
    const result = await meetings.request(actorOf(request), roomId, body);
    google.runtime.queue.wake();
    return reply.status(202).send(result);
  });
}

export async function googleSnapshot(q: Queryable, roomId: string) {
  const rows = await q.query<LinkRow>("SELECT * FROM google_link WHERE room_id = $1 AND deleted_at IS NULL ORDER BY created_at", [roomId]);
  return { google: { links: rows.map(toLinkDto) } };
}
