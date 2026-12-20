import { json, type Db } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { saveProfile } from "../../modules/agents/config.ts";
import * as messages from "../../modules/messages/service.ts";
import { registerPackSeed, type DemoSeed } from "../../modules/packs/index.ts";
import { ensureRoomSkills, SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import * as rooms from "../../modules/rooms/service.ts";
import { createScheduleTx } from "../../modules/schedules/service.ts";
import { getSoul, saveSoul } from "../../modules/soul/service.ts";
import { getWorkflowTemplate } from "../../modules/workflows/registry.ts";
import { flattenSteps, render } from "../../modules/workflows/schema.ts";
import { marketingAgentTemplates } from "./agents.ts";
import { upsertMarketingArtifact } from "./tools.ts";

/** Integrantes del Growth Squad sembrados en la sala Marketing (slug → plantilla). */
export const SQUAD_SEED = [
  { slug: "martin", name: "Martín", template: "mkt-media-buyer", color: "#C9D6F7" },
  { slug: "camila", name: "Camila", template: "mkt-creative-tech", color: "#F4CFE0" },
  { slug: "pablo", name: "Pablo", template: "mkt-content-architect", color: "#D7E8C3" },
  { slug: "lucia", name: "Lucía", template: "mkt-lifecycle", color: "#FBE3B6" },
  { slug: "tomas", name: "Tomás", template: "mkt-automation", color: "#CFE6EE" },
  { slug: "rocio", name: "Rocío", template: "mkt-revops", color: "#F6D0C4" },
  { slug: "sofia", name: "Sofía", template: "mkt-brand-guardian", color: "#E1D7F5" },
  { slug: "joaquin", name: "Joaquín", template: "mkt-copy", color: "#F7E6A8" },
  { slug: "malena", name: "Malena", template: "mkt-art-director", color: "#F2C9C9" },
  { slug: "facundo", name: "Facundo", template: "mkt-video", color: "#CDE3D6" },
  { slug: "agustina", name: "Agustina", template: "mkt-growth-paid", color: "#D3DDF2" },
  { slug: "lara", name: "Lara", template: "mkt-ads-google", color: "#D9E8FF" },
  { slug: "mateo", name: "Mateo", template: "mkt-ads-meta", color: "#E4D7FF" },
  { slug: "valentina", name: "Valentina", template: "mkt-ads-linkedin", color: "#D6F0E8" },
  { slug: "bruno", name: "Bruno", template: "mkt-ads-youtube", color: "#FFE0D6" },
  { slug: "oriana", name: "Oriana", template: "mkt-ads-otros", color: "#E8E4D4" },
  { slug: "bianca", name: "Bianca", template: "mkt-ads-copy", color: "#FFF0C8" },
  { slug: "renata", name: "Renata", template: "mkt-ads-visuals", color: "#F5D0DE" },
  { slug: "hector", name: "Héctor", template: "mkt-ads-optimization", color: "#D4E5F7" },
  { slug: "celeste", name: "Celeste", template: "mkt-ads-reporting", color: "#D8F3F0" },
  { slug: "ivy", name: "Ivy", template: "mkt-ab-tester", color: "#E8D9F5" },
  { slug: "axel", name: "Axel", template: "mkt-sdr", color: "#DDE8C8" },
  { slug: "ramiro", name: "Ramiro", template: "mkt-seo", color: "#E5E0C8" },
  { slug: "delfina", name: "Delfina", template: "mkt-social", color: "#F3D3EA" },
  { slug: "emilia", name: "Emilia", template: "mkt-mailing", color: "#D9EEF0" },
  { slug: "gonzalo", name: "Gonzalo", template: "mkt-webmaster", color: "#E2E2E2" }
] as const;

const SOUL_MARKER = "Growth Squads";

const GROWTH_SOUL = {
  markdown: `Marketing funciona con ${SOUL_MARKER}: equipos chicos de personas y agentes, cada uno dueño de una métrica, que trabajan en sprints de dos semanas.

- **Squad A · Adquisición** (CPL y volumen): Media Buyer, especialistas por canal (Google, Meta, LinkedIn, YouTube y otros), Creative Technologist, Content Architect, Copy de anuncios, Visuales, Optimización, Reporting y A/B Tester.
- **Squad B · Retención y LTV**: Ciclo de Vida y Automatización.
- **Squad C · Conversión / RevOps**: speed-to-lead menor a 60 segundos, SDR, agentes de voz y WhatsApp, campañas de recuperación.
- **Transversales**: Brand Voice Guardian, Copy, Dirección de arte, Vídeo, Growth Lead (Agustina), SEO, Redes y embajadores, Mailing y Webmaster.
- **Estrategia / GTM**: Nico cubre Go-to-Market (segmento, promesa, canales de llegada y oferta de entrada).

El sprint tiene cinco momentos: hipótesis el lunes, generación de assets y copy en horas, curaduría (auditoría de marca y aprobación humana), despliegue automatizado y feedback diario con las métricas. Los agentes preparan y proponen; las personas aprueban todo lo que se publica, gasta o contacta a alguien.`,
  fields: {
    purpose: "Bajar el CPL, subir la conversión y el LTV con experimentos rápidos, medibles y fieles a la marca.",
    principles: [
      "Cada acción arranca con una hipótesis escrita: «creemos que X hará Y, lo sabremos si Z».",
      "Velocidad en los experimentos; perfección en lo que escalamos.",
      "Nada tiene que parecer hecho por IA: el guardián de marca audita todo antes de la curaduría.",
      "Cada lead se contacta en menos de 60 segundos y el CRM dice la verdad.",
      "Los datos personales de los leads nunca se copian en piezas ni prompts: se usa su referencia."
    ],
    rituals: [
      { name: "Lunes de hipótesis", cadence: "Cada dos semanas, lunes", description: "De 3 a 5 hipótesis priorizadas por ICE en el tablero del sprint." },
      { name: "Reporte diario", cadence: "Lunes a viernes, 8:00", description: "Meta, Google Ads y GA4 con alertas de CPL y ajustes propuestos por el Media Buyer." },
      { name: "Retro de sprint", cadence: "Cada dos semanas, viernes", description: "Qué escalamos, qué matamos y qué cambiamos en prompts y anuncios." }
    ],
    qualityBar: [
      "Tiene hipótesis, métrica principal y fecha de lectura.",
      "Pasó la auditoría de marca (75/100 o más) y una persona la aprobó.",
      "Está adaptada a cada canal y el enlace tiene UTM.",
      "Lo que se publica sale en pausa y se activa con aprobación."
    ],
    voice: "Voseo rioplatense, cercana y concreta. Hablamos de lo que la gente gana, sin superlativos ni clickbait.",
    decisionRules: [
      "Un experimento se mata si a las dos semanas no movió la métrica principal un 10 %.",
      "Si dos ideas empatan en ICE, va la que se lanza antes.",
      "Presupuesto pago: más de 500 USD requiere aprobación de Seba.",
      "Llamadas y mensajes a leads: siempre con una campaña aprobada y respetando las bajas."
    ]
  }
};

const SPRINT = { sprint: "Sprint 23 · Matrícula 2027", objective: "Bajar el CPL de matrícula un 15 % sin perder calidad de lead." };
const HYPOTHESES = [
  "- Creemos que un ángulo de salida laboral en Meta Ads baja el CPL un 15 %; lo sabremos si el CPL de la campaña cae de 24 a 20 USD en 7 días. (CPL, ICE 8/7/8)",
  "- Creemos que llamar en menos de 60 s a cada lead de Typeform sube la conversión a matrícula; lo sabremos si la conversión sube 20 %. (Conversión, ICE 9/8/6)",
  "- Creemos que un reel con testimonio real de una egresada mejora el CTR frente a la pieza estática; lo sabremos si el CTR sube 25 %. (CTR, ICE 7/6/8)"
].join("\n");

const CALL_RESULTS = {
  leads: 538, calls: 538, connected: 233, recovered: 66, voicemail: 118, noAnswer: 176,
  avgDurationSeconds: 142, recoveryRate: 0.1227, sentiment: { positive: 98, neutral: 104, negative: 31 }, recordings: 351
};

async function ensureAgent(db: Db, orgId: string, member: (typeof SQUAD_SEED)[number]): Promise<string> {
  const template = marketingAgentTemplates.find((item) => item.key === member.template)!;
  for (const slug of [member.slug, `${member.slug}-mkt`]) {
    const [existing] = await db.query<{ id: string; role: string }>("SELECT id, role FROM agent WHERE org_id = $1 AND slug = $2", [orgId, slug]);
    if (!existing) {
      const id = newId();
      await db.query(
        `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, orgId, slug, member.name, template.role, template.department ?? "Marketing", member.name.charAt(0), member.color]
      );
      return id;
    }
    // Agustina pasó de «Growth y Paid Ads» a «Growth Lead»: actualizamos el rol si coincide la plantilla.
    if (existing.role === template.role) return existing.id;
    if (member.template === "mkt-growth-paid") {
      await db.query("UPDATE agent SET role = $3, name = $4 WHERE id = $1 AND org_id = $2", [existing.id, orgId, template.role, member.name]);
      return existing.id;
    }
  }
  throw new Error(`No pude sembrar al agente ${member.slug}.`);
}

/** En una base ya sembrada, constituye los especialistas nuevos del squad y los suma a Marketing. */
export async function ensureMarketingSpecialists(db: Db): Promise<Array<{ orgId: string; agents: number }>> {
  const roomsFound = await db.query<{ org_id: string; room_id: string; user_id: string }>(`
    SELECT DISTINCT ON (r.org_id) r.org_id, r.id AS room_id, r.created_by_id AS user_id
      FROM room r
     WHERE r.archived_at IS NULL
       AND r.created_by_type = 'human'
       AND (r.slug = 'marketing' OR r.name = 'Marketing')
     ORDER BY r.org_id, CASE WHEN r.slug = 'marketing' THEN 0 ELSE 1 END
  `);
  const placed: Array<{ orgId: string; agents: number }> = [];
  for (const row of roomsFound) {
    const seba: Actor = { orgId: row.org_id, principal: { type: "human", id: row.user_id } };
    await ensureRoomSkills(db, { orgId: row.org_id, roomId: row.room_id, keys: SKILLS_BY_PACK.marketing, by: seba.principal });
    const ids: string[] = [];
    for (const member of SQUAD_SEED) {
      const id = await ensureAgent(db, row.org_id, member);
      ids.push(id);
      await saveProfile(db, row.org_id, id, member.template, {}, seba.principal);
    }
    const present = new Set((await db.query<{ principal_id: string }>(
      "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent'", [row.room_id]
    )).map((item) => item.principal_id));
    const missing = ids.filter((id) => !present.has(id));
    if (missing.length) {
      await rooms.addMembers(db, seba, row.room_id, missing.map((id) => ({ type: "agent" as const, id, role: "agent" as const })));
    }
    const soul = await getSoul(db, seba, row.room_id);
    if (!soul.markdown?.includes("especialistas por canal") || !soul.markdown?.includes("SDR")) {
      await saveSoul(db, seba, row.room_id, {
        baseVersion: soul.source === "room" ? soul.version : 0,
        ...GROWTH_SOUL,
        note: "Growth Squads ampliados (canales, ads, SDR, GTM)"
      });
    }
    // Actualizar Nico (Estrategia) a Estrategia & Go-to-Market si existe en la org.
    const [nico] = await db.query<{ id: string }>(
      "SELECT id FROM agent WHERE org_id = $1 AND slug = 'nico' AND archived_at IS NULL",
      [row.org_id]
    );
    if (nico) {
      await db.query(
        "UPDATE agent SET role = $3, name = COALESCE(NULLIF(name, ''), 'Nico') WHERE id = $1 AND org_id = $2",
        [nico.id, row.org_id, "Estrategia & Go-to-Market"]
      );
      await saveProfile(db, row.org_id, nico.id, "estrategia", {}, seba.principal);
    }
    placed.push({ orgId: row.org_id, agents: ids.length });
  }
  return placed;
}

/** Ejecución de muestra del sprint: hipótesis y tablero hechos, esperando la aprobación de hipótesis. */
async function seedSprintRun(db: Db, seba: Actor, roomId: string, growthId: string, board: { artifactId: string; revisionId: string | null }) {
  const key = "seed:marketing:growth_sprint";
  const [exists] = await db.query("SELECT id FROM workflow_run WHERE room_id = $1 AND idempotency_key = $2", [roomId, key]);
  if (exists) return;
  const definition = getWorkflowTemplate("growth_sprint")!;
  const inputs = { sprint: SPRINT.sprint, objetivo: SPRINT.objective, presupuesto: 2000 };
  const runId = newId();
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO workflow_run (id, org_id, room_id, workflow_key, definition_source, definition_version, definition, inputs, vars,
                                 status, idempotency_key, started_by_type, started_by_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'growth_sprint', 'template', $4, $5::jsonb, $6::jsonb, $7::jsonb, 'waiting', $8, 'human', $9, $10, $10)`,
      [runId, seba.orgId, roomId, definition.version ?? 1, json(definition), json(inputs), json({ tablero: board.artifactId }), key, seba.principal.id, at(40)]
    );
    const approval = definition.steps.find((step) => step.id === "aprobar_hipotesis")!;
    const done: Record<string, { input: unknown; output: unknown; agentId?: string; started: number; finished: number }> = {
      hipotesis: {
        input: { instruction: "Hipótesis del lunes", model: null }, agentId: growthId, started: 40, finished: 38,
        output: { text: HYPOTHESES, provider: "seed", model: "seed", messageId: null, revisionId: null, toolCalls: [] }
      },
      tablero: {
        input: { tool: "marketing.sprint_board" }, started: 38, finished: 37,
        output: { data: { artifactId: board.artifactId, revisionId: board.revisionId }, artifactId: board.artifactId, revisionId: board.revisionId, summary: `Creé «Tablero · ${SPRINT.sprint}».` }
      }
    };
    for (const [position, { step, parentId }] of flattenSteps(definition.steps).entries()) {
      const state = done[step.id];
      const waiting = step.id === approval.id;
      await q.query(
        `INSERT INTO workflow_run_step (run_id, step_id, parent_id, position, type, name, status, attempt, agent_id, input, output, started_at, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13)`,
        [
          runId, step.id, parentId, position, step.type, step.name,
          state ? "succeeded" : waiting ? "waiting" : "pending", state || waiting ? 1 : 0, state?.agentId ?? null,
          state ? json(state.input) : waiting
            ? json({ message: render(approval.type === "human_approval" ? approval.message : "", { run: { inputs } }), approverRoles: ["owner", "editor"], inputs: {} })
            : null,
          state ? json(state.output) : null,
          state ? at(state.started) : waiting ? at(37) : null,
          state ? at(state.finished) : null
        ]
      );
    }
  });
}

export async function seedMarketing(db: Db, seed: DemoSeed): Promise<void> {
  const sebaId = seed.users.seba;
  const roomId = seed.rooms.marketing;
  if (!sebaId || !roomId) return;
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: sebaId } };
  await ensureRoomSkills(db, { orgId: seed.orgId, roomId, keys: SKILLS_BY_PACK.marketing, by: seba.principal });

  const ids = new Map<string, string>();
  for (const member of SQUAD_SEED) {
    const id = await ensureAgent(db, seed.orgId, member);
    ids.set(member.template, id);
    seed.agents[member.slug] = id;
    await saveProfile(db, seed.orgId, id, member.template, {}, seba.principal);
  }
  const present = new Set((await db.query<{ principal_id: string }>(
    "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent'", [roomId]
  )).map((row) => row.principal_id));
  const missing = [...ids.values()].filter((id) => !present.has(id));
  if (missing.length) await rooms.addMembers(db, seba, roomId, missing.map((id) => ({ type: "agent" as const, id, role: "agent" as const })));

  const soul = await getSoul(db, seba, roomId);
  if (!soul.markdown?.includes(SOUL_MARKER)) {
    await saveSoul(db, seba, roomId, { baseVersion: soul.source === "room" ? soul.version : 0, ...GROWTH_SOUL, note: "Growth Squads del pack Marketing" });
  }

  if (seed.samples === false) return;
  const growth: Actor = { orgId: seed.orgId, principal: { type: "agent", id: ids.get("mkt-growth-paid")! } };
  const revops: Actor = { orgId: seed.orgId, principal: { type: "agent", id: ids.get("mkt-revops")! } };

  const board = await upsertMarketingArtifact({ db, actor: growth, roomId }, {
    type: "sprint_board", title: `Tablero · ${SPRINT.sprint}`, note: "Lunes de sprint: hipótesis",
    content: {
      ...SPRINT, startsOn: "2026-11-23", endsOn: "2026-12-06", phase: "hipotesis",
      hypotheses: [
        { id: "H1", statement: HYPOTHESES.split("\n")[0]!.slice(2), metric: "CPL", target: "-15 %", ice: { impact: 8, confidence: 7, ease: 8 }, status: "propuesta" },
        { id: "H2", statement: HYPOTHESES.split("\n")[1]!.slice(2), metric: "Conversión", target: "+20 %", ice: { impact: 9, confidence: 8, ease: 6 }, status: "propuesta" },
        { id: "H3", statement: HYPOTHESES.split("\n")[2]!.slice(2), metric: "CTR", target: "+25 %", ice: { impact: 7, confidence: 6, ease: 8 }, status: "propuesta" }
      ],
      tasks: [
        { id: "T1", title: "Variantes de copy y bocetos para H1", owner: "Creative Technologist", hypothesisId: "H1", status: "todo", due: "2026-11-25" },
        { id: "T2", title: "Conectar Typeform → speed-to-lead", owner: "RevOps Lead", hypothesisId: "H2", status: "doing", due: "2026-11-24" },
        { id: "T3", title: "Guion del reel testimonial", owner: "Editor de Vídeo", hypothesisId: "H3", status: "todo", due: "2026-11-26" }
      ]
    }
  });
  if (board.created) {
    await messages.postMessage(db, growth, roomId, {
      idempotencyKey: "seed:marketing:sprint", artifactRevisionId: board.revisionId,
      text: `Arrancó el ${SPRINT.sprint}. Dejé tres hipótesis en el tablero; necesito la aprobación para pasar a generación.`
    });
  }
  await seedSprintRun(db, seba, roomId, growth.principal.id, board);

  const calls = await upsertMarketingArtifact({ db, actor: revops, roomId }, {
    type: "call_campaign", title: "Llamadas · Recuperación 2026", note: "Resultados y análisis post-llamada",
    content: {
      source: { system: "odoo", dateFrom: "2026-01-01", dateTo: "2026-10-31", stages: ["Sin respuesta", "Perdido"], filters: { contacts: 538 } },
      schedule: { timezone: "America/Argentina/Buenos_Aires", windows: [{ days: ["lun", "mar", "mie", "jue", "vie"], from: "10:00", to: "13:00" }, { days: ["lun", "mar", "mie", "jue", "vie"], from: "16:00", to: "20:00" }] },
      script: {
        agent: "Retell", opening: "Hola, te llamo porque dejaste una consulta por la carrera y quería saber si todavía te interesa.",
        goals: ["Reactivar el interés", "Agendar una asesoría", "Enviar el dossier por WhatsApp"],
        objections: ["Precio de la cuota", "Horarios de cursada", "Ya se anotó en otro lado"]
      },
      retryPolicy: { maxAttempts: 3, spacingHours: 24, noAnswerOnly: true },
      status: "finished", batchId: "batch_seed_recuperacion_2026", results: CALL_RESULTS
    }
  });
  if (calls.created) {
    await messages.postMessage(db, revops, roomId, {
      idempotencyKey: "seed:marketing:calls", artifactRevisionId: calls.revisionId,
      text: "Cerró la campaña de recuperación: 538 llamadas y 66 leads recuperados (12,3 %). El CRM ya tiene las notas y la etapa «Recuperado»."
    });
  }

  await db.tx((q) => createScheduleTx(q, seba, roomId, {
    name: "Reporte diario de marketing", description: "Meta, Google Ads y GA4 con alertas de CPL y ajustes propuestos.",
    cron: "0 8 * * 1-5", timezone: "America/Argentina/Buenos_Aires",
    target: { type: "workflow", workflowId: "daily_marketing_report", inputs: {} },
    enabled: true, seedKey: "marketing.daily_report"
  }));
}

registerPackSeed("marketing", seedMarketing);
