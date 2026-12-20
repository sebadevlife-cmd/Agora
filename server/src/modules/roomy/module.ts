import { z } from "zod";
import { actorOf } from "../../lib/auth.ts";
import { defineModule } from "../../lib/module.ts";
import { runtimeOf } from "../jobs/runtime.ts";
import { sendRoomyMessage } from "./chat.ts";
import { executeConfirmation, listCreations } from "./create.ts";
import { getStatusOverview } from "./read.ts";
import { listOwnWakes } from "./wake.ts";
import {
  addMemory,
  appendMessage,
  decideConfirmation,
  forgetAllMemory,
  forgetMemory,
  getAdminConfig,
  getMe,
  getOwnUsage,
  requireRoomyFeature,
  listMemory,
  listOrgActions,
  listOwnActions,
  listOwnConfirmations,
  listRoomyUsers,
  listThreadMessages,
  requireRoomyAdmin,
  updateOrgConfig,
  updateOwnSettings,
  updateOwnFeatures,
  updateRoomyUser
} from "./service.ts";

const name = z.string().trim().min(1).max(60).regex(/^[^\u0000-\u001f\u007f]+$/u);
const tone = z.string().trim().min(1).max(600);
const locale = z.string().trim().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/);

const featurePatch = z.object({
  read: z.boolean().optional(),
  create: z.boolean().optional(),
  room_write: z.boolean().optional(),
  wake: z.boolean().optional()
}).strict();

const orgConfigBody = z.object({
  enabled: z.boolean().optional(),
  defaultName: name.optional(),
  defaultTone: tone.optional(),
  defaultLocale: locale.optional(),
  hourlyReplyLimit: z.number().int().min(0).max(10000).optional(),
  dailyCostLimitUsd: z.number().min(0).max(10000).optional(),
  hourlyWakeLimit: z.number().int().min(0).max(1000).optional(),
  features: featurePatch.optional()
}).strict();

const ownSettingsBody = z.object({
  nameOverride: name.nullable().optional(),
  toneOverride: tone.nullable().optional(),
  localeOverride: locale.nullable().optional()
}).strict();

const userBody = z.object({
  enabled: z.boolean().optional(),
  features: featurePatch.optional()
}).strict();

const memoryBody = z.object({
  kind: z.enum(["preference", "fact", "reminder"]).default("preference"),
  content: z.string().min(1).max(2000),
  sourceMessageId: z.string().uuid().nullable().optional()
}).strict();

const userParams = z.object({ userId: z.string().uuid() });
const memoryParams = z.object({ id: z.string().uuid() });
const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });
const adminActionsQuery = limitQuery.extend({ userId: z.string().uuid().optional() });
const roomyMessageBody = z.object({
  text: z.string().min(1).max(4000),
  roomId: z.string().uuid().nullable().optional()
}).strict();
const confirmationParams = z.object({ id: z.string().uuid() });
const confirmationHashBody = z.object({ payloadHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

/**
 * Roomy: identidad, ajustes, hilo, memoria, lectura, creación con confirmación, auditoría y costo.
 */
export default defineModule({
  name: "roomy",
  order: 125,
  routes(api, ctx) {
    const { db } = ctx;
    const runtime = runtimeOf(ctx);

    api.get("/roomy/me", async (request) => getMe(db, actorOf(request)));

    api.post("/roomy/me/messages", async (request) => {
      const body = roomyMessageBody.parse(request.body ?? {});
      return sendRoomyMessage(runtime, actorOf(request), body);
    });

    api.get("/roomy/me/status", async (request) => {
      const actor = actorOf(request);
      await requireRoomyFeature(db, actor, "read");
      return { status: await getStatusOverview(db, actor) };
    });

    api.get("/roomy/me/confirmations", async (request) => {
      return { confirmations: await listOwnConfirmations(db, actorOf(request)) };
    });

    api.post("/roomy/me/confirmations/:id/confirm", async (request) => {
      const actor = actorOf(request);
      const { id } = confirmationParams.parse(request.params);
      const body = confirmationHashBody.parse(request.body ?? {});
      const [confirmation] = await db.query<{ action_type: string }>(
        "SELECT action_type FROM roomy_confirmation WHERE id = $1 AND org_id = $2 AND user_id = $3",
        [id, actor.orgId, actor.principal.id]
      );
      if (confirmation?.action_type === "agent.wake") await requireRoomyFeature(db, actor, "wake");
      else if (confirmation?.action_type !== "feature.enable") await requireRoomyFeature(db, actor, "create");
      return { confirmation: await db.tx((q) => decideConfirmation(q, actor, id, "confirm", body.payloadHash)) };
    });

    api.post("/roomy/me/confirmations/:id/cancel", async (request) => {
      const actor = actorOf(request);
      const { id } = confirmationParams.parse(request.params);
      return { confirmation: await db.tx((q) => decideConfirmation(q, actor, id, "cancel")) };
    });

    api.post("/roomy/me/confirmations/:id/execute", async (request) => {
      const actor = actorOf(request);
      const { id } = confirmationParams.parse(request.params);
      const body = confirmationHashBody.parse(request.body ?? {});
      return executeConfirmation(runtime, actor, id, body.payloadHash);
    });

    api.get("/roomy/me/creations", async (request) => {
      return { creations: await listCreations(db, actorOf(request)) };
    });

    api.put("/roomy/me", async (request) => {
      const body = ownSettingsBody.parse(request.body ?? {});
      return db.tx((q) => updateOwnSettings(q, actorOf(request), body));
    });

    api.put("/roomy/me/features", async (request) => {
      const body = featurePatch.parse(request.body ?? {});
      return db.tx((q) => updateOwnFeatures(q, actorOf(request), { features: body }));
    });

    api.get("/roomy/me/memory", async (request) => {
      return { memories: await listMemory(db, actorOf(request)) };
    });

    api.post("/roomy/me/memory", async (request, reply) => {
      const memory = await addMemory(db, actorOf(request), memoryBody.parse(request.body ?? {}));
      return reply.status(201).send({ memory });
    });

    api.delete("/roomy/me/memory", async (request, reply) => {
      const deleted = await db.tx((q) => forgetAllMemory(q, actorOf(request)));
      return reply.status(200).send({ deleted });
    });

    api.delete("/roomy/me/memory/:id", async (request, reply) => {
      const { id } = memoryParams.parse(request.params);
      await db.tx((q) => forgetMemory(q, actorOf(request), id));
      return reply.status(204).send();
    });

    api.get("/roomy/me/thread", async (request) => {
      const { limit } = limitQuery.parse(request.query ?? {});
      return listThreadMessages(db, actorOf(request), limit);
    });

    api.get("/roomy/me/usage", async (request) => {
      return { usage: await getOwnUsage(db, actorOf(request)) };
    });

    api.get("/roomy/me/actions", async (request) => {
      const { limit } = limitQuery.parse(request.query ?? {});
      return { actions: await listOwnActions(db, actorOf(request), limit) };
    });

    api.get("/roomy/me/wakes", async (request) => {
      return { wakes: await listOwnWakes(db, actorOf(request)) };
    });

    // --- Administración de la organización ------------------------------------

    api.get("/roomy/admin/config", async (request) => getAdminConfig(db, actorOf(request)));

    api.put("/roomy/admin/config", async (request) => {
      const body = orgConfigBody.parse(request.body ?? {});
      return db.tx((q) => updateOrgConfig(q, actorOf(request), body));
    });

    api.get("/roomy/admin/users", async (request) => {
      const actor = actorOf(request);
      await requireRoomyAdmin(db, actor);
      return { users: await listRoomyUsers(db, actor) };
    });

    api.put("/roomy/admin/users/:userId", async (request) => {
      const { userId } = userParams.parse(request.params);
      const body = userBody.parse(request.body ?? {});
      return { user: await db.tx((q) => updateRoomyUser(q, actorOf(request), userId, body)) };
    });

    api.get("/roomy/admin/actions", async (request) => {
      const query = adminActionsQuery.parse(request.query ?? {});
      return { actions: await listOrgActions(db, actorOf(request), query) };
    });
  }
});
