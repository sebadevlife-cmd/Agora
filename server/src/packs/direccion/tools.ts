import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { badRequest } from "../../lib/errors.ts";
import { findPeople, personKey } from "../../lib/people.ts";
import type { Principal } from "../../lib/principal.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import { registerTool, type ToolContext } from "../../modules/packs/index.ts";
import { bullets, isoDate, md, round, table, today } from "../_shared/content.ts";
import { strictRooms } from "../_shared/policy.ts";
import { findArtifact, onBehalfOf, saveArtifact, savedOutput } from "../_shared/tools.ts";
import { okrTreeSchema } from "./artifacts.ts";

// --- Resumen entre salas -------------------------------------------------------

interface DigestRoom {
  id: string;
  name: string;
  kind: string;
  strict: boolean;
  piece: { title: string; type: string; label: string | null; summary: string } | null;
  recentMessages: string[];
  pendingApprovals: number;
  activeRuns: number;
}

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

function summaryOf(content: Record<string, unknown>): string {
  if (typeof content.summaryMarkdown === "string" && content.summaryMarkdown.trim()) return content.summaryMarkdown;
  const parts = [content.headline, content.subtitle, ...(Array.isArray(content.points) ? content.points : [])].filter((part) => typeof part === "string");
  return parts.join(" · ");
}

/**
 * Salas que la persona puede ver (nunca más): la que pidió el resumen, o quien encoló el
 * trabajo del agente. Sin persona, sólo las salas del propio agente. Cada sala se vuelve a
 * comprobar con requireRoomAccess. Las salas con residencia estricta aportan sólo metadatos.
 */
async function collectDigest(ctx: ToolContext, input: { maxRooms: number; maxMessagesPerRoom: number }) {
  const principal: Principal = (await onBehalfOf(ctx)) ?? ctx.actor.principal;
  const viewer = { orgId: ctx.actor.orgId, principal };
  const candidates = await ctx.db.query<{ id: string }>(
    `SELECT r.id FROM room r
       JOIN room_membership m ON m.room_id = r.id AND m.principal_type = $2 AND m.principal_id = $3
      WHERE r.org_id = $1 AND r.archived_at IS NULL AND r.id <> $4
      ORDER BY r.kind, r.name
      LIMIT $5`,
    [ctx.actor.orgId, principal.type, principal.id, ctx.roomId, input.maxRooms]
  );
  const strict = await strictRooms(ctx.db, candidates.map((row) => row.id));
  const rooms: DigestRoom[] = [];
  for (const candidate of candidates) {
    const { room } = await requireRoomAccess(ctx.db, viewer, candidate.id);
    const [counts] = await ctx.db.query<{ approvals: string; steps: string; runs: string }>(
      `SELECT (SELECT count(*) FROM tool_approval WHERE room_id = $1 AND status = 'pending') AS approvals,
              (SELECT count(*) FROM workflow_run_step s JOIN workflow_run w ON w.id = s.run_id
                WHERE w.room_id = $1 AND s.status = 'waiting' AND s.type = 'human_approval' AND w.status IN ('running', 'waiting')) AS steps,
              (SELECT count(*) FROM workflow_run WHERE room_id = $1 AND status IN ('running', 'waiting')) AS runs`,
      [room.id]
    );
    const entry: DigestRoom = {
      id: room.id, name: room.name, kind: room.kind, strict: strict.has(room.id), piece: null, recentMessages: [],
      pendingApprovals: Number(counts?.approvals ?? 0) + Number(counts?.steps ?? 0), activeRuns: Number(counts?.runs ?? 0)
    };
    if (!entry.strict) {
      const latest = (await artifacts.listArtifacts(ctx.db, viewer, room.id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (latest) {
        entry.piece = {
          title: latest.title, type: latest.type, label: latest.currentRevision?.label ?? null,
          summary: clip(summaryOf(latest.currentRevision?.content ?? {}).replace(/\s+/g, " ").trim(), 400)
        };
      }
      if (input.maxMessagesPerRoom > 0) {
        const messages = await ctx.db.query<{ author_type: "human" | "agent"; author_id: string; text: string }>(
          "SELECT author_type, author_id, text FROM message WHERE room_id = $1 ORDER BY seq DESC LIMIT $2",
          [room.id, input.maxMessagesPerRoom]
        );
        const people = await findPeople(ctx.db, ctx.actor.orgId, messages.map((row) => ({ type: row.author_type, id: row.author_id })));
        entry.recentMessages = messages.reverse().map((row) =>
          `${people.get(personKey({ type: row.author_type, id: row.author_id }))?.name ?? "Alguien"}: ${clip(row.text.replace(/\s+/g, " "), 200)}`);
      }
    }
    rooms.push(entry);
  }
  return { principal, rooms };
}

function digestMarkdown(date: string, rooms: DigestRoom[]): string {
  const pending = rooms.filter((room) => room.pendingApprovals > 0);
  const sections = rooms.map((room) => {
    if (room.strict) {
      return `### ${room.name}\nSala con residencia de datos estricta: sólo metadatos. Aprobaciones pendientes: ${room.pendingApprovals}. Flujos activos: ${room.activeRuns}.`;
    }
    return md(
      `### ${room.name}`,
      room.piece ? `**Pieza:** «${room.piece.title}» (${room.piece.type}, ${room.piece.label ?? "—"}). ${room.piece.summary}` : "Sin piezas en la mesa.",
      room.recentMessages.length ? `**Últimos mensajes:**\n${bullets(room.recentMessages)}` : null,
      `Aprobaciones pendientes: ${room.pendingApprovals} · Flujos activos: ${room.activeRuns}`
    );
  });
  return md(
    `## Resumen de salas — ${date}`,
    `**En una línea:** ${rooms.length} salas revisadas; ${pending.length ? `${pending.length} con aprobaciones pendientes (${pending.map((room) => room.name).join(", ")})` : "no hay aprobaciones pendientes"}.`,
    ...sections
  ).slice(0, 10_000);
}

registerTool({
  id: "briefing.rooms_digest",
  name: "Resumen entre salas",
  description:
    "Resume el estado de las otras salas a las que tiene acceso la persona que pidió el trabajo (piezas, últimos mensajes, aprobaciones y flujos pendientes). Nunca incluye salas ajenas; de las salas con residencia estricta sólo da metadatos.",
  category: "direccion",
  risk: "read",
  input: z.object({
    maxRooms: z.number().int().min(1).max(50).default(20),
    maxMessagesPerRoom: z.number().int().min(0).max(10).default(3),
    date: isoDate.optional()
  }),
  async handler(input, ctx) {
    const { principal, rooms } = await collectDigest(ctx, input);
    const date = input.date ?? today();
    return {
      data: {
        date,
        onBehalfOf: principal,
        rooms,
        roomIds: rooms.map((room) => room.id),
        pendingApprovals: rooms.reduce((sum, room) => sum + room.pendingApprovals, 0),
        markdown: digestMarkdown(date, rooms)
      },
      summary: `Revisé ${rooms.length} salas.`
    };
  }
});

// --- OKR ------------------------------------------------------------------------

type OkrTree = ReturnType<typeof okrTreeSchema.parse>;

function elapsedFraction(period: OkrTree["period"], asOf: string): number {
  if (!period.start || !period.end) return 0.5;
  const start = Date.parse(period.start);
  const end = Date.parse(period.end);
  const now = Date.parse(asOf);
  if (!(end > start)) return 0.5;
  return Math.min(1, Math.max(0, (now - start) / (end - start)));
}

/** Progreso de un KR (0–1) aunque el objetivo sea bajar un número (target < start). */
export function krProgress(kr: { start: number; target: number; current: number }): number {
  if (kr.target === kr.start) return kr.current === kr.target ? 1 : 0;
  return Math.min(1, Math.max(0, (kr.current - kr.start) / (kr.target - kr.start)));
}

export function scoreOkrs(tree: OkrTree, updates: Record<string, number>, asOf: string, onTrackMargin: number, offTrackGap: number) {
  const expected = elapsedFraction(tree.period, asOf);
  const counts = { onTrack: 0, atRisk: 0, offTrack: 0 };
  const flagged: string[] = [];
  const objectives = tree.objectives.map((objective) => ({
    ...objective,
    keyResults: objective.keyResults.map((kr) => {
      const current = updates[kr.id] ?? kr.current;
      const progress = round(krProgress({ ...kr, current }), 3);
      const gap = expected - progress;
      const status = progress >= 1 ? "done" as const : gap <= onTrackMargin ? "on_track" as const : gap <= offTrackGap ? "at_risk" as const : "off_track" as const;
      if (status === "on_track" || status === "done") counts.onTrack += 1;
      else if (status === "at_risk") counts.atRisk += 1;
      else counts.offTrack += 1;
      if (status === "at_risk" || status === "off_track") flagged.push(`${kr.id} «${kr.title}»: ${Math.round(progress * 100)} % (esperado ${Math.round(expected * 100)} %)`);
      return { ...kr, current, progress, status, lastCheckIn: updates[kr.id] !== undefined ? asOf : kr.lastCheckIn };
    })
  }));
  return { objectives, expected: round(expected, 3), counts, flagged };
}

const statusLabel: Record<string, string> = { not_started: "sin empezar", on_track: "en camino", at_risk: "en riesgo", off_track: "desviado", done: "logrado" };

registerTool({
  id: "strategy.okr_checkin",
  name: "Check-in de OKR",
  description: "Registra los valores actuales de los KR, calcula progreso contra lo esperado a la fecha y marca KR en riesgo o desviados en el árbol de OKR de la sala.",
  category: "direccion",
  risk: "write",
  input: z.object({
    artifactId: z.string().uuid().optional(),
    updates: z.record(z.string(), z.number()).default({}),
    asOf: isoDate.optional(),
    onTrackMargin: z.number().min(0).max(1).default(0.1),
    offTrackGap: z.number().min(0).max(1).default(0.25)
  }),
  async handler(input, ctx) {
    const artifact = await findArtifact(ctx, "okr_tree", input.artifactId);
    if (!artifact?.currentRevision) throw badRequest("no_okr_tree", "La sala no tiene un árbol de OKR. Creá uno con el flujo de planificación trimestral.");
    const tree = okrTreeSchema.parse(artifact.currentRevision.content);
    const asOf = input.asOf ?? today();
    const scored = scoreOkrs(tree, input.updates, asOf, input.onTrackMargin, Math.max(input.offTrackGap, input.onTrackMargin));
    const rows = scored.objectives.flatMap((objective) => objective.keyResults.map((kr) =>
      [objective.id, `${kr.id} ${kr.title}`, `${kr.current}${kr.unit ? ` ${kr.unit}` : ""} / ${kr.target}`, `${Math.round((kr.progress ?? 0) * 100)} %`, statusLabel[kr.status] ?? kr.status]));
    const summaryMarkdown = md(
      `## OKR ${tree.period.label} — check-in ${asOf}`,
      `Progreso esperado a la fecha: **${Math.round(scored.expected * 100)} %**. En camino: ${scored.counts.onTrack} · En riesgo: ${scored.counts.atRisk} · Desviados: ${scored.counts.offTrack}.`,
      table(["Objetivo", "KR", "Actual / meta", "Progreso", "Estado"], rows),
      scored.flagged.length ? `### Para mirar\n${bullets(scored.flagged)}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "okr_tree", title: artifact.title, artifactId: artifact.id, note: `Check-in ${asOf}`,
      content: {
        ...tree, objectives: scored.objectives, summaryMarkdown,
        lastReview: { asOf, expectedProgress: scored.expected, ...scored.counts }
      }
    });
    return savedOutput(saved, { ...scored.counts, expectedProgress: scored.expected, flagged: scored.flagged, markdown: summaryMarkdown },
      `Check-in ${asOf}: ${scored.counts.atRisk} KR en riesgo y ${scored.counts.offTrack} desviados.`);
  }
});

// --- Plan, decisiones y actas -----------------------------------------------------

const objectiveInput = z.object({
  title: z.string().trim().min(1).max(300),
  why: z.string().max(800).optional(),
  owner: z.string().max(120).optional(),
  keyResults: z.array(z.object({
    title: z.string().trim().min(1).max(300), start: z.number().default(0), target: z.number(), unit: z.string().max(30).default(""), owner: z.string().max(120).optional()
  })).min(1).max(5)
});

registerTool({
  id: "strategy.draft_plan",
  name: "Borrador de plan trimestral",
  description: "Crea el plan estratégico del período (temas, objetivos, iniciativas y riesgos) y su árbol de OKR, recortado al máximo de objetivos que fijó la sala.",
  category: "direccion",
  risk: "write",
  input: z.object({
    horizon: z.string().trim().min(1).max(60),
    start: isoDate.optional(),
    end: isoDate.optional(),
    diagnosis: z.string().max(3000).optional(),
    themes: z.array(z.string().trim().min(1).max(200)).max(8).default([]),
    objectives: z.array(objectiveInput).max(10).default([]),
    risks: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
    maxObjectives: z.number().int().min(1).max(10).default(3)
  }),
  async handler(input, ctx) {
    const objectives = input.objectives.slice(0, input.maxObjectives);
    const dropped = input.objectives.slice(input.maxObjectives).map((objective) => objective.title);
    const planMarkdown = md(
      `## Plan ${input.horizon}`,
      input.diagnosis ? `### Diagnóstico\n${input.diagnosis}` : null,
      input.themes.length ? `### Temas\n${bullets(input.themes)}` : null,
      objectives.length ? `### Objetivos\n${bullets(objectives.map((objective) => `${objective.title}${objective.why ? ` — ${objective.why}` : ""}`))}` : "### Objetivos\nPendientes de definir.",
      dropped.length ? `### Fuera de foco este período\n${bullets(dropped)}` : null,
      input.risks.length ? `### Riesgos\n${bullets(input.risks)}` : null
    );
    const plan = await saveArtifact(ctx, {
      type: "strategic_plan", title: `Plan ${input.horizon}`, note: "Borrador del plan",
      content: {
        horizon: input.horizon, diagnosis: input.diagnosis, summaryMarkdown: planMarkdown, status: "in_review",
        themes: input.themes.map((title) => ({ title, rationale: "" })),
        objectives: objectives.map((objective) => ({ title: objective.title, why: objective.why ?? "", owner: objective.owner })),
        initiatives: [], risks: input.risks.map((risk) => ({ risk, mitigation: "" }))
      }
    });
    let okrTreeId: string | null = null;
    if (objectives.length) {
      const tree = {
        period: { label: input.horizon, start: input.start, end: input.end },
        objectives: objectives.map((objective, i) => ({
          id: `O${i + 1}`, title: objective.title, owner: objective.owner, why: objective.why,
          keyResults: objective.keyResults.map((kr, k) => ({ id: `O${i + 1}.KR${k + 1}`, title: kr.title, unit: kr.unit, start: kr.start, target: kr.target, current: kr.start, owner: kr.owner, status: "not_started" }))
        }))
      };
      const okrMarkdown = md(`## OKR ${input.horizon}`, ...tree.objectives.map((objective) =>
        `### ${objective.id}. ${objective.title}\n${bullets(objective.keyResults.map((kr) => `${kr.id}: ${kr.title} (de ${kr.start} a ${kr.target}${kr.unit ? ` ${kr.unit}` : ""})`))}`));
      okrTreeId = (await saveArtifact(ctx, { type: "okr_tree", title: `OKR ${input.horizon}`, note: "Árbol inicial", content: { ...tree, summaryMarkdown: okrMarkdown } })).artifactId;
    }
    return savedOutput(plan, { okrTreeId, objectives: objectives.length, dropped, markdown: planMarkdown },
      `Armé el plan ${input.horizon} con ${objectives.length} objetivos.`);
  }
});

registerTool({
  id: "strategy.record_decision",
  name: "Registrar una decisión",
  description: "Deja un registro de decisión (contexto, opciones, decisión, fundamento, responsable y fecha de revisión).",
  category: "direccion",
  risk: "write",
  input: z.object({
    title: z.string().trim().min(1).max(140),
    context: z.string().trim().min(1).max(20_000).transform((value) => value.slice(0, 4000)),
    options: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
    decision: z.string().trim().min(1).max(2000),
    rationale: z.string().max(3000).nullish().transform((value) => value ?? ""),
    owner: z.string().max(120).optional(),
    status: z.enum(["proposed", "accepted", "rejected", "superseded"]).default("accepted"),
    reviewDate: isoDate.optional(),
    date: isoDate.optional()
  }),
  async handler(input, ctx) {
    const date = input.date ?? today();
    const summaryMarkdown = md(
      `## Decisión: ${input.title}`,
      `**Estado:** ${input.status} · **Fecha:** ${date}${input.owner ? ` · **Responsable:** ${input.owner}` : ""}${input.reviewDate ? ` · **Revisar:** ${input.reviewDate}` : ""}`,
      `### Contexto\n${input.context}`,
      input.options.length ? `### Opciones consideradas\n${bullets(input.options)}` : null,
      `### Decisión\n${input.decision}`,
      input.rationale ? `### Fundamento\n${input.rationale}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "decision_record", title: input.title, note: "Registro de decisión",
      content: {
        status: input.status, date, context: input.context, decision: input.decision, rationale: input.rationale,
        owner: input.owner, reviewDate: input.reviewDate, options: input.options.map((option) => ({ option, pros: [], cons: [] })),
        consequences: [], summaryMarkdown
      }
    });
    return savedOutput(saved, { markdown: summaryMarkdown }, `Registré la decisión «${input.title}».`);
  }
});

registerTool({
  id: "strategy.record_minutes",
  name: "Acta de reunión",
  description: "Crea el acta de una reunión con asistentes, decisiones y acciones con responsable y fecha.",
  category: "direccion",
  risk: "write",
  input: z.object({
    meeting: z.string().trim().min(1).max(200),
    date: isoDate,
    attendees: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
    agenda: z.array(z.string().trim().min(1).max(300)).max(30).default([]),
    decisions: z.array(z.string().trim().min(1).max(500)).max(30).default([]),
    actions: z.array(z.object({ owner: z.string().trim().min(1).max(120), task: z.string().trim().min(1).max(500), due: isoDate.optional() })).max(50).default([]),
    notes: z.string().max(6000).optional()
  }),
  async handler(input, ctx) {
    const summaryMarkdown = md(
      `## Acta: ${input.meeting} (${input.date})`,
      input.attendees.length ? `**Asistentes:** ${input.attendees.join(", ")}` : null,
      input.decisions.length ? `### Decisiones\n${bullets(input.decisions)}` : null,
      input.actions.length ? `### Acciones\n${table(["Responsable", "Acción", "Fecha"], input.actions.map((action) => [action.owner, action.task, action.due ?? "—"]))}` : null,
      input.notes ? `### Notas\n${input.notes}` : null
    );
    const saved = await saveArtifact(ctx, {
      type: "meeting_minutes", title: `Acta ${input.meeting} ${input.date}`, note: "Acta",
      content: { ...input, actions: input.actions.map((action) => ({ ...action, status: "open" })), summaryMarkdown }
    });
    return savedOutput(saved, { actions: input.actions.length }, `Dejé el acta con ${input.actions.length} acciones.`);
  }
});
