import { z } from "zod";
import { AppError, badRequest } from "../../../lib/errors.ts";
import * as artifacts from "../../../modules/artifacts/service.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { AIFACTORY_ARTIFACT_TYPES, isAiFactoryType, normalizeContent, type AiFactoryArtifactType } from "../artifacts.ts";

const merge = (current: Record<string, unknown>, patch: Record<string, unknown>) => {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const before = current[key];
    next[key] = value && typeof value === "object" && !Array.isArray(value) && before && typeof before === "object" && !Array.isArray(before)
      ? { ...(before as Record<string, unknown>), ...(value as Record<string, unknown>) }
      : value;
  }
  return next;
};

/** Crea o versiona una pieza de la fábrica; reintenta una vez si otra edición ganó la carrera. */
export async function saveFactoryArtifact(
  ctx: Pick<ToolContext, "db" | "actor" | "roomId">,
  input: { type?: AiFactoryArtifactType; artifactId?: string; title?: string; content?: Record<string, unknown>; patch?: Record<string, unknown>; note?: string }
) {
  if (!input.artifactId) {
    if (!input.type) throw badRequest("missing_type", "Para crear la pieza indicá el tipo.");
    if (!input.content) throw badRequest("missing_content", "Para crear la pieza enviá content.");
    const created = await artifacts.createArtifact(ctx.db, ctx.actor, ctx.roomId, {
      type: input.type,
      title: (input.title || String(input.content.title ?? input.content.name ?? "") || input.type).slice(0, 140),
      content: normalizeContent(input.type, input.content),
      note: input.note ?? "Primera versión"
    });
    return { artifact: created, revision: created.currentRevision!, created: true };
  }
  for (let attempt = 0; ; attempt += 1) {
    const artifact = await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, input.artifactId);
    const type = input.type ?? artifact.type;
    if (artifact.type !== type || !isAiFactoryType(type)) throw badRequest("artifact_type_mismatch", `La pieza es de tipo ${artifact.type}, no ${type}.`);
    const current = artifact.currentRevision?.content ?? {};
    const next = input.patch ? merge(current, normalizeContent(type, input.patch)) : normalizeContent(type, input.content ?? {});
    try {
      const result = await artifacts.createRevision(ctx.db, ctx.actor, ctx.roomId, artifact.id, {
        baseRevisionId: artifact.currentRevisionId, content: next, note: input.note ?? "Actualización", title: input.title?.slice(0, 140) || undefined
      });
      return { artifact: result.artifact, revision: result.revision, created: false };
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "revision_conflict" || attempt > 0) throw error;
    }
  }
}

registerTool({
  id: "aifactory.save_artifact",
  name: "Guardar pieza de ingeniería",
  description:
    "Crea o versiona una pieza de la fábrica de software (spec, adr, code_change, test_report, security_report, runbook, " +
    "incident_postmortem, automation_flow). Con artifactId y patch hace un merge sobre la versión vigente; el resumen en Markdown se recalcula solo.",
  category: "ai-factory",
  risk: "write",
  input: z.object({
    type: z.enum(AIFACTORY_ARTIFACT_TYPES).optional(),
    artifactId: z.string().uuid().optional(),
    title: z.string().max(140).optional(),
    content: z.record(z.string(), z.unknown()).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    note: z.string().max(300).optional()
  }).refine((value) => value.content || value.patch, { message: "Enviá content o patch." })
    .refine((value) => value.type || value.artifactId, { message: "Indicá type (para crear) o artifactId (para versionar)." }),
  async handler(input, ctx) {
    const { artifact, revision, created } = await saveFactoryArtifact(ctx, input);
    return {
      data: { artifactId: artifact.id, type: artifact.type, title: artifact.title, revision: { id: revision.id, label: revision.label }, created, summaryMarkdown: revision.content.summaryMarkdown ?? "" },
      artifactId: artifact.id,
      revisionId: revision.id,
      summary: `${created ? "Creé" : "Actualicé"} «${artifact.title}» (${revision.label}).`
    };
  }
});
