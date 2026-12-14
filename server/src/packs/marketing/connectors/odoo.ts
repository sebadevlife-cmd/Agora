import { z } from "zod";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { rememberSensitiveNames } from "../pii.ts";
import { httpJson, httpsUrl, mockNote, recordMock, resolveConnector, seeded, str } from "./base.ts";

/**
 * Odoo CRM (crm.lead) por JSON-RPC (/jsonrpc, servicio object.execute_kw).
 * Secreto: odoo.credentials = { "url": "https://empresa.odoo.com", "db": "empresa", "login": "bot@empresa.com", "apiKey": "..." }
 */

export const ODOO_SECRET = "odoo.credentials";

interface OdooCreds {
  url: string;
  db: string;
  login: string;
  apiKey: string;
}

const parseCreds = (raw: Record<string, unknown>): OdooCreds => ({
  url: httpsUrl(raw.url, "url"),
  db: str(raw.db, "db"),
  login: str(raw.login, "login"),
  apiKey: str(raw.apiKey ?? raw.api_key, "apiKey")
});

export interface Lead {
  id: number;
  ref: string;
  name: string;
  email: string | null;
  phone: string | null;
  stage: string;
  source: string | null;
  createdAt: string;
  optOut: boolean;
  notes: string[];
}

// --- Cliente real --------------------------------------------------------------

async function rpc<T>(creds: OdooCreds, service: "common" | "object", method: string, args: unknown[]): Promise<T> {
  const body = await httpJson<{ result?: T; error?: { message?: string; data?: { message?: string } } }>("Odoo", `${creds.url}/jsonrpc`, {
    body: { jsonrpc: "2.0", method: "call", id: Date.now(), params: { service, method, args } }
  });
  if (body?.error) throw Object.assign(new Error("odoo"), { odoo: body.error.data?.message ?? body.error.message });
  return body!.result as T;
}

const uids = new Map<string, number>();
async function uid(creds: OdooCreds): Promise<number> {
  const key = `${creds.url}|${creds.db}|${creds.login}`;
  const cached = uids.get(key);
  if (cached) return cached;
  const id = await rpc<number | false>(creds, "common", "authenticate", [creds.db, creds.login, creds.apiKey, {}]);
  if (!id) throw new Error("Odoo: credenciales inválidas");
  uids.set(key, id);
  return id;
}

async function execute<T>(creds: OdooCreds, model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}): Promise<T> {
  return rpc<T>(creds, "object", "execute_kw", [creds.db, await uid(creds), creds.apiKey, model, method, args, kwargs]);
}

const LEAD_FIELDS = ["id", "name", "contact_name", "partner_name", "email_from", "phone", "mobile", "stage_id", "source_id", "create_date", "description"];

type OdooLeadRow = Record<string, unknown> & { id: number };
const many2oneName = (value: unknown) => (Array.isArray(value) ? String(value[1] ?? "") : null);
const fromOdoo = (row: OdooLeadRow): Lead => ({
  id: row.id,
  ref: `lead_${row.id}`,
  name: String(row.contact_name || row.partner_name || row.name || ""),
  email: typeof row.email_from === "string" && row.email_from ? row.email_from : null,
  phone: typeof row.mobile === "string" && row.mobile ? row.mobile : typeof row.phone === "string" && row.phone ? row.phone : null,
  stage: many2oneName(row.stage_id) ?? "",
  source: many2oneName(row.source_id),
  createdAt: String(row.create_date ?? "").replace(" ", "T"),
  optOut: false,
  notes: typeof row.description === "string" && row.description ? [row.description] : []
});

async function stageId(creds: OdooCreds, name: string): Promise<number> {
  const ids = await execute<number[]>(creds, "crm.stage", "search", [[["name", "=", name]]], { limit: 1 });
  if (!ids[0]) throw Object.assign(new Error("odoo"), { odoo: `No existe la etapa «${name}» en Odoo.` });
  return ids[0];
}

// --- Modo simulado ---------------------------------------------------------------

const FIRST = ["Juan", "María", "Lucas", "Sofía", "Martina", "Diego", "Valeria", "Pedro", "Camila", "Andrés", "Florencia", "Nicolás", "Julieta", "Ignacio", "Paula", "Federico", "Carla", "Matías", "Lorena", "Gastón"];
const LAST = ["Gómez", "Pereyra", "Rodríguez", "Fernández", "López", "Martínez", "Sosa", "Díaz", "Romero", "Álvarez", "Benítez", "Acosta", "Medina", "Herrera", "Suárez"];
export const MOCK_STAGES = ["Nuevo", "Contactado", "Sin respuesta", "Calificado", "Propuesta", "Perdido", "Ganado", "Recuperado"];
const SOURCES = ["Meta Ads", "Google Ads", "Typeform", "Web", "Referido", "WhatsApp"];
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

const mockState = new Map<string, Map<number, { stage?: string; notes: string[]; activities: unknown[] }>>();
const overlay = (orgId: string) => {
  let map = mockState.get(orgId);
  if (!map) mockState.set(orgId, (map = new Map()));
  return map;
};

/** 900 leads deterministas de 2026, con ~5 % de duplicados por teléfono y ~2 % con baja de contacto. */
function mockLeads(orgId: string): Lead[] {
  const rnd = seeded(`odoo:${orgId}`);
  const pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!;
  const leads: Lead[] = [];
  const state = overlay(orgId);
  for (let i = 1; i <= 900; i += 1) {
    const dup = i > 20 && rnd() < 0.05 ? leads[Math.floor(rnd() * leads.length)] : undefined;
    const first = pick(FIRST);
    const last = pick(LAST);
    const name = dup?.name ?? `${first} ${last}`;
    const day = new Date(Date.UTC(2026, 0, 1) + Math.floor(rnd() * 333) * 86_400_000);
    const phone = dup?.phone ?? `+54 9 11 ${String(4000 + Math.floor(rnd() * 5999)).padStart(4, "0")}-${String(Math.floor(rnd() * 9999)).padStart(4, "0")}`;
    const r = rnd();
    const stage = r < 0.32 ? "Sin respuesta" : r < 0.55 ? "Perdido" : r < 0.7 ? "Contactado" : r < 0.8 ? "Calificado" : r < 0.88 ? "Nuevo" : r < 0.94 ? "Propuesta" : "Ganado";
    const override = state.get(i);
    leads.push({
      id: i,
      ref: `lead_${i}`,
      name,
      email: dup?.email ?? (rnd() < 0.9 ? `${fold(first)}.${fold(last)}${i}@correo.test` : null),
      phone: rnd() < 0.97 ? phone : null,
      stage: override?.stage ?? stage,
      source: pick(SOURCES),
      createdAt: `${day.toISOString().slice(0, 10)}T${String(8 + Math.floor(rnd() * 12)).padStart(2, "0")}:00:00`,
      optOut: rnd() < 0.02,
      notes: override?.notes ?? []
    });
  }
  return leads;
}

export function mockOdooActivities(orgId: string, leadId: number): unknown[] {
  return overlay(orgId).get(leadId)?.activities ?? [];
}

// --- Tools -------------------------------------------------------------------------

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usá AAAA-MM-DD.");

async function leadsFor(ctx: ToolContext) {
  return resolveConnector(ctx, ODOO_SECRET, parseCreds);
}

const odooError = (error: unknown) => {
  const message = (error as { odoo?: string }).odoo;
  if (message) return new Error(`Odoo: ${message}`);
  return error;
};

registerTool({
  id: "odoo.search_leads",
  name: "Buscar leads en Odoo",
  description: "Busca leads del CRM (crm.lead) por rango de fechas de creación y etapas. Devuelve contacto, etapa y origen.",
  category: "crm",
  risk: "read",
  secrets: [ODOO_SECRET],
  input: z.object({
    dateFrom: date.optional(),
    dateTo: date.optional(),
    stages: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    limit: z.number().int().min(1).max(2000).default(200)
  }),
  async handler(input, ctx) {
    const mode = await leadsFor(ctx);
    let leads: Lead[];
    let total: number;
    if (mode.mode === "mock") {
      const wanted = input.stages?.map(fold);
      const all = mockLeads(ctx.actor.orgId).filter((lead) =>
        (!input.dateFrom || lead.createdAt.slice(0, 10) >= input.dateFrom) &&
        (!input.dateTo || lead.createdAt.slice(0, 10) <= input.dateTo) &&
        (!wanted || wanted.includes(fold(lead.stage))));
      total = all.length;
      leads = all.slice(0, input.limit);
    } else {
      const domain: unknown[] = [];
      if (input.dateFrom) domain.push(["create_date", ">=", `${input.dateFrom} 00:00:00`]);
      if (input.dateTo) domain.push(["create_date", "<=", `${input.dateTo} 23:59:59`]);
      if (input.stages?.length) domain.push(["stage_id.name", "in", input.stages]);
      try {
        total = await execute<number>(mode.creds, "crm.lead", "search_count", [domain]);
        const rows = await execute<OdooLeadRow[]>(mode.creds, "crm.lead", "search_read", [domain], { fields: LEAD_FIELDS, limit: input.limit, order: "create_date asc" });
        leads = rows.map(fromOdoo);
      } catch (error) {
        throw odooError(error);
      }
    }
    await rememberSensitiveNames(ctx.db, ctx.roomId, leads.map((lead) => lead.name), "odoo", leads.map((lead) => lead.phone));
    return {
      data: { mode: mode.mode, total, count: leads.length, leads, ...(mode.mode === "mock" ? { note: mockNote } : {}) },
      summary: `Odoo: ${leads.length} de ${total} lead(s)${input.stages?.length ? ` en ${input.stages.join(", ")}` : ""}.`
    };
  }
});

registerTool({
  id: "odoo.read_lead",
  name: "Leer un lead de Odoo",
  description: "Lee la ficha de un lead del CRM por id.",
  category: "crm",
  risk: "read",
  secrets: [ODOO_SECRET],
  input: z.object({ leadId: z.number().int().positive() }),
  async handler(input, ctx) {
    const mode = await leadsFor(ctx);
    let lead: Lead | undefined;
    if (mode.mode === "mock") lead = mockLeads(ctx.actor.orgId).find((item) => item.id === input.leadId);
    else {
      try {
        const [row] = await execute<OdooLeadRow[]>(mode.creds, "crm.lead", "read", [[input.leadId]], { fields: LEAD_FIELDS });
        lead = row ? fromOdoo(row) : undefined;
      } catch (error) {
        throw odooError(error);
      }
    }
    if (!lead) return { data: { mode: mode.mode, lead: null }, summary: `No existe el lead ${input.leadId}.` };
    await rememberSensitiveNames(ctx.db, ctx.roomId, [lead.name], "odoo", [lead.phone]);
    return { data: { mode: mode.mode, lead }, summary: `Lead ${lead.ref} en etapa «${lead.stage}».` };
  }
});

registerTool({
  id: "odoo.update_leads",
  name: "Actualizar leads en Odoo",
  description: "Cambia la etapa y/o agrega una nota (chatter) a uno o varios leads del CRM.",
  category: "crm",
  // Sistema de registro interno y reversible: sin aprobación por defecto (la sala puede exigirla).
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [ODOO_SECRET],
  input: z.object({
    updates: z.array(z.object({
      leadId: z.number().int().positive(),
      stage: z.string().trim().min(1).max(80).optional(),
      note: z.string().trim().min(1).max(4000).optional()
    })).min(1).max(2000)
  }),
  async handler(input, ctx) {
    const mode = await leadsFor(ctx);
    if (mode.mode === "mock") {
      recordMock(ctx, "odoo.update_leads", { count: input.updates.length });
      const state = overlay(ctx.actor.orgId);
      for (const update of input.updates) {
        const current = state.get(update.leadId) ?? { notes: [], activities: [] };
        if (update.stage) current.stage = update.stage;
        if (update.note) current.notes = [...current.notes, update.note];
        state.set(update.leadId, current);
      }
    } else {
      try {
        const stageIds = new Map<string, number>();
        for (const update of input.updates) {
          if (update.stage) {
            if (!stageIds.has(update.stage)) stageIds.set(update.stage, await stageId(mode.creds, update.stage));
            await execute(mode.creds, "crm.lead", "write", [[update.leadId], { stage_id: stageIds.get(update.stage) }]);
          }
          if (update.note) await execute(mode.creds, "crm.lead", "message_post", [[update.leadId]], { body: update.note, message_type: "comment" });
        }
      } catch (error) {
        throw odooError(error);
      }
    }
    const moved = input.updates.filter((update) => update.stage).length;
    return { data: { mode: mode.mode, updated: input.updates.length, moved }, summary: `Odoo: actualicé ${input.updates.length} lead(s) (${moved} con cambio de etapa).` };
  }
});

registerTool({
  id: "odoo.create_activity",
  name: "Agendar actividad en Odoo",
  description: "Agenda una actividad (llamada, correo o tarea) sobre un lead del CRM.",
  category: "crm",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [ODOO_SECRET],
  input: z.object({
    leadId: z.number().int().positive(),
    type: z.enum(["call", "email", "todo"]).default("todo"),
    summary: z.string().trim().min(1).max(200),
    note: z.string().max(4000).optional(),
    dueDate: date.optional()
  }),
  async handler(input, ctx) {
    const mode = await leadsFor(ctx);
    let activityId: number | string;
    if (mode.mode === "mock") {
      recordMock(ctx, "odoo.create_activity", input);
      const state = overlay(ctx.actor.orgId);
      const current = state.get(input.leadId) ?? { notes: [], activities: [] };
      activityId = current.activities.length + 1;
      current.activities = [...current.activities, { id: activityId, ...input }];
      state.set(input.leadId, current);
    } else {
      const xmlid = { call: "mail.mail_activity_data_call", email: "mail.mail_activity_data_email", todo: "mail.mail_activity_data_todo" }[input.type];
      try {
        const result = await execute<unknown>(mode.creds, "crm.lead", "activity_schedule", [[input.leadId]], {
          act_type_xmlid: xmlid, summary: input.summary, note: input.note ?? "", ...(input.dueDate ? { date_deadline: input.dueDate } : {})
        });
        activityId = Array.isArray(result) ? Number(result[0]) : String(result ?? "ok");
      } catch (error) {
        throw odooError(error);
      }
    }
    return { data: { mode: mode.mode, leadId: input.leadId, activityId }, summary: `Odoo: agendé «${input.summary}» en lead_${input.leadId}.` };
  }
});

registerTool({
  id: "odoo.create_lead",
  name: "Crear lead en Odoo",
  description: "Crea un lead en el CRM (p. ej. desde un formulario o una llamada).",
  category: "crm",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [ODOO_SECRET],
  input: z.object({
    title: z.string().trim().min(1).max(200),
    contactName: z.string().trim().max(120).optional(),
    email: z.string().max(200).optional(),
    phone: z.string().max(40).optional(),
    source: z.string().max(80).optional(),
    description: z.string().max(4000).optional()
  }),
  async handler(input, ctx) {
    const mode = await leadsFor(ctx);
    let leadId: number;
    if (mode.mode === "mock") {
      recordMock(ctx, "odoo.create_lead", { title: input.title, source: input.source ?? null });
      leadId = 10_000 + Math.floor(seeded(ctx.idempotencyKey)() * 89_999);
    } else {
      try {
        leadId = await execute<number>(mode.creds, "crm.lead", "create", [{
          name: input.title, contact_name: input.contactName, email_from: input.email, phone: input.phone, description: input.description
        }]);
      } catch (error) {
        throw odooError(error);
      }
    }
    await rememberSensitiveNames(ctx.db, ctx.roomId, [input.contactName], "odoo", [input.phone]);
    return { data: { mode: mode.mode, leadId, ref: `lead_${leadId}` }, summary: `Odoo: creé el lead lead_${leadId}.` };
  }
});
