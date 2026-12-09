import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { AppError, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { ModuleContext } from "../../lib/module.ts";
import type { Actor } from "../../lib/principal.ts";
import { runtimeOf, type Runtime } from "../../modules/jobs/runtime.ts";
import * as messages from "../../modules/messages/service.ts";
import { vaultOf } from "../../modules/vault/module.ts";
import { startRun } from "../../modules/workflows/service.ts";
import { RETELL_SECRET, toResult } from "./connectors/outreach.ts";
import { rememberSensitiveNames } from "./pii.ts";
import { maskPhone } from "./tools.ts";

/**
 * Webhooks entrantes (públicos, autenticados por firma), bajo /api/v1/hooks/marketing/<proveedor>/:roomId.
 * Cada evento se procesa una sola vez por (sala, proveedor, id del evento del proveedor): el
 * mensaje y la ejecución usan claves de idempotencia derivadas del id, y el registro en
 * marketing_webhook_event corta los reintentos. Secretos (bóveda de la organización de la sala):
 *   typeform.webhook  = secreto de firma de Typeform (Typeform-Signature: sha256=<base64>)
 *   whatsapp.webhook  = { "appSecret": "...", "verifyToken": "..." } (X-Hub-Signature-256 y hub.verify_token)
 *   retell.credentials.apiKey  (x-retell-signature: v=<ms>,d=<hex>)
 *   n8n.webhook       = secreto compartido (X-Agora-Signature: sha256=<hex>)
 */

type Provider = "typeform" | "whatsapp" | "retell" | "n8n";

export const WEBHOOK_SECRETS = { typeform: "typeform.webhook", whatsapp: "whatsapp.webhook", retell: RETELL_SECRET, n8n: "n8n.webhook" } as const;
const RETELL_TOLERANCE_MS = 5 * 60_000;

const unauthorized = (code: string, message: string) => new AppError(401, code, message);
const roomParams = z.object({ roomId: z.string().uuid() });

// --- Firmas ------------------------------------------------------------------------------

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const hmac = (secret: string, body: string, encoding: "hex" | "base64") => createHmac("sha256", secret).update(body, "utf8").digest(encoding);

export const sign = {
  typeform: (secret: string, body: string) => `sha256=${hmac(secret, body, "base64")}`,
  whatsapp: (appSecret: string, body: string) => `sha256=${hmac(appSecret, body, "hex")}`,
  n8n: (secret: string, body: string) => `sha256=${hmac(secret, body, "hex")}`,
  retell: (apiKey: string, body: string, timestamp = Date.now()) => `v=${timestamp},d=${hmac(apiKey, body + timestamp, "hex")}`
};

function verifyRetell(apiKey: string, body: string, header: string | undefined, now = Date.now()): boolean {
  const match = header?.match(/^v=(\d+),d=([\da-f]+)$/i);
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(now - timestamp) > RETELL_TOLERANCE_MS) return false;
  return safeEqual(sign.retell(apiKey, body, timestamp), header!);
}

// --- Sala, secretos y autor -------------------------------------------------------------

interface HookRoom {
  id: string;
  org_id: string;
}

async function roomFor(runtime: Runtime, roomId: string): Promise<HookRoom> {
  const [room] = await runtime.db.query<HookRoom>("SELECT id, org_id FROM room WHERE id = $1 AND archived_at IS NULL", [roomId]);
  if (!room) throw notFound("No encontramos esa sala.");
  return room;
}

async function secretFor(runtime: Runtime, room: HookRoom, name: string): Promise<string> {
  try {
    return await vaultOf(runtime).reveal(runtime.db, room.org_id, name);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) {
      throw unauthorized("webhook_not_configured", `Falta el secreto «${name}» para validar este webhook.`);
    }
    throw error;
  }
}

const jsonField = (raw: string, field: string): string | null => {
  try {
    const value = (JSON.parse(raw) as Record<string, unknown>)[field];
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
};

/** Agente de la sala que firma lo que entra: el de la plantilla preferida o el primero. */
async function authorFor(runtime: Runtime, room: HookRoom, preferred: string[]): Promise<{ actor: Actor; templateKey: string | null } | null> {
  const rows = await runtime.db.query<{ id: string; template_key: string | null }>(
    `SELECT m.principal_id AS id, p.template_key
       FROM room_membership m LEFT JOIN agent_profile p ON p.agent_id = m.principal_id
      WHERE m.room_id = $1 AND m.principal_type = 'agent'
      ORDER BY m.created_at`,
    [room.id]
  );
  const pick = preferred.map((key) => rows.find((row) => row.template_key === key)).find(Boolean) ?? rows[0];
  return pick ? { actor: { orgId: room.org_id, principal: { type: "agent", id: pick.id } }, templateKey: pick.template_key } : null;
}

// --- Registro idempotente ---------------------------------------------------------------

interface Outcome {
  eventId: string;
  status: "processed" | "ignored" | "duplicate";
  messageId?: string | null;
  runId?: string | null;
}

async function seen(runtime: Runtime, room: HookRoom, provider: Provider, eventId: string) {
  const [row] = await runtime.db.query<{ message_id: string | null; run_id: string | null }>(
    "SELECT message_id, run_id FROM marketing_webhook_event WHERE room_id = $1 AND provider = $2 AND event_id = $3",
    [room.id, provider, eventId]
  );
  return row;
}

async function record(
  runtime: Runtime, room: HookRoom, provider: Provider, raw: string,
  event: { eventId: string; type: string; status: "processed" | "ignored"; messageId?: string | null; runId?: string | null }
): Promise<Outcome> {
  const inserted = await runtime.db.query(
    `INSERT INTO marketing_webhook_event (id, org_id, room_id, provider, event_id, event_type, status, payload_hash, message_id, run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (room_id, provider, event_id) DO NOTHING RETURNING id`,
    [newId(), room.org_id, room.id, provider, event.eventId.slice(0, 200), event.type.slice(0, 80), event.status,
      createHash("sha256").update(raw).digest("hex"), event.messageId ?? null, event.runId ?? null]
  );
  return { eventId: event.eventId, status: inserted.length ? event.status : "duplicate", messageId: event.messageId ?? null, runId: event.runId ?? null };
}

/** Procesa un evento una vez: si ya está registrado no hace nada; si no, efectos idempotentes y registro. */
async function once(
  runtime: Runtime, room: HookRoom, provider: Provider, raw: string, eventId: string, type: string,
  effect: () => Promise<{ status: "processed" | "ignored"; messageId?: string | null; runId?: string | null }>
): Promise<Outcome> {
  const previous = await seen(runtime, room, provider, eventId);
  if (previous) return { eventId, status: "duplicate", messageId: previous.message_id, runId: previous.run_id };
  const result = await effect();
  return record(runtime, room, provider, raw, { eventId, type, ...result });
}

async function post(actor: Actor, runtime: Runtime, room: HookRoom, key: string, text: string) {
  const { message } = await messages.postMessage(runtime.db, actor, room.id, { idempotencyKey: key.slice(0, 200), text: text.slice(0, 4000) });
  return message.id;
}

// --- Proveedores --------------------------------------------------------------------------

type Answer = { type?: string; field?: { ref?: string; type?: string; title?: string }; text?: string; email?: string; phone_number?: string };

/** Datos del lead desde las respuestas de Typeform (por tipo de campo y por ref/hidden). */
export function typeformLead(body: Record<string, any>) {
  const response = (body.form_response ?? {}) as Record<string, any>;
  const answers = (Array.isArray(response.answers) ? response.answers : []) as Answer[];
  const hidden = (response.hidden ?? {}) as Record<string, string>;
  const byRef = (pattern: RegExp) => answers.find((a) => pattern.test(`${a.field?.ref ?? ""} ${a.field?.title ?? ""}`) && a.text)?.text;
  return {
    name: byRef(/nombre|name/i) ?? answers.find((a) => a.type === "text" && a.text)?.text ?? hidden.name ?? "",
    email: answers.find((a) => a.type === "email")?.email ?? hidden.email ?? "",
    phone: answers.find((a) => a.type === "phone_number")?.phone_number ?? hidden.phone ?? "",
    form: String(response.definition?.title ?? response.form_id ?? "Formulario"),
    submittedAt: typeof response.submitted_at === "string" ? response.submitted_at : new Date().toISOString()
  };
}

async function startSpeedToLead(
  runtime: Runtime, room: HookRoom, author: { actor: Actor; templateKey: string | null }, key: string,
  lead: { name: string; email: string; phone: string; origin: string; form: string; receivedAt: string }
) {
  // El flujo usa las tools del agente que lo inicia: sólo RevOps tiene el set completo.
  if (author.templateKey !== "mkt-revops" || !lead.phone) return null;
  const { run } = await startRun(runtime, author.actor, room.id, "speed_to_lead", {
    idempotencyKey: key,
    inputs: { nombre: lead.name || "Sin nombre", telefono: lead.phone, email: lead.email, origen: lead.origin, recibido: lead.receivedAt, formulario: lead.form }
  });
  return run.id as string;
}

async function typeform(runtime: Runtime, room: HookRoom, raw: string, body: Record<string, any>): Promise<Outcome[]> {
  const eventId = String(body.event_id ?? body.form_response?.token ?? "");
  if (!eventId) throw new AppError(400, "missing_event_id", "El evento no trae event_id.");
  return [await once(runtime, room, "typeform", raw, eventId, String(body.event_type ?? "form_response"), async () => {
    if (body.event_type && body.event_type !== "form_response") return { status: "ignored" };
    const lead = typeformLead(body);
    const author = await authorFor(runtime, room, ["mkt-revops", "mkt-automation"]);
    if (!author) throw new AppError(409, "no_agent_in_room", "La sala no tiene agentes para recibir el lead.");
    await rememberSensitiveNames(runtime.db, room.id, [lead.name], "typeform", [lead.phone]);
    const runId = await startSpeedToLead(runtime, room, author, `hook:typeform:${eventId}`,
      { ...lead, origin: "Typeform", receivedAt: lead.submittedAt });
    const contact = lead.phone ? maskPhone(lead.phone) : "sin teléfono";
    const text = runId
      ? `Entró un lead nuevo desde Typeform («${lead.form}», ${contact}). Arranqué el speed-to-lead: la llamada sale apenas se apruebe.`
      : `Entró un lead nuevo desde Typeform («${lead.form}», ${contact}).${lead.phone ? "" : " No trae teléfono: queda para seguimiento por correo."}`;
    return { status: "processed", runId, messageId: await post(author.actor, runtime, room, `hook:typeform:${eventId}`, text) };
  })];
}

async function whatsapp(runtime: Runtime, room: HookRoom, raw: string, body: Record<string, any>): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const author = await authorFor(runtime, room, ["mkt-revops", "mkt-lifecycle"]);
  for (const entry of Array.isArray(body.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = (change?.value ?? {}) as Record<string, any>;
      const contacts = (Array.isArray(value.contacts) ? value.contacts : []) as Array<{ wa_id?: string; profile?: { name?: string } }>;
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const eventId = String(message?.id ?? "");
        if (!eventId) continue;
        outcomes.push(await once(runtime, room, "whatsapp", raw, eventId, `message.${message.type ?? "unknown"}`, async () => {
          if (!author) throw new AppError(409, "no_agent_in_room", "La sala no tiene agentes para recibir el mensaje.");
          const name = contacts.find((c) => c.wa_id === message.from)?.profile?.name;
          await rememberSensitiveNames(runtime.db, room.id, [name], "whatsapp", [String(message.from ?? "")]);
          const content = message.type === "text" ? `«${String(message.text?.body ?? "").slice(0, 1500)}»` : `(${message.type ?? "mensaje"} sin texto)`;
          const text = `WhatsApp de ${maskPhone(String(message.from ?? ""))}: ${content}`;
          return { status: "processed", messageId: await post(author.actor, runtime, room, `hook:whatsapp:${eventId}`, text) };
        }));
      }
      // Estados de entrega (sent/delivered/read): se registran sin generar mensajes.
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        if (!status?.id || !status?.status) continue;
        outcomes.push(await once(runtime, room, "whatsapp", raw, `${status.id}:${status.status}`, `status.${status.status}`, async () => ({ status: "ignored" })));
      }
    }
  }
  return outcomes;
}

const OUTCOME_LABEL = { recovered: "lead recuperado", connected: "atendió", voicemail: "buzón de voz", no_answer: "no atendió", failed: "falló" } as const;

async function retell(runtime: Runtime, room: HookRoom, raw: string, body: Record<string, any>): Promise<Outcome[]> {
  const call = (body.call ?? body.data ?? {}) as Record<string, any>;
  const event = String(body.event ?? "");
  if (!call.call_id || !event) throw new AppError(400, "missing_event_id", "El evento no trae call_id o event.");
  const eventId = `${call.call_id}:${event}`;
  return [await once(runtime, room, "retell", raw, eventId, event, async () => {
    // call_started/call_ended se registran; el resultado se publica con el análisis (call_analyzed).
    if (event !== "call_analyzed") return { status: "ignored" };
    const author = await authorFor(runtime, room, ["mkt-revops"]);
    if (!author) throw new AppError(409, "no_agent_in_room", "La sala no tiene agentes para recibir la llamada.");
    const result = toResult(call);
    const ref = String(call.metadata?.ref ?? call.retell_llm_dynamic_variables?.ref ?? result.ref ?? "sin_ref");
    const sentiment = result.sentiment ? `, sentimiento ${result.sentiment}` : "";
    const text = `Llamada ${ref}: ${OUTCOME_LABEL[result.outcome]} (${result.durationSeconds} s${sentiment}). ${result.summary}`.trim();
    return { status: "processed", messageId: await post(author.actor, runtime, room, `hook:retell:${eventId}`, text) };
  })];
}

const n8nBody = z.object({
  eventId: z.string().trim().min(1).max(200),
  type: z.string().max(80).default("event"),
  text: z.string().trim().max(4000).optional(),
  lead: z.object({
    name: z.string().max(120).default(""), phone: z.string().max(40).default(""), email: z.string().max(200).default(""),
    origin: z.string().max(80).default("Landing"), form: z.string().max(200).default(""), receivedAt: z.string().datetime().optional()
  }).optional()
});

async function n8n(runtime: Runtime, room: HookRoom, raw: string, payload: unknown): Promise<Outcome[]> {
  const body = n8nBody.parse(payload);
  return [await once(runtime, room, "n8n", raw, body.eventId, body.type, async () => {
    if (!body.text && !body.lead) return { status: "ignored" };
    const author = await authorFor(runtime, room, body.lead ? ["mkt-revops", "mkt-automation"] : ["mkt-automation", "mkt-revops"]);
    if (!author) throw new AppError(409, "no_agent_in_room", "La sala no tiene agentes para recibir el evento.");
    let runId: string | null = null;
    if (body.lead) {
      await rememberSensitiveNames(runtime.db, room.id, [body.lead.name], "n8n", [body.lead.phone]);
      runId = await startSpeedToLead(runtime, room, author, `hook:n8n:${body.eventId}`,
        { ...body.lead, receivedAt: body.lead.receivedAt ?? new Date().toISOString() });
    }
    const text = body.text ?? `Lead nuevo desde ${body.lead!.origin} (${body.lead!.phone ? maskPhone(body.lead!.phone) : "sin teléfono"}).${runId ? " Arranqué el speed-to-lead." : ""}`;
    return { status: "processed", runId, messageId: await post(author.actor, runtime, room, `hook:n8n:${body.eventId}`, text) };
  })];
}

// --- Rutas ----------------------------------------------------------------------------------

const header = (request: FastifyRequest, name: string) => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

function parseJson(raw: string): Record<string, any> {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, any>;
  } catch {
    // cae al error de abajo
  }
  throw new AppError(400, "invalid_json", "El cuerpo no es un JSON válido.");
}

const summary = (outcomes: Outcome[]) => ({
  ok: true,
  processed: outcomes.filter((o) => o.status === "processed").length,
  duplicates: outcomes.filter((o) => o.status === "duplicate").length,
  ignored: outcomes.filter((o) => o.status === "ignored").length,
  events: outcomes
});

export async function marketingWebhookRoutes(api: FastifyInstance, ctx: ModuleContext) {
  const runtime = runtimeOf(ctx);
  await api.register(async (scope) => {
    // La firma se calcula sobre el cuerpo crudo: acá no se parsea JSON automáticamente.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "string", bodyLimit: 1024 * 1024 }, (_request, body, done) => done(null, body));
    const open = { config: { public: true } };
    const rawOf = (request: FastifyRequest) => (typeof request.body === "string" ? request.body : "");

    scope.post("/hooks/marketing/typeform/:roomId", open, async (request) => {
      const room = await roomFor(runtime, roomParams.parse(request.params).roomId);
      const raw = rawOf(request);
      const stored = await secretFor(runtime, room, WEBHOOK_SECRETS.typeform);
      const secret = jsonField(stored, "secret") ?? stored;
      if (!safeEqual(sign.typeform(secret, raw), header(request, "typeform-signature") ?? "")) throw unauthorized("invalid_signature", "La firma del webhook no es válida.");
      return summary(await typeform(runtime, room, raw, parseJson(raw)));
    });

    // Verificación de suscripción de Meta (WhatsApp Cloud API).
    scope.get("/hooks/marketing/whatsapp/:roomId", open, async (request, reply) => {
      const room = await roomFor(runtime, roomParams.parse(request.params).roomId);
      const query = request.query as Record<string, string | undefined>;
      const verifyToken = jsonField(await secretFor(runtime, room, WEBHOOK_SECRETS.whatsapp), "verifyToken");
      if (query["hub.mode"] !== "subscribe" || !verifyToken || !safeEqual(verifyToken, query["hub.verify_token"] ?? "")) {
        throw new AppError(403, "invalid_verify_token", "El token de verificación no coincide.");
      }
      return reply.type("text/plain").send(query["hub.challenge"] ?? "");
    });

    scope.post("/hooks/marketing/whatsapp/:roomId", open, async (request) => {
      const room = await roomFor(runtime, roomParams.parse(request.params).roomId);
      const raw = rawOf(request);
      const appSecret = jsonField(await secretFor(runtime, room, WEBHOOK_SECRETS.whatsapp), "appSecret");
      if (!appSecret || !safeEqual(sign.whatsapp(appSecret, raw), header(request, "x-hub-signature-256") ?? "")) {
        throw unauthorized("invalid_signature", "La firma del webhook no es válida.");
      }
      return summary(await whatsapp(runtime, room, raw, parseJson(raw)));
    });

    scope.post("/hooks/marketing/retell/:roomId", open, async (request) => {
      const room = await roomFor(runtime, roomParams.parse(request.params).roomId);
      const raw = rawOf(request);
      const apiKey = jsonField(await secretFor(runtime, room, WEBHOOK_SECRETS.retell), "apiKey");
      if (!apiKey || !verifyRetell(apiKey, raw, header(request, "x-retell-signature"))) throw unauthorized("invalid_signature", "La firma del webhook no es válida.");
      return summary(await retell(runtime, room, raw, parseJson(raw)));
    });

    scope.post("/hooks/marketing/n8n/:roomId", open, async (request) => {
      const room = await roomFor(runtime, roomParams.parse(request.params).roomId);
      const raw = rawOf(request);
      const stored = await secretFor(runtime, room, WEBHOOK_SECRETS.n8n);
      const secret = jsonField(stored, "secret") ?? stored;
      if (!safeEqual(sign.n8n(secret, raw), header(request, "x-agora-signature") ?? "")) throw unauthorized("invalid_signature", "La firma del webhook no es válida.");
      return summary(await n8n(runtime, room, raw, parseJson(raw)));
    });
  });
}
