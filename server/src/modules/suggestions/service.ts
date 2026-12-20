import { canDo, requireRoomAccess } from "../../lib/access.ts";
import type { Queryable } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import { deskSnapshot } from "../desk/ownership.ts";
import { listEffectiveDefinitions } from "../workflows/registry.ts";
import type { WorkflowDefinition } from "../workflows/schema.ts";

/**
 * Sugerencias de la sala: tarjetas cortas que salen del estado real del trabajo
 * (mesa, avisos, aprobaciones) y del catálogo del pack. Nunca inventan workflows:
 * una tarjeta de flujo sólo aparece si la definición efectiva existe en la sala.
 */

export type SuggestionKind = "message" | "workflow" | "approval";

export interface RoomSuggestion {
  id: string;
  label: string;
  kind: SuggestionKind;
  /** Instrucción que se envía como mensaje humano al director de la sala. */
  text?: string;
  workflowKey?: string;
  requiresInputs?: boolean;
  runId?: string;
}

interface CatalogEntry {
  label: (org: string) => string;
  text: (org: string) => string;
}

const CATALOG: Record<string, CatalogEntry[]> = {
  marketing: [
    { label: (org) => `Definir el ICP de ${org}`, text: (org) => `Definí el ICP (perfil de cliente ideal) de ${org} y dejalo como pieza en la mesa.` },
    { label: () => "Crear un reel o historia", text: () => "Creá un reel o una historia para esta semana y pasame dos variantes." },
    { label: () => "Analizar las campañas de Ads", text: () => "Analizá las campañas de Ads activas: rendimiento, costo por lead y qué conviene ajustar." },
    { label: () => "Mostrar un reporte de leads", text: () => "Mostrame un reporte de leads de los últimos 30 días." }
  ],
  ventas: [
    { label: () => "Revisar el pipeline de la semana", text: () => "Revisá el pipeline de ventas de la semana y marcá las oportunidades que necesitan seguimiento." },
    { label: () => "Preparar el seguimiento de oportunidades", text: () => "Prepará los mensajes de seguimiento para las oportunidades abiertas." },
    { label: () => "Mostrar el reporte de cierre", text: () => "Mostrame un reporte de cierre: oportunidades ganadas, perdidas y en negociación." }
  ],
  producto: [
    { label: () => "Priorizar el backlog", text: () => "Priorizá el backlog con impacto y esfuerzo, y dejá una propuesta en la mesa." },
    { label: () => "Preparar una entrevista con usuarios", text: () => "Prepará el guion de la próxima entrevista con usuarios." },
    { label: () => "Armar el roadmap del trimestre", text: () => "Armá el roadmap del próximo trimestre con objetivos y dependencias." }
  ],
  direccion: [
    { label: () => "Preparar la reunión de dirección", text: () => "Prepará la agenda de la próxima reunión de dirección con los temas abiertos." },
    { label: () => "Revisar los objetivos del trimestre", text: () => "Revisá el avance de los objetivos del trimestre y marcá los que están en riesgo." },
    { label: () => "Definir las prioridades de la semana", text: () => "Definí las tres prioridades de la semana para la empresa." }
  ],
  tecnologia: [
    { label: () => "Revisar el estado del repositorio", text: () => "Revisá el estado del repositorio: ramas abiertas, cambios sin subir y riesgos." },
    { label: () => "Preparar el próximo release", text: () => "Prepará el próximo release: cambios incluidos, pruebas y riesgos." },
    { label: () => "Revisar los tickets abiertos", text: () => "Revisá los tickets o incidencias abiertas y decime cuáles son prioritarios." }
  ],
  finanzas: [
    { label: () => "Armar el flujo de caja del mes", text: () => "Armá el flujo de caja del mes con ingresos, gastos y saldo proyectado." },
    { label: () => "Revisar cuentas por cobrar", text: () => "Revisá las cuentas por cobrar y señalá las que están vencidas." },
    { label: () => "Mostrar el presupuesto contra lo ejecutado", text: () => "Mostrame el presupuesto contra lo ejecutado del mes." }
  ],
  talento: [
    { label: () => "Publicar una búsqueda", text: () => "Prepará la publicación de la búsqueda abierta." },
    { label: () => "Revisar candidatos de la semana", text: () => "Revisá los candidatos de la semana y proponé a quién avanzar." }
  ],
  soporte: [
    { label: () => "Revisar los tickets sin respuesta", text: () => "Revisá los tickets sin respuesta y priorizá los urgentes." },
    { label: () => "Preparar un artículo de ayuda", text: () => "Prepará un artículo de ayuda con la solución a los tickets más repetidos." }
  ],
  legal: [
    { label: () => "Revisar los contratos pendientes", text: () => "Revisá los contratos pendientes y marcá los riesgos de cada uno." }
  ],
  marca: [
    { label: () => "Revisar la guía de marca", text: () => "Revisá la guía de marca y proponé los ajustes que falten." }
  ],
  web: [
    { label: () => "Revisar el contenido del sitio", text: () => "Revisá el contenido del sitio y proponé los cambios de la próxima versión." }
  ],
  forma: [
    { label: () => "Preparar el lanzamiento", text: () => "Prepará el lanzamiento: mensajes, canales y fechas." }
  ]
};

const DEFAULT_CATALOG: CatalogEntry[] = [
  { label: () => "Resumir el estado de la sala", text: () => "Resumime el estado de la sala y los próximos pasos." },
  { label: () => "Mostrar las tareas pendientes", text: () => "Mostrame las tareas pendientes de la mesa." },
  { label: () => "Proponer los próximos pasos", text: () => "Proponé los próximos pasos según lo que hablamos en la sala." }
];

/** Alias de slug de sala a categoría del pack. */
const PACK_CATEGORIES: Record<string, string[]> = {
  marketing: ["marketing"],
  ventas: ["ventas"],
  producto: ["producto"],
  direccion: ["direccion"],
  tecnologia: ["tecnologia", "ai-factory"],
  "ai-factory": ["tecnologia", "ai-factory"],
  finanzas: ["finanzas", "operaciones-finanzas"],
  "operaciones-finanzas": ["finanzas", "operaciones-finanzas"],
  talento: ["talento"],
  soporte: ["soporte"],
  legal: ["legal"]
};

/** Flujos que se ofrecen como tarjeta, en orden de preferencia. */
const WORKFLOW_KEYS: Record<string, string[]> = {
  marketing: ["daily_marketing_report", "content_calendar_monthly", "campaign_launch", "creative_variants_ab", "growth_sprint"],
  ventas: ["lead_quality_daily", "lead_qualification", "outbound_sequence"],
  producto: ["discovery_sprint", "prd_to_delivery"],
  direccion: ["daily_briefing", "weekly_okr_review", "quarterly_planning"],
  tecnologia: ["feature_delivery", "bugfix", "incident_response", "security_audit"],
  "ai-factory": ["feature_delivery", "bugfix", "incident_response", "security_audit"],
  finanzas: ["monthly_close", "invoice_run", "purchase_approval"],
  "operaciones-finanzas": ["monthly_close", "invoice_run", "purchase_approval"],
  talento: ["hiring_pipeline", "onboarding"],
  soporte: ["ticket_triage", "kb_from_resolved_tickets", "escalation"],
  legal: ["contract_review", "rgpd_request"]
};

const clip = (text: string, max: number) => {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

function needsInputs(definition: WorkflowDefinition): boolean {
  return Object.entries(definition.inputs ?? {}).some(([, spec]) => Boolean(spec.required) && spec.default === undefined);
}

const MAX_SUGGESTIONS = 6;

export async function roomSuggestions(q: Queryable, actor: Actor, roomId: string): Promise<{ suggestions: RoomSuggestion[] }> {
  const { room, role } = await requireRoomAccess(q, actor, roomId);
  // Quien sólo mira no puede enviar mensajes ni iniciar flujos: no se le ofrecen tarjetas.
  if (!canDo(role, "write")) return { suggestions: [] };

  const [orgRow] = await q.query<{ name: string }>("SELECT name FROM organization WHERE id = $1", [actor.orgId]);
  const orgName = clip(orgRow?.name || "la empresa", 60);
  const isHuman = actor.principal.type === "human";

  const suggestions: RoomSuggestion[] = [];
  const seen = new Set<string>();
  const add = (suggestion: Omit<RoomSuggestion, "id">) => {
    if (suggestions.length >= MAX_SUGGESTIONS) return;
    const key = suggestion.kind === "message"
      ? `m:${(suggestion.text ?? suggestion.label).toLowerCase()}`
      : `w:${suggestion.kind}:${suggestion.workflowKey ?? ""}:${suggestion.runId ?? ""}`;
    if (seen.has(key) || seen.has(`l:${suggestion.label.toLowerCase()}`)) return;
    seen.add(key);
    seen.add(`l:${suggestion.label.toLowerCase()}`);
    suggestions.push({ id: `s${suggestions.length + 1}`, ...suggestion });
  };

  // 1. Aprobaciones pendientes de un flujo en esta sala (sólo para quien puede decidirlas).
  if (isHuman && (role === "owner" || role === "editor")) {
    const approvals = await q.query<{ run_id: string; workflow_key: string; name: string; roles: unknown }>(
      `SELECT w.id AS run_id, w.workflow_key, w.definition->>'name' AS name, s.input->'approverRoles' AS roles
         FROM workflow_run w
         JOIN workflow_run_step s ON s.run_id = w.id
        WHERE w.room_id = $1 AND w.org_id = $2 AND w.status IN ('running', 'waiting')
          AND s.type = 'human_approval' AND s.status = 'waiting'
        ORDER BY s.started_at ASC, w.id, s.position
        LIMIT 2`,
      [room.id, actor.orgId]
    );
    for (const row of approvals) {
      const roles = Array.isArray(row.roles) ? row.roles.map(String) : ["owner", "editor"];
      if (!roles.includes(role)) continue;
      add({
        label: `Revisar aprobación: ${clip(row.name || row.workflow_key, 40)}`,
        kind: "approval",
        workflowKey: row.workflow_key,
        runId: row.run_id
      });
    }
  }

  // 2. Avisos abiertos: lo que frena el trabajo se ofrece primero.
  const alerts = await q.query<{ title: string; needed: string; reason: string }>(
    `SELECT title, needed, reason FROM alert
      WHERE room_id = $1 AND org_id = $2 AND status = 'open'
      ORDER BY created_at DESC LIMIT 2`,
    [room.id, actor.orgId]
  );
  for (const alert of alerts) {
    const detail = clip(alert.needed || alert.reason || "", 240);
    add({
      label: `Destrabar: ${clip(alert.title, 44)}`,
      kind: "message",
      text: detail ? `Destrabá el aviso «${clip(alert.title, 120)}». ${detail}` : `Destrabá el aviso «${clip(alert.title, 120)}».`
    });
  }

  // 3. Mesa de trabajo: próximo paso, cierre o avance del proyecto activo.
  const desk = await deskSnapshot(q, room.id);
  const project = desk.project;
  const tasks = desk.tasks;
  if (project) {
    const open = tasks.find((task) => task.status === "en curso")
      ?? tasks.find((task) => task.status === "en revision")
      ?? tasks.find((task) => task.status === "pendiente");
    if (open) {
      const title = clip(open.title, 100);
      const text = open.status === "en curso"
        ? `Seguí con la tarea «${title}» del proyecto «${project.title}».`
        : open.status === "en revision"
          ? `Revisá la tarea «${title}» del proyecto «${project.title}» y decime si falta algo para cerrarla.`
          : `Arrancá con la tarea «${title}» del proyecto «${project.title}».`;
      add({ label: `Seguir con: ${clip(open.title, 44)}`, kind: "message", text });
    } else if (tasks.length && tasks.every((task) => task.status === "listo")) {
      add({
        label: `Cerrar el proyecto «${clip(project.title, 40)}»`,
        kind: "message",
        text: `El proyecto «${project.title}» ya tiene todas sus tareas listas. Cerralo y seguí con el que está en espera.`
      });
    }
    add({
      label: "Mostrar avance del proyecto",
      kind: "message",
      text: `Mostrame el avance del proyecto «${project.title}»: tareas listas, en curso y bloqueadas.`
    });
  }

  // 4. Catálogo del pack (falta de contexto, primero lo del pack de la sala).
  const catalog = CATALOG[room.slug] ?? CATALOG[room.slug.toLowerCase()] ?? DEFAULT_CATALOG;
  for (const entry of catalog.slice(0, 2)) {
    add({ label: entry.label(orgName), kind: "message", text: entry.text(orgName) });
  }

  // 5. Flujos reales de la sala, como mucho dos y sólo si la definición efectiva existe.
  const definitions = new Map(
    (await listEffectiveDefinitions(q, actor.orgId, room.id)).map((item) => [item.key, item] as const)
  );
  const preferred = WORKFLOW_KEYS[room.slug] ?? WORKFLOW_KEYS[room.slug.toLowerCase()] ?? [];
  const workflowHits = preferred.flatMap((key) => {
    const found = definitions.get(key);
    return found ? [found] : [];
  });
  const fallback = workflowHits.length
    ? workflowHits
    : (PACK_CATEGORIES[room.slug] ?? [room.slug]).flatMap((category) =>
      [...definitions.values()].filter((item) => item.definition.category === category)
    );
  for (const hit of fallback.slice(0, 2)) {
    add({
      label: clip(hit.definition.name, 60),
      kind: "workflow",
      workflowKey: hit.key,
      requiresInputs: needsInputs(hit.definition)
    });
  }

  return { suggestions };
}
