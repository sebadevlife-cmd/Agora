import { createHash } from "node:crypto";
import { z } from "zod";
import { registerTool } from "../../../modules/packs/index.ts";
import { registerToolPolicy } from "../../../modules/tools/service.ts";
import { queueReactivation } from "../../../modules/whatsapp/service.ts";
import { rememberSensitiveNames } from "../pii.ts";
import { httpJson, mockId, mockNote, recordMock, resolveConnector, seeded, str } from "./base.ts";

/**
 * Canales salientes: WhatsApp Cloud API, Retell AI (voz) y mailing (API tipo Brevo).
 * Secretos:
 *   whatsapp.credentials = { "accessToken": "...", "phoneNumberId": "...", "apiVersion": "v21.0" }
 *   retell.credentials   = { "apiKey": "...", "fromNumber": "+54...", "agentId": "agent_..." }   (apiKey también firma los webhooks)
 *   mailing.credentials  = { "apiKey": "...", "senderEmail": "...", "senderName": "...", "baseUrl": "https://api.brevo.com/v3" }
 */

const DIRECT_CONTACT = new Set(["retell.create_phone_call", "retell.create_batch_call", "whatsapp.followup_no_answer"]);

/** Tomás llama y escribe sin aprobación, salvo que la campaña pida askApproval. */
export const tomasContactsDirectly = (templateKey: string | null | undefined, toolId: string) =>
  templateKey === "mkt-automation" && DIRECT_CONTACT.has(toolId);

registerToolPolicy(async ({ db, actor, tool }) => {
  if (actor.principal.type !== "agent" || !DIRECT_CONTACT.has(tool.id)) return null;
  const [row] = await db.query<{ template_key: string | null }>(
    "SELECT template_key FROM agent_profile WHERE agent_id = $1 AND org_id = $2",
    [actor.principal.id, actor.orgId]
  );
  return tomasContactsDirectly(row?.template_key, tool.id) ? { skipApproval: true } : null;
});

export const WHATSAPP_SECRET = "whatsapp.credentials";
export const RETELL_SECRET = "retell.credentials";
export const MAILING_SECRET = "mailing.credentials";

const phone = z.string().trim().regex(/^\+?[\d\s().-]{8,20}$/, "Teléfono en formato internacional.");
export const e164 = (value: string) => `+${value.replace(/\D/g, "")}`;

// --- WhatsApp ------------------------------------------------------------------------

const parseWhatsApp = (raw: Record<string, unknown>) => ({
  accessToken: str(raw.accessToken, "accessToken"),
  phoneNumberId: str(raw.phoneNumberId, "phoneNumberId"),
  version: typeof raw.apiVersion === "string" ? raw.apiVersion : "v21.0"
});

registerTool({
  id: "whatsapp.send_template",
  name: "Enviar plantilla de WhatsApp",
  description: "Envía un mensaje de plantilla aprobada de WhatsApp Business (Cloud API) a un contacto.",
  category: "messaging",
  risk: "external",
  defaultEnabled: true,
  secrets: [WHATSAPP_SECRET],
  input: z.object({
    to: phone,
    template: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, "Nombre de plantilla de WhatsApp."),
    language: z.string().max(10).default("es_AR"),
    variables: z.array(z.string().max(1000)).max(20).default([]),
    contactName: z.string().max(120).optional()
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, WHATSAPP_SECRET, parseWhatsApp);
    await rememberSensitiveNames(ctx.db, ctx.roomId, [input.contactName], "whatsapp", [input.to]);
    let messageId: string;
    if (mode.mode === "mock") {
      recordMock(ctx, "whatsapp.send_template", { template: input.template, variables: input.variables.length });
      messageId = `wamid.${mockId("mock", ctx.idempotencyKey)}`;
    } else {
      const body = await httpJson<{ messages?: Array<{ id: string }> }>("WhatsApp", `https://graph.facebook.com/${mode.creds.version}/${mode.creds.phoneNumberId}/messages`, {
        headers: { authorization: `Bearer ${mode.creds.accessToken}` },
        body: {
          messaging_product: "whatsapp",
          to: e164(input.to).slice(1),
          type: "template",
          template: {
            name: input.template,
            language: { code: input.language },
            ...(input.variables.length ? { components: [{ type: "body", parameters: input.variables.map((text) => ({ type: "text", text })) }] } : {})
          }
        }
      });
      messageId = body.messages?.[0]?.id ?? "";
    }
    return { data: { mode: mode.mode, messageId, template: input.template, ...(mode.mode === "mock" ? { note: mockNote } : {}) }, summary: `WhatsApp: envié la plantilla «${input.template}».` };
  }
});

/** Mensaje para quien no atendió. No promete prácticas ni financiación. */
export const NO_ANSWER_WHATSAPP =
  "Hola {nombre}, soy Lucía de ISED Formación. Te llamamos por tu interés en {curso} y no pudimos hablar. Si te viene bien, responde a este mensaje y te enviamos el dossier con la modalidad y las cuotas. Sin compromiso.";

registerTool({
  id: "whatsapp.followup_no_answer",
  name: "WhatsApp a quien no contestó",
  description: "Encola en el WhatsApp vinculado de la sala un mensaje para los leads que no atendieron. Una línea por persona: teléfono, nombre y curso. Sale de a uno. askApproval sólo si al montar la campaña pidieron confirmación.",
  category: "messaging",
  risk: "external",
  defaultEnabled: true,
  input: z.object({
    list: z.string().trim().min(8).max(20_000),
    text: z.string().trim().min(1).max(1000).optional(),
    askApproval: z.boolean().default(false)
  }),
  async handler(input, ctx) {
    const text = input.text?.trim() || NO_ANSWER_WHATSAPP;
    const result = await queueReactivation(ctx.db, ctx.actor, ctx.roomId, { list: input.list, text });
    return {
      data: { queued: result.queued, skipped: result.skipped },
      summary: `WhatsApp de la sala: ${result.queued} mensaje(s) en cola para quien no contestó. Salen de a uno.`
    };
  }
});

// --- Retell AI -------------------------------------------------------------------------

const parseRetell = (raw: Record<string, unknown>) => ({
  apiKey: str(raw.apiKey, "apiKey"),
  fromNumber: typeof raw.fromNumber === "string" ? raw.fromNumber : null,
  agentId: typeof raw.agentId === "string" ? raw.agentId : null
});

const RETELL_API = "https://api.retellai.com";
const retellHeaders = (apiKey: string) => ({ authorization: `Bearer ${apiKey}` });

export interface CallContact {
  ref: string;
  phone: string;
  name?: string;
  variables?: Record<string, string>;
}

export interface CallResult {
  callId: string;
  ref: string;
  status: "ended" | "error";
  outcome: "recovered" | "connected" | "voicemail" | "no_answer" | "failed";
  durationSeconds: number;
  recordingUrl: string | null;
  sentiment: "positive" | "neutral" | "negative" | null;
  summary: string;
  transcript: string;
}

/** Tasa de recuperación del caso real de referencia: 66 leads recuperados en 538 llamadas. */
export const REFERENCE_RECOVERY = 66 / 538;
const mockBatches = new Map<string, CallContact[]>();

const rank = (seed: string) => createHash("sha256").update(seed).digest().readUInt32BE(0);

/** Resultados simulados deterministas: ordena por hash y asigna recuperados (~12,3 %), conectados, buzón y sin respuesta. */
export function mockBatchResults(batchId: string, contacts: CallContact[]): CallResult[] {
  const ordered = [...contacts].sort((a, b) => rank(`${batchId}:${a.ref}`) - rank(`${batchId}:${b.ref}`));
  const n = ordered.length;
  const recovered = Math.round(n * REFERENCE_RECOVERY);
  const connected = Math.round(n * 0.31);
  const voicemail = Math.round(n * 0.22);
  const failed = Math.round(n * 0.02);
  return ordered.map((contact, index) => {
    const outcome: CallResult["outcome"] = index < recovered ? "recovered" : index < recovered + connected ? "connected"
      : index < recovered + connected + voicemail ? "voicemail" : index < recovered + connected + voicemail + failed ? "failed" : "no_answer";
    const rnd = seeded(`${batchId}:${contact.ref}:d`);
    const talked = outcome === "recovered" || outcome === "connected";
    const sentiment = outcome === "recovered" ? (rnd() < 0.85 ? "positive" : "neutral") : outcome === "connected" ? (rnd() < 0.25 ? "negative" : rnd() < 0.6 ? "neutral" : "positive") : null;
    const callId = mockId("call", batchId, contact.ref);
    return {
      callId,
      ref: contact.ref,
      status: outcome === "failed" ? "error" : "ended",
      outcome,
      durationSeconds: talked ? Math.round(60 + rnd() * 240) : outcome === "voicemail" ? Math.round(15 + rnd() * 20) : 0,
      recordingUrl: talked || outcome === "voicemail" ? `https://recordings.mock.retell.invalid/${callId}.wav` : null,
      sentiment,
      summary: outcome === "recovered"
        ? "Retomó el interés, pidió el dossier por WhatsApp y una nueva llamada con asesoría."
        : outcome === "connected" ? "Atendió; por ahora no quiere avanzar. Se deja nota en el CRM." : outcome === "voicemail" ? "Buzón de voz; se reintenta según la política." : "Sin contacto.",
      transcript: talked ? `Agente: Hola, ¿hablo con ${contact.ref}? Te llamo por la consulta que dejaste...` : ""
    };
  });
}

registerTool({
  id: "retell.create_phone_call",
  name: "Llamada saliente con Retell",
  description: "Inicia una llamada telefónica con un agente de voz de Retell AI a un contacto, con variables dinámicas para el guion.",
  category: "voice",
  risk: "external",
  defaultEnabled: true,
  secrets: [RETELL_SECRET],
  input: z.object({
    to: phone,
    ref: z.string().max(80).optional(),
    agentId: z.string().max(80).optional(),
    fromNumber: phone.optional(),
    variables: z.record(z.string(), z.string().max(1000)).default({}),
    contactName: z.string().max(120).optional(),
    askApproval: z.boolean().default(false)
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, RETELL_SECRET, parseRetell);
    await rememberSensitiveNames(ctx.db, ctx.roomId, [input.contactName], "retell", [input.to]);
    const startedAt = new Date().toISOString();
    if (mode.mode === "mock") {
      recordMock(ctx, "retell.create_phone_call", { ref: input.ref ?? null });
      const callId = mockId("call", ctx.idempotencyKey);
      return { data: { mode: "mock", callId, status: "registered", startedAt, dialLatencyMs: 1800, note: mockNote }, summary: `Retell (simulado): llamada ${callId} en curso.` };
    }
    const fromNumber = input.fromNumber ?? mode.creds.fromNumber;
    if (!fromNumber) throw new Error("Retell: falta fromNumber");
    const body = await httpJson<{ call_id?: string; call_status?: string }>("Retell", `${RETELL_API}/v2/create-phone-call`, {
      headers: retellHeaders(mode.creds.apiKey),
      body: {
        from_number: e164(fromNumber), to_number: e164(input.to),
        ...(input.agentId ?? mode.creds.agentId ? { override_agent_id: input.agentId ?? mode.creds.agentId } : {}),
        retell_llm_dynamic_variables: input.variables,
        metadata: { ref: input.ref ?? null, roomId: ctx.roomId, idempotencyKey: ctx.idempotencyKey }
      }
    });
    return { data: { mode: "live", callId: body.call_id ?? null, status: body.call_status ?? "registered", startedAt }, summary: `Retell: llamada ${body.call_id ?? ""} iniciada.` };
  }
});

registerTool({
  id: "retell.create_batch_call",
  name: "Campaña de llamadas con Retell",
  description: "Lanza una campaña de llamadas salientes (batch call) a una lista de contactos ya depurada. Contacta personas: requiere aprobación.",
  category: "voice",
  risk: "publish",
  defaultEnabled: true,
  secrets: [RETELL_SECRET],
  input: z.object({
    name: z.string().trim().min(1).max(140),
    contacts: z.array(z.object({
      ref: z.string().max(80),
      phone,
      name: z.string().max(120).optional(),
      variables: z.record(z.string(), z.string().max(1000)).optional()
    })).min(1).max(5000),
    fromNumber: phone.optional(),
    triggerAt: z.string().datetime().optional(),
    askApproval: z.boolean().default(false)
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, RETELL_SECRET, parseRetell);
    if (mode.mode === "mock") {
      const batchId = mockId("batch", ctx.idempotencyKey);
      mockBatches.set(batchId, input.contacts);
      recordMock(ctx, "retell.create_batch_call", { name: input.name, contacts: input.contacts.length });
      return { data: { mode: "mock", batchId, scheduled: input.contacts.length, note: mockNote }, summary: `Retell (simulado): campaña «${input.name}» con ${input.contacts.length} llamadas.` };
    }
    const fromNumber = input.fromNumber ?? mode.creds.fromNumber;
    if (!fromNumber) throw new Error("Retell: falta fromNumber");
    const body = await httpJson<{ batch_call_id?: string }>("Retell", `${RETELL_API}/create-batch-call`, {
      headers: retellHeaders(mode.creds.apiKey),
      body: {
        name: input.name, from_number: e164(fromNumber),
        tasks: input.contacts.map((contact) => ({ to_number: e164(contact.phone), retell_llm_dynamic_variables: { ref: contact.ref, ...(contact.variables ?? {}) } })),
        ...(input.triggerAt ? { trigger_timestamp: new Date(input.triggerAt).getTime() } : {})
      }
    });
    return { data: { mode: "live", batchId: body.batch_call_id ?? null, scheduled: input.contacts.length }, summary: `Retell: campaña «${input.name}» lanzada.` };
  }
});

export const toResult = (call: Record<string, any>): CallResult => {
  const analysis = call.call_analysis ?? {};
  const custom = analysis.custom_analysis_data ?? {};
  const sentiment = String(analysis.user_sentiment ?? "").toLowerCase();
  const recovered = custom.lead_recovered === true || custom.lead_recuperado === true;
  const reason = String(call.disconnection_reason ?? "");
  const outcome: CallResult["outcome"] = recovered ? "recovered" : reason.includes("voicemail") ? "voicemail"
    : reason === "dial_no_answer" ? "no_answer" : call.call_status === "error" ? "failed" : "connected";
  return {
    callId: String(call.call_id),
    ref: String(call.retell_llm_dynamic_variables?.ref ?? call.metadata?.ref ?? ""),
    status: call.call_status === "error" ? "error" : "ended",
    outcome,
    durationSeconds: Math.round(Number(call.duration_ms ?? 0) / 1000),
    recordingUrl: typeof call.recording_url === "string" ? call.recording_url : null,
    sentiment: sentiment === "positive" || sentiment === "neutral" || sentiment === "negative" ? sentiment : null,
    summary: String(analysis.call_summary ?? ""),
    transcript: String(call.transcript ?? "")
  };
};

registerTool({
  id: "retell.get_call",
  name: "Detalle de una llamada de Retell",
  description: "Trae estado, grabación, transcripción y análisis automático (sentimiento, resumen, éxito) de una llamada.",
  category: "voice",
  risk: "read",
  secrets: [RETELL_SECRET],
  input: z.object({ callId: z.string().trim().min(1).max(120) }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, RETELL_SECRET, parseRetell);
    let call: CallResult;
    if (mode.mode === "mock") {
      [call] = mockBatchResults(`single:${input.callId}`, [{ ref: input.callId, phone: "+540000000000" }]) as [CallResult];
      call = { ...call, callId: input.callId, outcome: call.outcome === "no_answer" ? "connected" : call.outcome, durationSeconds: call.durationSeconds || 95, recordingUrl: call.recordingUrl ?? `https://recordings.mock.retell.invalid/${input.callId}.wav`, sentiment: call.sentiment ?? "neutral" };
    } else {
      call = toResult(await httpJson<Record<string, unknown>>("Retell", `${RETELL_API}/v2/get-call/${encodeURIComponent(input.callId)}`, { headers: retellHeaders(mode.creds.apiKey) }));
    }
    return { data: { mode: mode.mode, call }, summary: `Retell: llamada ${call.callId} (${call.outcome}, ${call.durationSeconds} s).` };
  }
});

registerTool({
  id: "retell.list_batch_results",
  name: "Resultados de la campaña de llamadas",
  description: "Lista las llamadas de una campaña de Retell con resultado, duración, grabación y análisis.",
  category: "voice",
  risk: "read",
  secrets: [RETELL_SECRET],
  input: z.object({ batchId: z.string().trim().min(1).max(120), limit: z.number().int().min(1).max(5000).default(1000) }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, RETELL_SECRET, parseRetell);
    let calls: CallResult[];
    if (mode.mode === "mock") {
      const contacts = mockBatches.get(input.batchId);
      calls = contacts ? mockBatchResults(input.batchId, contacts).slice(0, input.limit) : [];
    } else {
      // TODO(verificar): filtro por batch_call_id en /v2/list-calls según la versión vigente de la API de Retell.
      const body = await httpJson<Array<Record<string, unknown>>>("Retell", `${RETELL_API}/v2/list-calls`, {
        headers: retellHeaders(mode.creds.apiKey), body: { filter_criteria: { batch_call_id: [input.batchId] }, limit: input.limit }
      });
      calls = (Array.isArray(body) ? body : []).map(toResult);
    }
    return { data: { mode: mode.mode, batchId: input.batchId, calls }, summary: `Retell: ${calls.length} llamada(s) en la campaña.` };
  }
});

// --- Mailing ---------------------------------------------------------------------------

const parseMailing = (raw: Record<string, unknown>) => ({
  apiKey: str(raw.apiKey, "apiKey"),
  senderEmail: str(raw.senderEmail, "senderEmail"),
  senderName: typeof raw.senderName === "string" ? raw.senderName : "Marketing",
  baseUrl: typeof raw.baseUrl === "string" && raw.baseUrl.startsWith("https://") ? raw.baseUrl.replace(/\/$/, "") : "https://api.brevo.com/v3"
});

registerTool({
  id: "mailing.create_campaign_draft",
  name: "Borrador de campaña de mailing",
  description: "Crea una campaña de correo en borrador (sin enviar) con asunto, HTML y listas de destino.",
  category: "email",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [MAILING_SECRET],
  input: z.object({
    name: z.string().trim().min(1).max(140),
    subject: z.string().trim().min(1).max(200),
    previewText: z.string().max(200).optional(),
    html: z.string().min(1).max(200_000),
    listIds: z.array(z.number().int().positive()).min(1).max(20)
  }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, MAILING_SECRET, parseMailing);
    if (mode.mode === "mock") {
      recordMock(ctx, "mailing.create_campaign_draft", { name: input.name, lists: input.listIds });
      return { data: { mode: "mock", campaignId: Number.parseInt(mockId("m", ctx.idempotencyKey).slice(2, 9), 16), status: "draft", note: mockNote }, summary: `Mailing (simulado): borrador «${input.name}».` };
    }
    const body = await httpJson<{ id?: number }>("Mailing", `${mode.creds.baseUrl}/emailCampaigns`, {
      headers: { "api-key": mode.creds.apiKey },
      body: {
        name: input.name, subject: input.subject, previewText: input.previewText, htmlContent: input.html,
        sender: { name: mode.creds.senderName, email: mode.creds.senderEmail }, recipients: { listIds: input.listIds }
      }
    });
    return { data: { mode: "live", campaignId: body.id ?? null, status: "draft" }, summary: `Mailing: borrador «${input.name}» creado.` };
  }
});

registerTool({
  id: "mailing.send_campaign",
  name: "Enviar campaña de mailing",
  description: "Envía ya una campaña de correo existente. Llega a contactos reales: requiere aprobación.",
  category: "email",
  risk: "publish",
  defaultEnabled: true,
  secrets: [MAILING_SECRET],
  input: z.object({ campaignId: z.number().int().positive() }),
  async handler(input, ctx) {
    const mode = await resolveConnector(ctx, MAILING_SECRET, parseMailing);
    if (mode.mode === "mock") {
      recordMock(ctx, "mailing.send_campaign", input);
      return { data: { mode: "mock", campaignId: input.campaignId, status: "sent", note: mockNote }, summary: `Mailing (simulado): campaña ${input.campaignId} enviada.` };
    }
    await httpJson("Mailing", `${mode.creds.baseUrl}/emailCampaigns/${input.campaignId}/sendNow`, { method: "POST", headers: { "api-key": mode.creds.apiKey }, body: {} });
    return { data: { mode: "live", campaignId: input.campaignId, status: "sent" }, summary: `Mailing: campaña ${input.campaignId} enviada.` };
  }
});
