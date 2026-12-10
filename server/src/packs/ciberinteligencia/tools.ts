import { z } from "zod";
import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, type Queryable } from "../../lib/db.ts";
import { notFound } from "../../lib/errors.ts";
import type { ToolContext } from "../../modules/packs/index.ts";
import { registerTool } from "../../modules/packs/index.ts";
import * as messages from "../../modules/messages/service.ts";
import { findArtifact, onBehalfOf, saveArtifact, savedOutput } from "../_shared/tools.ts";
import {
  attachCard, correlateCti, createDecision, describeDifference, diffSnapshots, findingKeyOf, findingMarkdown,
  fingerprintOf, getBaseline, maskSnapshot, snapshotRoom, type Correlation, type Difference, type PermissionsSnapshot
} from "./service.ts";

const differenceSchema = z.object({
  assetKind: z.enum(["herramienta", "agente", "miembro"]),
  assetId: z.string().max(160),
  assetName: z.string().max(160),
  field: z.string().max(60),
  before: z.unknown(),
  after: z.unknown(),
  direction: z.enum(["expanded", "reduced", "changed"])
});

const correlationSchema = z.object({
  applicable: z.boolean(),
  reason: z.string().max(1000),
  asset: z.object({ kind: z.string(), id: z.string(), name: z.string() }).optional(),
  affectedAgents: z.array(z.string().max(160)).max(50),
  fact: z.string().max(2000),
  inference: z.string().max(2000),
  assumption: z.string().max(2000),
  control: z.string().max(1000),
  impact: z.string().max(2000),
  confidence: z.number().min(0).max(1),
  confidenceBasis: z.string().max(1000),
  missingCheck: z.string().max(1000),
  observedExecutions: z.number().int().min(0),
  periodDays: z.number().int().min(1).max(365),
  proposedOwner: z.string().max(300),
  recommendation: z.string().max(1000),
  severity: z.enum(["alto", "medio", "bajo"]),
  advisory: z.object({
    provided: z.boolean(), matched: z.boolean(), matchedAssets: z.array(z.string()).max(10), compared: z.array(z.string()).max(30)
  })
});

async function targetRoom(ctx: ToolContext, ref: string) {
  const human = (await onBehalfOf(ctx)) ?? ctx.actor.principal;
  const actor = { orgId: ctx.actor.orgId, principal: human };
  const [row] = isUuid(ref)
    ? await ctx.db.query<{ id: string; name: string; slug: string }>("SELECT id, name, slug FROM room WHERE id = $1 AND org_id = $2", [ref, ctx.actor.orgId])
    : await ctx.db.query<{ id: string; name: string; slug: string }>(
      "SELECT id, name, slug FROM room WHERE org_id = $1 AND (slug = $2 OR lower(name) = lower($2)) ORDER BY created_at LIMIT 1",
      [ctx.actor.orgId, ref]
    );
  if (!row) throw notFound("No encontramos la sala a vigilar.");
  await requireRoomAccess(ctx.db, actor, row.id);
  return row;
}

async function previousFinding(q: Queryable, roomId: string, findingKey: string) {
  const [row] = await q.query<{ artifact_id: string }>(
    `SELECT a.id AS artifact_id
       FROM artifact a JOIN artifact_revision r ON r.id = a.current_revision_id
      WHERE a.room_id = $1 AND a.type = 'cti_finding' AND a.archived_at IS NULL AND r.content->>'findingKey' = $2
      ORDER BY a.updated_at DESC LIMIT 1`,
    [roomId, findingKey]
  );
  return row?.artifact_id ?? null;
}

registerTool({
  id: "cti.snapshot_permissions",
  name: "Comparar permisos con la línea base",
  description:
    "Compara los permisos efectivos de herramientas, agentes y miembros de una sala con la última configuración aprobada. Deja señales con activo, fuente, fecha y referencia a la evidencia.",
  category: "ciberinteligencia",
  risk: "read",
  input: z.object({
    sala: z.string().trim().min(1).max(160).describe("Sala a vigilar (id, slug o nombre)."),
    aviso: z.string().max(4000).optional().describe("Aviso público o fuente externa a contrastar."),
    periodoDias: z.number().int().min(1).max(365).default(30)
  }),
  async handler(input, ctx) {
    const target = await targetRoom(ctx, input.sala);
    const current = await snapshotRoom(ctx.db, target.id, ctx.env.defaultModel);
    const baseline = await getBaseline(ctx.db, target.id);
    const differences = baseline ? diffSnapshots(baseline.snapshot, current) : [];
    const observedAt = new Date().toISOString();
    const signals = differences.map((difference) => ({
      room: target.name,
      roomId: target.id,
      asset: difference.assetName,
      assetId: difference.assetId,
      source: "configuracion_actual",
      observedAt,
      evidenceRef: `sala:${target.id}:${difference.assetId}:${difference.field}`,
      difference: describeDifference(difference)
    }));
    return {
      data: {
        targetRoomId: target.id,
        targetRoomName: target.name,
        targetRoomSlug: target.slug,
        fingerprint: fingerprintOf(current),
        snapshot: current,
        baselineAt: baseline?.approvedAt ?? null,
        baselineMissing: !baseline,
        differences,
        signals,
        aviso: input.aviso ?? null,
        periodoDias: input.periodoDias
      },
      summary: baseline
        ? `${differences.length} diferencia(s) contra la línea base del ${baseline.approvedAt.slice(0, 10)}.`
        : "La sala todavía no tiene una configuración aprobada como línea base."
    };
  }
});

registerTool({
  id: "cti.mask",
  name: "Opacar identificadores",
  description:
    "Reemplaza personas y agentes por alias estables de la sala y guarda la correspondencia sólo en la base local. Si el opacado falla, bloquea la salida externa.",
  category: "ciberinteligencia",
  risk: "write",
  input: z.object({ snapshot: z.record(z.string(), z.unknown()) }),
  async handler(input, ctx) {
    const snapshot = input.snapshot as unknown as PermissionsSnapshot;
    const masked = await maskSnapshot(ctx.db, ctx.roomId, snapshot);
    return {
      data: masked,
      summary: `Opacado listo: ${masked.aliases.length} alias; salida externa ${masked.externalAllowed ? "habilitada" : "bloqueada"}.`
    };
  }
});

registerTool({
  id: "cti.correlate",
  name: "Correlacionar y anticipar",
  description:
    "Contrasta el cambio con el rol previsto, los controles efectivos y el historial de uso. Devuelve impacto posible, confianza, control vigente y la comprobación que falta.",
  category: "ciberinteligencia",
  risk: "read",
  input: z.object({
    targetRoomId: z.string().uuid(),
    differences: z.array(differenceSchema).max(100),
    masked: z.record(z.string(), z.unknown()),
    externalAllowed: z.boolean(),
    aviso: z.string().max(4000).optional(),
    activos: z.array(z.string().max(160)).max(100).default([]),
    periodoDias: z.number().int().min(1).max(365).default(30)
  }),
  async handler(input, ctx) {
    const correlation = await correlateCti(ctx.db, input as never);
    return { data: correlation, summary: correlation.reason };
  }
});

registerTool({
  id: "cti.persist_finding",
  name: "Guardar el hallazgo",
  description:
    "Guarda el informe como pieza Markdown versionada. Una observación repetida actualiza el hallazgo; una contradicción queda enlazada con la conclusión anterior.",
  category: "ciberinteligencia",
  risk: "write",
  input: z.object({
    targetRoomId: z.string().uuid(),
    targetRoomName: z.string().max(160),
    fingerprint: z.string().min(8).max(80),
    correlation: correlationSchema,
    differences: z.array(differenceSchema).max(100)
  }),
  async handler(input, ctx) {
    const correlation = input.correlation as unknown as Correlation;
    const differences = input.differences as Difference[];
    const findingKey = findingKeyOf(input.targetRoomId, correlation, differences);
    const priorId = await previousFinding(ctx.db, ctx.roomId, findingKey);
    const prior = priorId ? await findArtifact(ctx, "cti_finding", priorId) : null;
    const priorContent = (prior?.currentRevision?.content ?? {}) as Record<string, unknown>;
    const contradicted = Boolean(prior) && Boolean(priorContent.applicable) !== correlation.applicable;
    const status = !correlation.applicable ? "sin_aplicabilidad" : !prior ? "nuevo" : contradicted ? "contradiccion" : "actualizado";
    const previousConclusion = contradicted
      ? `Antes: ${String(priorContent.fact ?? priorContent.summaryMarkdown ?? "sin detalle")} (${String(priorContent.status ?? "previo")}).`
      : undefined;
    const focus = correlation.asset?.name ?? (correlation.advisory.matched ? correlation.advisory.matchedAssets.join(", ") : "sin activo");
    const summaryMarkdown = findingMarkdown({
      roomName: input.targetRoomName,
      focus,
      fact: correlation.fact,
      inference: correlation.inference,
      assumption: correlation.assumption,
      control: correlation.control,
      impact: correlation.impact,
      confidence: correlation.confidence,
      missingCheck: correlation.missingCheck,
      observedExecutions: correlation.observedExecutions,
      periodDays: correlation.periodDays,
      recommendation: correlation.recommendation,
      status,
      previousConclusion
    });
    const saved = await saveArtifact(ctx, {
      type: "cti_finding",
      title: `CTI: ${focus}`.slice(0, 140),
      artifactId: prior?.id ?? null,
      note: prior ? `Hallazgo ${status}` : "Hallazgo nuevo",
      content: {
        findingKey,
        targetRoom: { id: input.targetRoomId, name: input.targetRoomName },
        asset: correlation.asset,
        change: differences.map((item) => ({ field: item.field, before: item.before, after: item.after, direction: item.direction })),
        source: "configuracion_actual + linea base aprobada",
        observedAt: new Date().toISOString(),
        evidenceRef: differences[0] ? `sala:${input.targetRoomId}:${differences[0].assetId}:${differences[0].field}` : null,
        fact: correlation.fact,
        inference: correlation.inference,
        assumption: correlation.assumption,
        control: correlation.control,
        impact: correlation.impact,
        confidence: correlation.confidence,
        missingCheck: correlation.missingCheck,
        observedExecutions: correlation.observedExecutions,
        applicable: correlation.applicable,
        status,
        previousConclusion: previousConclusion ?? null,
        proposedOwner: correlation.proposedOwner,
        recommendation: correlation.recommendation,
        nextReview: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        summaryMarkdown
      }
    });
    return savedOutput(saved, { findingKey, status, previousConclusion: previousConclusion ?? null, applicable: correlation.applicable, correlation, fingerprint: input.fingerprint },
      `${prior ? "Actualicé" : "Guardé"} el hallazgo ${status}.`);
  }
});

registerTool({
  id: "cti.propose_decision",
  name: "Proponer una decisión con tarjeta",
  description:
    "Presenta una tarjeta A2UI cuando hay una decisión concreta, con alcance, evidencia, responsable y efecto esperado. No ejecuta la mitigación.",
  category: "ciberinteligencia",
  risk: "write",
  input: z.object({
    targetRoomId: z.string().uuid(),
    targetRoomName: z.string().max(160),
    findingArtifactId: z.string().uuid(),
    findingKey: z.string().min(8).max(200),
    fingerprint: z.string().min(8).max(80),
    correlation: correlationSchema,
    differences: z.array(differenceSchema).max(100)
  }),
  async handler(input, ctx) {
    const correlation = input.correlation as unknown as Correlation;
    const differences = input.differences as Difference[];
    if (!correlation.applicable) {
      return { data: { created: false, reason: correlation.reason }, summary: "Sin decisión concreta: no se publica tarjeta." };
    }
    const focus = correlation.asset?.name ?? "permiso ampliado";
    const detail = differences.map(describeDifference);
    const title = `Revisar permiso ampliado: ${focus}`.slice(0, 140);
    const scope = `Revisar la asignación de «${focus}»${correlation.affectedAgents.length ? ` a ${correlation.affectedAgents.join(", ")}` : ""} en ${input.targetRoomName}. Aprobar autoriza sólo esta revisión; retirar el permiso o reiniciar un servicio es otra decisión.`;
    const expectedEffect = "Confirmar o revertir la asignación con el cambio exacto, sin ejecutar la mitigación desde esta tarjeta.";
    const evidence = [
      { label: `Diferencia: ${detail[0] ?? correlation.reason}`, ref: `sala:${input.targetRoomId}:${differences[0]?.assetId ?? "config"}` },
      { label: `Historial: ${correlation.observedExecutions} ejecución(es) en ${correlation.periodDays} días`, ref: `tool_audit:${input.targetRoomId}` }
    ];
    const { decision, created } = await createDecision(ctx.db, {
      orgId: ctx.actor.orgId,
      roomId: ctx.roomId,
      targetRoomId: input.targetRoomId,
      findingArtifactId: input.findingArtifactId,
      findingKey: input.findingKey,
      title,
      scope,
      evidence,
      evidenceRef: evidence[0]!.ref,
      owner: correlation.proposedOwner || "Sofía revisa la asignación; Dani valida el entorno.",
      expectedEffect,
      actions: [
        { id: "approve", label: "Aprobar revisión" },
        { id: "evidence", label: "Ver evidencia" },
        { id: "dismiss", label: "Descartar con motivo" }
      ],
      fingerprint: input.fingerprint
    });
    if (!created) {
      return { data: { created: false, decisionId: decision.id, cardMessageId: decision.card_message_id }, summary: "La decisión ya estaba registrada: no se publicó otra tarjeta." };
    }
    const card = {
      type: "a2ui.card",
      surface: "room",
      kind: "decision",
      title,
      body: [
        `Hecho verificado: ${correlation.fact}`,
        correlation.affectedAgents.length ? `Agente afectado: ${correlation.affectedAgents.join(", ")}.` : "",
        `Inferencia: ${correlation.inference}`,
        correlation.assumption,
        `Impacto potencial: ${correlation.impact}`,
        `Control vigente: ${correlation.control}`,
        `Decisión propuesta: ${correlation.recommendation}`
      ].filter(Boolean).join("\n\n"),
      scope,
      difference: detail,
      evidence,
      owner: correlation.proposedOwner,
      expectedEffect,
      severity: correlation.severity,
      confidence: correlation.confidence,
      actions: [
        { id: "approve", label: "Aprobar revisión", style: "primary" },
        { id: "evidence", label: "Ver evidencia", style: "secondary" },
        { id: "dismiss", label: "Descartar con motivo", style: "secondary" }
      ],
      decisionId: decision.id
    };
    const posted = await messages.postMessage(ctx.db, ctx.actor, ctx.roomId, {
      idempotencyKey: `cti:card:${decision.id}`,
      text: `${title}\n\nDiferencia exacta: ${detail.join("; ")}`,
      attachments: [card]
    });
    await attachCard(ctx.db, decision.id, posted.message.id);
    return {
      data: { created: true, decisionId: decision.id, cardMessageId: posted.message.id, card },
      summary: `Publiqué una tarjeta con la diferencia exacta: ${detail[0] ?? focus}.`
    };
  }
});
