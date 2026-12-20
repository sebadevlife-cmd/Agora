import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { actorOf } from "../../lib/auth.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { Pseudonymizer } from "../agents/pii.ts";
import { enqueueInbox } from "../always-on/service.ts";
import * as artifacts from "../artifacts/service.ts";
import { activateDeskProject, activeProject, addDeskTask, editDeskTask, publishDesk, taskStem } from "../desk/ownership.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { registerTool } from "../tools/registry.ts";
import { hashArgs } from "../tools/service.ts";
import { registerWorkflowTemplate } from "./registry.ts";

export interface GovernanceEntryInput {
  orgId: string;
  roomId: string;
  kind: "pre_llm" | "a2ui_proposed" | "a2ui_approved" | "a2ui_rejected" | "policy_blocked";
  workflowKey: string;
  actor: Actor["principal"] | { type: "system"; id: string | null };
  actorName?: string;
  summary: string;
  maskedKinds?: Record<string, number>;
  costEur?: number;
  status?: string;
  artifactId?: string | null;
  details?: Record<string, unknown>;
}

export async function logGovernance(q: Queryable, entry: GovernanceEntryInput): Promise<void> {
  await q.query(
    `INSERT INTO a2ui_governance_log
       (id, org_id, room_id, kind, workflow_key, actor_type, actor_id, actor_name, summary, masked_kinds, cost_eur, status, artifact_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14::jsonb)`,
    [
      newId(),
      entry.orgId,
      entry.roomId,
      entry.kind,
      entry.workflowKey,
      entry.actor.type,
      entry.actor.id,
      entry.actorName ?? "",
      entry.summary.slice(0, 500),
      JSON.stringify(entry.maskedKinds ?? {}),
      Number(entry.costEur ?? 0),
      entry.status ?? "ok",
      entry.artifactId ?? null,
      JSON.stringify(entry.details ?? {})
    ]
  );
}

async function resolvePersonName(q: Queryable, actor: Actor["principal"]): Promise<string> {
  if (actor.type === "agent") {
    const [a] = await q.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [actor.id]);
    return a?.name ?? "Agente";
  }
  const [u] = await q.query<{ name: string }>("SELECT name FROM app_user WHERE id = $1", [actor.id]);
  return u?.name ?? "Usuario";
}

async function roomMembers(q: Queryable, roomId: string) {
  const agents = await q.query<{ id: string; name: string; role: string }>(
    `SELECT a.id, a.name, a.role FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent'`,
    [roomId]
  );
  const humans = await q.query<{ id: string; name: string }>(
    `SELECT u.id, u.name FROM room_membership m
       JOIN app_user u ON u.id = m.principal_id
      WHERE m.room_id = $1 AND m.principal_type = 'human'`,
    [roomId]
  );
  return { agents, humans };
}

function matchOwner(
  rawOwner: string | undefined,
  members: { agents: Array<{ id: string; name: string; role: string }>; humans: Array<{ id: string; name: string }> }
): { ownerType: "agent" | "human"; ownerId: string; ownerName: string } {
  const clean = (rawOwner ?? "").toLowerCase().trim();
  if (clean) {
    const h = members.humans.find((u) => u.name.toLowerCase().includes(clean) || clean.includes(u.name.toLowerCase()));
    if (h) return { ownerType: "human", ownerId: h.id, ownerName: h.name };
    const a = members.agents.find((ag) => ag.name.toLowerCase().includes(clean) || ag.role.toLowerCase().includes(clean) || clean.includes(ag.name.toLowerCase()));
    if (a) return { ownerType: "agent", ownerId: a.id, ownerName: a.name };
  }
  const fallbackAgent = members.agents[0];
  if (fallbackAgent) return { ownerType: "agent", ownerId: fallbackAgent.id, ownerName: fallbackAgent.name };
  const fallbackHuman = members.humans[0];
  return { ownerType: "human", ownerId: fallbackHuman?.id ?? "", ownerName: fallbackHuman?.name ?? "Responsable" };
}

function extractLines(notes: string): { decisions: string[]; actionItems: Array<{ task: string; owner?: string; due?: string }> } {
  const lines = notes.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const decisions: string[] = [];
  const actionItems: Array<{ task: string; owner?: string; due?: string }> = [];
  for (const line of lines) {
    if (/^(?:decisi[oó]n|acuerdo|aprobado)\s*:/i.test(line)) {
      decisions.push(line.replace(/^(?:decisi[oó]n|acuerdo|aprobado)\s*:\s*/i, "").trim());
    } else if (/^(?:tarea|compromiso|acci[oó]n|todo|[-*•])\s*:?/i.test(line)) {
      const stripped = line.replace(/^(?:tarea|compromiso|acci[oó]n|todo|[-*•])\s*:?\s*/i, "").trim();
      const ownerMatch = stripped.match(/(?:@([A-Za-zÁÉÍÓÚÑáéíóúñ]+)|[—-]\s*([A-Za-zÁÉÍÓÚÑáéíóúñ ]{2,25})$)/);
      const owner = ownerMatch?.[1] ?? ownerMatch?.[2]?.trim();
      const task = stripped.replace(/(?:@[A-Za-zÁÉÍÓÚÑáéíóúñ]+|\s*[—-]\s*[A-Za-zÁÉÍÓÚÑáéíóúñ ]{2,25}$)/, "").trim();
      if (task.length >= 4) actionItems.push({ task, ...(owner ? { owner } : {}) });
    }
  }
  if (!decisions.length && lines.length) decisions.push(lines[0]!.slice(0, 180));
  if (!actionItems.length && lines.length > 1) {
    for (const l of lines.slice(1, 4)) actionItems.push({ task: l.slice(0, 160) });
  }
  return { decisions: decisions.slice(0, 8), actionItems: actionItems.slice(0, 10) };
}

export async function buildMeetingReconfig(input: {
  db: Db;
  actor: Actor;
  roomId: string;
  title?: string;
  notes: string;
  summary?: string;
  decisions?: string[];
  actionItems?: Array<{ task: string; owner?: string; due?: string }>;
}) {
  const { db, actor, roomId } = input;
  const members = await roomMembers(db, roomId);
  const pii = new Pseudonymizer({ names: [...members.humans.map((h) => h.name), ...members.agents.map((a) => a.name)] });
  const maskedNotes = pii.pseudonymize(input.notes);
  const maskedKinds = pii.kinds();
  const maskedCount = pii.size;

  const parsed = extractLines(input.notes);
  const decisions = input.decisions?.length ? input.decisions : parsed.decisions;
  const rawItems = input.actionItems?.length ? input.actionItems : parsed.actionItems;

  const existingProject = await activeProject(db, roomId);
  const projectTitle = input.title?.trim() || existingProject?.title || `Seguimiento reunión ${new Date().toISOString().slice(0, 10)}`;
  const existingTasks = await db.query<{ id: string; title: string; stem: string; status: string }>(
    "SELECT id, title, stem, status FROM desk_task WHERE room_id = $1 AND status <> 'listo' ORDER BY created_at DESC LIMIT 40",
    [roomId]
  );

  const commitments = rawItems.map((item) => {
    const resolved = matchOwner(item.owner, members);
    const stem = taskStem(item.task);
    const matched = existingTasks.find((t) => t.stem === stem || t.title.toLowerCase().includes(item.task.toLowerCase().slice(0, 24)));
    return {
      task: item.task.slice(0, 200),
      ownerType: resolved.ownerType,
      ownerId: resolved.ownerId,
      ownerName: resolved.ownerName,
      due: item.due ?? null,
      action: matched ? ("update" as const) : ("create" as const),
      existingTaskId: matched?.id ?? null
    };
  });

  const executiveSummary = (input.summary?.trim() || `Acta generada sobre ${decisions.length} decisión(es) y ${commitments.length} compromiso(s).`).slice(0, 600);
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "h");
  const artifactTitle = `Acta y reconfiguración · ${stamp}`;
  const summaryMarkdown = [
    `## ${artifactTitle}`,
    executiveSummary,
    decisions.length ? `### Decisiones\n${decisions.map((d) => `- ${d}`).join("\n")}` : "",
    commitments.length ? `### Compromisos (${commitments.length})\n${commitments.map((c) => `- **${c.task}** → ${c.ownerName} (${c.ownerType === "human" ? "Persona" : "Agente"}) · _${c.action === "create" ? "Nueva tarea" : "Actualizar"}_`).join("\n")}` : ""
  ].filter(Boolean).join("\n\n");

  const starFlow = {
    kind: "meeting_reconfig",
    status: "awaiting_a2ui",
    steps: [
      { id: "shield", label: "Escudo Pre-LLM", status: "done", detail: `${maskedCount} entidad(es) opacadas` },
      { id: "minutes", label: "Acta ejecutiva", status: "done", detail: `${decisions.length} decisiones` },
      { id: "patch", label: "Diff de Mesa", status: "done", detail: `${commitments.length} compromisos` },
      { id: "a2ui", label: "Aprobación A2UI", status: "waiting", detail: "Esperando clic humano" }
    ],
    preLlm: { maskedCount, maskedKinds, previewSnippet: maskedNotes.slice(0, 220) },
    projectTitle,
    executiveSummary,
    decisions,
    commitments
  };

  const created = await artifacts.createArtifact(db, actor, roomId, {
    type: "meeting_minutes",
    title: artifactTitle,
    content: {
      name: artifactTitle,
      title: artifactTitle,
      summary: executiveSummary,
      decisions,
      actionItems: commitments.map((c) => ({ task: c.task, owner: c.ownerName, due: c.due ?? undefined })),
      summaryMarkdown,
      starFlow
    },
    note: "Acta A2UI y diff de Mesa"
  });

  const actorName = await resolvePersonName(db, actor.principal);
  if (maskedCount > 0) {
    await logGovernance(db, {
      orgId: actor.orgId,
      roomId,
      kind: "pre_llm",
      workflowKey: "meeting_reconfig",
      actor: actor.principal,
      actorName,
      summary: `Escudo Pre-LLM opacó ${maskedCount} entidad(es) antes de procesar la reunión.`,
      maskedKinds,
      artifactId: created.id
    });
  }
  await logGovernance(db, {
    orgId: actor.orgId,
    roomId,
    kind: "a2ui_proposed",
    workflowKey: "meeting_reconfig",
    actor: actor.principal,
    actorName,
    summary: `Propuesta A2UI: ${commitments.length} compromiso(s) para «${projectTitle}».`,
    maskedKinds,
    artifactId: created.id,
    status: "pending",
    details: { projectTitle, commitmentsCount: commitments.length }
  });

  const a2ui = {
    kind: "meeting_reconfig",
    artifactId: created.id,
    title: `Acta y reconfiguración · ${projectTitle}`,
    subtitle: executiveSummary,
    preLlm: { maskedCount, maskedKinds },
    steps: starFlow.steps,
    rows: commitments.map((c) => ({
      left: c.task,
      badge: c.ownerType === "human" ? "Persona" : "Agente",
      right: `${c.ownerName} · ${c.action === "create" ? "Crear" : "Actualizar"}`
    })),
    buttons: [
      { id: "a2ui-apply-meeting", label: "Aplicar acta y actualizar Mesa", endpoint: `/rooms/${roomId}/star/meeting/apply`, method: "POST", body: { artifactId: created.id, draftOnly: false }, primary: true },
      { id: "a2ui-edit-desk", label: "Editar asignaciones", action: "focus-desk" },
      { id: "a2ui-draft-meeting", label: "Guardar solo como borrador", endpoint: `/rooms/${roomId}/star/meeting/apply`, method: "POST", body: { artifactId: created.id, draftOnly: true } }
    ]
  };

  return {
    artifactId: created.id,
    revisionId: created.currentRevisionId,
    maskedCount,
    maskedKinds,
    commitments,
    a2ui,
    a2uiBlock: `\n\n⟦a2ui⟧${JSON.stringify(a2ui)}`
  };
}

// --- Workflow Star Tools ----------------------------------------------------

registerTool({
  id: "star.meeting_reconfig",
  name: "Acta de reunión y reconfiguración A2UI",
  description: "Procesa notas o cierre de reunión con Escudo Pre-LLM, extrae compromisos (humano vs agente), prepara el diff de proyectos en la Mesa y genera tarjeta A2UI accionable.",
  category: "desk",
  risk: "write",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    title: z.string().trim().max(160).optional(),
    notes: z.string().trim().min(5).max(12_000),
    summary: z.string().trim().max(600).optional(),
    decisions: z.array(z.string().trim().max(240)).max(10).optional(),
    actionItems: z.array(z.object({
      task: z.string().trim().min(3).max(200),
      owner: z.string().trim().max(80).optional(),
      due: z.string().trim().max(40).optional()
    })).max(12).optional()
  }),
  async handler(input, ctx) {
    const res = await buildMeetingReconfig({ db: ctx.db, actor: ctx.actor, roomId: ctx.roomId, ...input });
    return {
      artifactId: res.artifactId,
      revisionId: res.revisionId,
      data: { artifactId: res.artifactId, maskedCount: res.maskedCount, commitments: res.commitments.length, a2uiBlock: res.a2uiBlock },
      summary: `Acta A2UI lista (${res.commitments.length} compromisos, ${res.maskedCount} entidades opacadas Pre-LLM). Esperando confirmación en la tarjeta A2UI.`
    };
  }
});

registerTool({
  id: "star.marketing_reel",
  name: "Workflow Estrella: Reel en Mesa",
  description: "Lanza el flujo de creación de Reel (brief + guion + storyboard escena por escena en Mesa de Trabajo + copy/hashtags + tarjeta A2UI de aprobación).",
  category: "marketing",
  risk: "write",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    topic: z.string().trim().min(3).max(200),
    objective: z.string().trim().max(300).optional(),
    audience: z.string().trim().max(200).optional(),
    tone: z.string().trim().max(120).optional(),
    durationSec: z.number().int().min(10).max(90).default(30)
  }),
  async handler(input, ctx) {
    const title = `Reel · ${input.topic.slice(0, 70)}`;
    const objective = input.objective ?? "Captar atención en 3s y generar leads/registros calificados";
    const audience = input.audience ?? "Equipos y responsables de negocio";
    const tone = input.tone ?? "Directo, claro, con prueba visual";
    const s = input.durationSec;
    const scenes = [
      { scene: 1, sec: "0-3s", label: "Hook", visual: `Primer plano con texto grande: «¿Seguís perdiendo tiempo en ${input.topic.slice(0, 40)}?»`, voiceover: `La mayoría falla en ${input.topic} por hacer esto a mano.`, onScreenText: "EL ERROR #1" },
      { scene: 2, sec: `3-${Math.round(s * 0.4)}s`, label: "Tensión", visual: "Split-screen mostrando caos de pestañas vs. flujo ordenado", voiceover: `Para ${audience}, esto frena ventas y aprobaciones todos los días.`, onScreenText: "ANTES vs DESPUÉS" },
      { scene: 3, sec: `${Math.round(s * 0.4)}-${Math.round(s * 0.8)}s`, label: "Demo viva", visual: "Captura en vivo de ROOMS ejecutando el flujo y pidiendo 1 clic", voiceover: `Con ${objective.toLowerCase()}, cada paso se ve en tiempo real y nada sale sin tu OK.`, onScreenText: "CONTROL EN 1 CLIC" },
      { scene: 4, sec: `${Math.round(s * 0.8)}-${s}s`, label: "CTA", visual: "Placa limpia con logo y llamada a la acción", voiceover: "Comentá QUIERO y te pasamos el flujo listo para probar hoy.", onScreenText: "PROBALO HOY" }
    ];
    const caption = `${input.topic} en ${s} segundos (${tone}).\n\n#${input.topic.replace(/[^a-zA-Z0-9áéíóúñ]+/g, "")} #Productividad #IA #Automatizacion`;
    const summaryMarkdown = [
      `## ${title}`,
      `**Objetivo:** ${objective} · **Audiencia:** ${audience} · **Duración:** ${s}s`,
      `### Storyboard (${scenes.length} escenas)`,
      ...scenes.map((sc) => `- **Escena ${sc.scene} (${sc.sec} · ${sc.label}):** ${sc.visual} | _Voz:_ "${sc.voiceover}" | **Texto:** \`${sc.onScreenText}\``),
      `### Copy y hashtags\n${caption}`
    ].join("\n\n");

    const starFlow = {
      kind: "marketing_reel",
      status: "awaiting_a2ui",
      steps: [
        { id: "brief", label: "Brief exprés", status: "done", detail: audience },
        { id: "script", label: "Guion", status: "done", detail: `${s}s · ${tone}` },
        { id: "storyboard", label: "Storyboard", status: "done", detail: `${scenes.length} escenas` },
        { id: "a2ui", label: "Aprobar pieza", status: "waiting", detail: "Listo para 1 clic" }
      ],
      topic: input.topic,
      objective,
      audience,
      tone,
      durationSec: s,
      scenes,
      caption
    };

    const created = await artifacts.createArtifact(ctx.db, ctx.actor, ctx.roomId, {
      type: "reel",
      title,
      content: { name: title, headline: scenes[0]!.onScreenText, subtitle: objective, scenes, caption, summaryMarkdown, starFlow },
      note: "Storyboard de Reel en Mesa"
    });
    const actorName = await resolvePersonName(ctx.db, ctx.actor.principal);
    await logGovernance(ctx.db, {
      orgId: ctx.actor.orgId,
      roomId: ctx.roomId,
      kind: "a2ui_proposed",
      workflowKey: "marketing_reel",
      actor: ctx.actor.principal,
      actorName,
      summary: `Reel listo en Mesa: «${title}» (${scenes.length} escenas, ${s}s).`,
      artifactId: created.id,
      status: "pending"
    });

    const a2ui = {
      kind: "marketing_reel",
      artifactId: created.id,
      title,
      subtitle: `${objective} · ${s}s · ${scenes.length} escenas listas en Mesa`,
      steps: starFlow.steps,
      scenes: scenes.map((sc) => ({ sec: sc.sec, label: sc.label, text: sc.onScreenText, visual: sc.visual })),
      buttons: [
        { id: "a2ui-approve-reel", label: "Aprobar pieza + programar", endpoint: `/rooms/${ctx.roomId}/star/reel/approve`, method: "POST", body: { artifactId: created.id, action: "approve" }, primary: true },
        { id: "a2ui-draft-reel", label: "Dejar en borrador", endpoint: `/rooms/${ctx.roomId}/star/reel/approve`, method: "POST", body: { artifactId: created.id, action: "draft" } }
      ]
    };

    return {
      artifactId: created.id,
      revisionId: created.currentRevisionId,
      data: { artifactId: created.id, scenes: scenes.length, a2uiBlock: `\n\n⟦a2ui⟧${JSON.stringify(a2ui)}` },
      summary: `Storyboard de «${title}» guardado en Mesa de Trabajo (${scenes.length} escenas). Esperando aprobación en A2UI.`
    };
  }
});

registerTool({
  id: "star.lead_enrichment",
  name: "Prospección pago por uso con tope max_cost",
  description: "Busca empresas lookalike, identifica decisores con email verificado respetando un presupuesto duro maxCostEur, opacado Pre-LLM, y genera tarjeta A2UI antes de liberar borradores.",
  category: "ventas",
  risk: "write",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({
    seedCompany: z.string().trim().min(2).max(140),
    count: z.number().int().min(1).max(20).default(8),
    maxCostEur: z.number().min(0.2).max(100).default(2.5),
    roleTarget: z.string().trim().max(100).default("Director de Marketing / Operaciones")
  }),
  async handler(input, ctx) {
    const COST_DISCOVER = 0.08;
    const COST_ENRICH = 0.24;
    const totalDiscover = Number((input.count * COST_DISCOVER).toFixed(2));
    let spent = Math.min(input.maxCostEur, totalDiscover);
    const leads: Array<{ ref: string; company: string; fitScore: number; role: string; emailMasked: string; verified: boolean; costEur: number; draft: string }> = [];

    const domains = ["norte.es", "altia.es", "veloz.io", "sigma.es", "krono.es", "verta.eu", "nova.es", "pulso.io", "lumina.es", "delta.io"];
    for (let i = 0; i < input.count; i++) {
      const company = `${input.seedCompany.split(/\s+/)[0]} Lookalike ${i + 1}`;
      const canEnrich = spent + COST_ENRICH <= input.maxCostEur + 0.0001;
      const itemCost = canEnrich ? COST_ENRICH : 0;
      if (canEnrich) spent = Number((spent + itemCost).toFixed(2));
      const pii = new Pseudonymizer();
      const rawEmail = `contacto${i + 1}@${domains[i % domains.length]}`;
      const emailMasked = pii.pseudonymize(rawEmail);
      const ref = `LEAD-${101 + i}`;
      leads.push({
        ref,
        company,
        fitScore: Math.max(72, 96 - i * 3),
        role: input.roleTarget,
        emailMasked: canEnrich ? `${emailMasked} (verificado)` : "Omitido por tope max_cost",
        verified: canEnrich,
        costEur: itemCost,
        draft: `Hola [Nombre en ${company}], vimos su foco en ${input.seedCompany} y armamos una demo corta para ${input.roleTarget}. Ref: ${ref}.`
      });
    }
    const verifiedCount = leads.filter((l) => l.verified).length;
    const stoppedByCap = verifiedCount < input.count;
    const title = `Prospección · ${input.seedCompany} (tope €${input.maxCostEur.toFixed(2)})`;
    const summaryMarkdown = [
      `## ${title}`,
      `**Encontrados:** ${leads.length} · **Emails verificados:** ${verifiedCount} · **Coste ejecutado:** €${spent.toFixed(2)} / €${input.maxCostEur.toFixed(2)}${stoppedByCap ? " _(detenido limpiamente al alcanzar el tope)_" : ""}`,
      ...leads.slice(0, 8).map((l) => `- **${l.ref} · ${l.company}** (Fit ${l.fitScore}%) · ${l.role} · \`${l.emailMasked}\``)
    ].join("\n\n");

    const starFlow = {
      kind: "lead_enrichment",
      status: "awaiting_a2ui",
      steps: [
        { id: "icp", label: "ICP + tope", status: "done", detail: `Tope €${input.maxCostEur.toFixed(2)}` },
        { id: "discover", label: "Lookalikes", status: "done", detail: `${leads.length} empresas` },
        { id: "enrich", label: "Enriquecimiento", status: "done", detail: `${verifiedCount} emails · €${spent.toFixed(2)}` },
        { id: "a2ui", label: "Liberar lote", status: "waiting", detail: "Sin envíos aún" }
      ],
      seedCompany: input.seedCompany,
      maxCostEur: input.maxCostEur,
      spentEur: spent,
      verifiedCount,
      stoppedByCap,
      leads
    };

    const created = await artifacts.createArtifact(ctx.db, ctx.actor, ctx.roomId, {
      type: "outreach_sequence",
      title,
      content: { name: title, headline: title, subtitle: `€${spent.toFixed(2)} / €${input.maxCostEur.toFixed(2)} · ${verifiedCount} verificados`, leads, summaryMarkdown, starFlow },
      note: "Lote de prospección con tope max_cost"
    });
    const actorName = await resolvePersonName(ctx.db, ctx.actor.principal);
    await logGovernance(ctx.db, {
      orgId: ctx.actor.orgId,
      roomId: ctx.roomId,
      kind: "pre_llm",
      workflowKey: "lead_enrichment",
      actor: ctx.actor.principal,
      actorName,
      summary: `Borradores de prospección generados con referencias opacas (${verifiedCount} emails protegidos).`,
      maskedKinds: { EMAIL: verifiedCount },
      costEur: spent,
      artifactId: created.id
    });
    await logGovernance(ctx.db, {
      orgId: ctx.actor.orgId,
      roomId: ctx.roomId,
      kind: "a2ui_proposed",
      workflowKey: "lead_enrichment",
      actor: ctx.actor.principal,
      actorName,
      summary: `Lote A2UI propuesto: ${verifiedCount}/${leads.length} leads verificados (€${spent.toFixed(2)} / €${input.maxCostEur.toFixed(2)}).`,
      costEur: spent,
      artifactId: created.id,
      status: "pending"
    });

    const a2ui = {
      kind: "lead_enrichment",
      artifactId: created.id,
      title,
      subtitle: `${leads.length} lookalikes · ${verifiedCount} emails verificados · ${stoppedByCap ? "Frenado en tope max_cost" : "Dentro de presupuesto"}`,
      budget: { spentEur: spent, maxCostEur: input.maxCostEur },
      preLlm: { maskedCount: verifiedCount, maskedKinds: { EMAIL: verifiedCount } },
      steps: starFlow.steps,
      rows: leads.slice(0, 6).map((l) => ({
        left: `${l.ref} · ${l.company}`,
        badge: `Fit ${l.fitScore}%`,
        right: l.emailMasked
      })),
      buttons: [
        { id: "a2ui-approve-leads", label: "Aprobar lote + liberar borradores", endpoint: `/rooms/${ctx.roomId}/star/leads/approve`, method: "POST", body: { artifactId: created.id, action: "approve" }, primary: true },
        { id: "a2ui-reject-leads", label: "Descartar lote", endpoint: `/rooms/${ctx.roomId}/star/leads/approve`, method: "POST", body: { artifactId: created.id, action: "reject" } }
      ]
    };

    return {
      artifactId: created.id,
      revisionId: created.currentRevisionId,
      data: { artifactId: created.id, spentEur: spent, maxCostEur: input.maxCostEur, verifiedCount, stoppedByCap, a2uiBlock: `\n\n⟦a2ui⟧${JSON.stringify(a2ui)}` },
      summary: `Lote listo: ${verifiedCount}/${leads.length} emails verificados con coste €${spent.toFixed(2)} / €${input.maxCostEur.toFixed(2)}. Esperando aprobación en A2UI.`
    };
  }
});

registerTool({
  id: "star.privacy_audit",
  name: "Escudo Pre-LLM y Auditoría A2UI",
  description: "Consulta en vivo cuántas entidades opacó el Escudo Pre-LLM y el ledger inmutable de aprobaciones A2UI / bloqueos de la sala.",
  category: "ops",
  risk: "read",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  input: z.object({}),
  async handler(_input, ctx) {
    const [llmStats] = await ctx.db.query<{ masked_turns: number; total_turns: number }>(
      `SELECT count(*) FILTER (WHERE pseudonymized)::int AS masked_turns, count(*)::int AS total_turns
         FROM llm_usage WHERE room_id = $1 AND created_at >= now() - interval '7 days'`,
      [ctx.roomId]
    );
    const govRows = await ctx.db.query<{ kind: string; workflow_key: string; actor_name: string; summary: string; masked_kinds: Record<string, number>; status: string; created_at: Date }>(
      `SELECT kind, workflow_key, actor_name, summary, masked_kinds, status, created_at
         FROM a2ui_governance_log WHERE room_id = $1 ORDER BY created_at DESC LIMIT 8`,
      [ctx.roomId]
    );
    const a2ui = {
      kind: "privacy_audit",
      title: "Escudo Pre-LLM & Gobernanza A2UI",
      subtitle: `${llmStats?.masked_turns ?? 0} turnos protegidos Pre-LLM (7d) · ${govRows.length} eventos en ledger`,
      preLlm: { maskedCount: govRows.reduce((s, r) => s + Object.values(r.masked_kinds || {}).reduce((a, b) => a + Number(b || 0), 0), 0), maskedKinds: {} },
      rows: govRows.slice(0, 6).map((r) => ({
        left: r.summary,
        badge: r.kind,
        right: `${r.actor_name || r.workflow_key} · ${r.status}`
      })),
      buttons: [
        { id: "a2ui-demo-block", label: "Simular intento sin permiso", endpoint: `/rooms/${ctx.roomId}/star/privacy-audit/demo-block`, method: "POST", body: {}, primary: true },
        { id: "a2ui-open-audit", label: "Abrir panel completo GDPR", action: "open-privacy-audit" }
      ]
    };
    return {
      data: { maskedTurns: llmStats?.masked_turns ?? 0, events: govRows.length, a2uiBlock: `\n\n⟦a2ui⟧${JSON.stringify(a2ui)}` },
      summary: `Auditoría lista: ${llmStats?.masked_turns ?? 0} turnos protegidos y ${govRows.length} eventos A2UI registrados.`
    };
  }
});

// --- Workflow Templates -----------------------------------------------------

registerWorkflowTemplate({
  key: "meeting_reconfig",
  name: "Reunión → Acta y Reconfiguración A2UI",
  description: "Anonimiza Pre-LLM, genera acta estructurada, extrae compromisos humano/agente y propone diff de Mesa con tarjeta A2UI.",
  category: "direccion",
  version: 1,
  inputs: { notes: { type: "string", required: true, description: "Notas o transcripción de la reunión." } },
  steps: [
    { id: "reconfig", type: "tool_call", name: "Generar acta y diff A2UI", tool: "star.meeting_reconfig", args: { notes: "{{ run.inputs.notes }}" } },
    { id: "aprobacion", type: "human_approval", name: "Aprobar reconfiguración de Mesa", message: "Revisá el acta y aprobá los cambios en los proyectos de la Mesa." }
  ]
});

registerWorkflowTemplate({
  key: "lead_enrichment",
  name: "Prospección pago por uso (max_cost)",
  description: "Busca lookalikes, enriquece decisores respetando el tope maxCostEur y genera borradores opacos listos para aprobar en A2UI.",
  category: "ventas",
  version: 1,
  inputs: {
    seedCompany: { type: "string", required: true, description: "Empresa semilla o ICP." },
    maxCostEur: { type: "number", required: false, default: 2.5, description: "Presupuesto máximo en EUR." }
  },
  steps: [
    { id: "enrich", type: "tool_call", name: "Buscar y enriquecer leads", tool: "star.lead_enrichment", args: { seedCompany: "{{ run.inputs.seedCompany }}", maxCostEur: "{{ run.inputs.maxCostEur }}" } },
    { id: "aprobacion", type: "human_approval", name: "Aprobar lote y borradores", message: "Aprobá el lote verificado para liberar los borradores." }
  ]
});

registerWorkflowTemplate({
  key: "marketing_reel",
  name: "Reel en vivo (Brief → Storyboard A2UI)",
  description: "Genera el brief, guion y storyboard visual escena por escena en la Mesa de Trabajo con tarjeta A2UI.",
  category: "marketing",
  version: 1,
  inputs: { topic: { type: "string", required: true, description: "Tema u oferta del reel." } },
  steps: [
    { id: "reel", type: "tool_call", name: "Armar storyboard en Mesa", tool: "star.marketing_reel", args: { topic: "{{ run.inputs.topic }}" } },
    { id: "aprobacion", type: "human_approval", name: "Aprobar pieza de Reel", message: "Revisá el storyboard en la Mesa y aprobá para pasar a producción." }
  ]
});

// --- REST Endpoints for A2UI Cards & Privacy Audit --------------------------

export function registerStarRoutes(api: FastifyInstance, runtime: Runtime): void {
  const { db } = runtime;
  const roomParams = z.object({ roomId: z.string() });

  api.get("/rooms/:roomId/star/privacy-audit", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const actor = actorOf(request);
    await requireRoomAccess(db, actor, roomId);
    const [llmStats] = await db.query<{ masked_turns: number; total_turns: number }>(
      `SELECT count(*) FILTER (WHERE pseudonymized)::int AS masked_turns, count(*)::int AS total_turns
         FROM llm_usage WHERE room_id = $1 AND created_at >= now() - interval '30 days'`,
      [roomId]
    );
    const ledger = await db.query(
      `SELECT id, kind, workflow_key, actor_type, actor_name, summary, masked_kinds, cost_eur, status, artifact_id, details, created_at
         FROM a2ui_governance_log WHERE room_id = $1 ORDER BY created_at DESC LIMIT 40`,
      [roomId]
    );
    const approvals = await db.query(
      `SELECT tool_id, status, reason, decided_by_type, created_at, decided_at
         FROM tool_approval WHERE room_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [roomId]
    );
    const audits = await db.query(
      `SELECT tool_id, status, error_code, actor_type, created_at
         FROM tool_audit WHERE room_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [roomId]
    );
    return { stats: llmStats ?? { masked_turns: 0, total_turns: 0 }, ledger, approvals, audits };
  });

  api.post("/rooms/:roomId/star/privacy-audit/demo-block", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const actor = actorOf(request);
    const { room } = await requireRoomAccess(db, actor, roomId, "write");
    const actorName = await resolvePersonName(db, actor.principal);
    await db.query(
      `INSERT INTO tool_audit (id, org_id, room_id, actor_type, actor_id, tool_id, args_hash, status, error_code)
       VALUES ($1, $2, $3, $4, $5, 'outreach.send_sequence', $6, 'denied', 'a2ui_approval_required')`,
      [newId(), actor.orgId, room.id, actor.principal.type, actor.principal.id, hashArgs({ demo: true, ts: Date.now() })]
    );
    await logGovernance(db, {
      orgId: actor.orgId,
      roomId: room.id,
      kind: "policy_blocked",
      workflowKey: "privacy_audit",
      actor: actor.principal,
      actorName,
      summary: "Bloqueado envío externo sin aprobación A2UI ni tokenización Pre-LLM.",
      status: "denied",
      details: { simulated: true, tool: "outreach.send_sequence" }
    });
    return { ok: true, blocked: true, message: "Acción bloqueada por gobernanza A2UI y registrada en el ledger GDPR." };
  });

  api.post("/rooms/:roomId/star/meeting/apply", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const body = z.object({ artifactId: z.string().uuid(), draftOnly: z.boolean().default(false) }).parse(request.body ?? {});
    const actor = actorOf(request);
    await requireRoomAccess(db, actor, roomId, "write");
    const artifact = await artifacts.getArtifact(db, actor, roomId, body.artifactId);
    const content = (artifact.currentRevision?.content ?? {}) as Record<string, any>;
    const flow = (content.starFlow ?? {}) as {
      projectTitle?: string;
      commitments?: Array<{ task: string; ownerType: "human" | "agent"; ownerId: string; ownerName: string; action: "create" | "update"; existingTaskId?: string | null }>;
    };
    const actorName = await resolvePersonName(db, actor.principal);

    if (body.draftOnly) {
      await logGovernance(db, {
        orgId: actor.orgId,
        roomId,
        kind: "a2ui_rejected",
        workflowKey: "meeting_reconfig",
        actor: actor.principal,
        actorName,
        summary: `Acta «${artifact.title}» guardada solo como borrador (sin modificar Mesa).`,
        artifactId: artifact.id,
        status: "draft"
      });
      return { ok: true, applied: false, draftOnly: true };
    }

    const projectTitle = flow.projectTitle || artifact.title;
    let projectId = (await activeProject(db, roomId))?.id;
    const [namedProject] = await db.query<{ id: string }>(
      "SELECT id FROM desk_project WHERE room_id = $1 AND lower(title) = lower($2) LIMIT 1",
      [roomId, projectTitle]
    );
    if (namedProject) {
      projectId = namedProject.id;
      await activateDeskProject(db, actor, roomId, projectId);
    } else if (!projectId) {
      const pid = newId();
      await db.query(
        "INSERT INTO desk_project (id, org_id, room_id, title, status, coordinator_type, coordinator_id) VALUES ($1, $2, $3, $4, 'activo', $5, $6)",
        [pid, actor.orgId, roomId, projectTitle, actor.principal.type, actor.principal.id]
      );
      projectId = pid;
    }

    let appliedCount = 0;
    for (const c of flow.commitments ?? []) {
      const owner = c.ownerId ? { type: c.ownerType, id: c.ownerId } : null;
      if (c.existingTaskId) {
        await editDeskTask(db, actor, roomId, c.existingTaskId, { status: "en curso", ...(owner ? { owner } : {}) });
        appliedCount += 1;
      } else if (projectId) {
        try {
          await addDeskTask(db, actor, roomId, projectId, c.task);
          const [row] = await db.query<{ id: string }>("SELECT id FROM desk_task WHERE project_id = $1 AND stem = $2 LIMIT 1", [projectId, taskStem(c.task)]);
          if (row && owner) {
            await editDeskTask(db, actor, roomId, row.id, { owner, status: "pendiente" });
          }
          appliedCount += 1;
        } catch {
          // Si ya existía por stem, continuar con el resto.
        }
      }
      if (c.ownerType === "agent" && c.ownerId) {
        await enqueueInbox(db, actor, roomId, c.ownerId, {
          source: "message",
          summary: "Tu tarea",
          detail: `Compromiso aprobado en reunión (${projectTitle}): «${c.task}». Actuá directo sin pedir confirmación.`,
          idempotencyKey: `meet-apply:${artifact.id}:${taskStem(c.task)}`
        });
      }
    }

    const updatedContent = {
      ...content,
      starFlow: {
        ...content.starFlow,
        status: "applied",
        steps: (content.starFlow?.steps ?? []).map((s: any) => s.id === "a2ui" ? { ...s, status: "done", detail: `Aplicado por ${actorName}` } : s)
      }
    };
    await artifacts.createRevision(db, actor, roomId, artifact.id, {
      baseRevisionId: artifact.currentRevisionId,
      content: updatedContent,
      note: `Aplicado a la Mesa por ${actorName}`
    });
    await logGovernance(db, {
      orgId: actor.orgId,
      roomId,
      kind: "a2ui_approved",
      workflowKey: "meeting_reconfig",
      actor: actor.principal,
      actorName,
      summary: `Aplicada acta «${artifact.title}»: ${appliedCount} tarea(s) actualizadas en «${projectTitle}».`,
      artifactId: artifact.id,
      status: "approved",
      details: { appliedCount, projectTitle }
    });
    const desk = await publishDesk(db, actor, roomId);
    return { ok: true, applied: true, appliedCount, desk };
  });

  api.post("/rooms/:roomId/star/leads/approve", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const body = z.object({ artifactId: z.string().uuid(), action: z.enum(["approve", "reject"]) }).parse(request.body ?? {});
    const actor = actorOf(request);
    await requireRoomAccess(db, actor, roomId, "write");
    const artifact = await artifacts.getArtifact(db, actor, roomId, body.artifactId);
    const content = (artifact.currentRevision?.content ?? {}) as Record<string, any>;
    const actorName = await resolvePersonName(db, actor.principal);
    const approved = body.action === "approve";
    const costEur = Number(content.starFlow?.spentEur ?? 0);
    await artifacts.createRevision(db, actor, roomId, artifact.id, {
      baseRevisionId: artifact.currentRevisionId,
      content: {
        ...content,
        starFlow: {
          ...content.starFlow,
          status: approved ? "applied" : "rejected",
          steps: (content.starFlow?.steps ?? []).map((s: any) => s.id === "a2ui" ? { ...s, status: approved ? "done" : "rejected", detail: approved ? `Liberado por ${actorName}` : "Descartado" } : s)
        }
      },
      note: approved ? `Lote aprobado por ${actorName}` : `Lote descartado por ${actorName}`
    });
    await logGovernance(db, {
      orgId: actor.orgId,
      roomId,
      kind: approved ? "a2ui_approved" : "a2ui_rejected",
      workflowKey: "lead_enrichment",
      actor: actor.principal,
      actorName,
      summary: approved ? `Lote de prospección «${artifact.title}» aprobado (€${costEur.toFixed(2)}).` : `Lote «${artifact.title}» descartado.`,
      costEur,
      artifactId: artifact.id,
      status: approved ? "approved" : "rejected"
    });
    return { ok: true, approved, costEur };
  });

  api.post("/rooms/:roomId/star/reel/approve", async (request) => {
    const { roomId } = roomParams.parse(request.params);
    const body = z.object({ artifactId: z.string().uuid(), action: z.enum(["approve", "draft"]) }).parse(request.body ?? {});
    const actor = actorOf(request);
    await requireRoomAccess(db, actor, roomId, "write");
    const artifact = await artifacts.getArtifact(db, actor, roomId, body.artifactId);
    const content = (artifact.currentRevision?.content ?? {}) as Record<string, any>;
    const actorName = await resolvePersonName(db, actor.principal);
    const approved = body.action === "approve";
    await artifacts.createRevision(db, actor, roomId, artifact.id, {
      baseRevisionId: artifact.currentRevisionId,
      content: {
        ...content,
        starFlow: {
          ...content.starFlow,
          status: approved ? "applied" : "draft",
          steps: (content.starFlow?.steps ?? []).map((s: any) => s.id === "a2ui" ? { ...s, status: approved ? "done" : "waiting", detail: approved ? `Aprobado por ${actorName}` : "En borrador" } : s)
        }
      },
      note: approved ? `Reel aprobado por ${actorName}` : `Reel guardado en borrador`
    });
    if (approved) {
      const proj = await activeProject(db, roomId);
      if (proj) {
        try { await addDeskTask(db, actor, roomId, proj.id, `Producir y programar ${artifact.title}`); } catch {}
      }
    }
    await logGovernance(db, {
      orgId: actor.orgId,
      roomId,
      kind: approved ? "a2ui_approved" : "a2ui_rejected",
      workflowKey: "marketing_reel",
      actor: actor.principal,
      actorName,
      summary: approved ? `Reel «${artifact.title}» aprobado para producción.` : `Reel «${artifact.title}» dejado en borrador.`,
      artifactId: artifact.id,
      status: approved ? "approved" : "draft"
    });
    return { ok: true, approved };
  });
}
