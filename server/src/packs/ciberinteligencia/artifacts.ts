import { z } from "zod";
import { registerArtifactContent } from "../../modules/packs/index.ts";

export const ctiFindingSchema = z.looseObject({
  findingKey: z.string().min(1).max(200),
  targetRoom: z.object({ id: z.string(), name: z.string(), slug: z.string().optional() }).optional(),
  asset: z.object({
    kind: z.string().max(40),
    id: z.string().max(160),
    name: z.string().max(160)
  }).optional(),
  change: z.array(z.object({
    field: z.string().max(60),
    before: z.unknown(),
    after: z.unknown(),
    direction: z.enum(["expanded", "reduced", "changed"])
  })).max(100).optional(),
  source: z.string().max(200).optional(),
  observedAt: z.string().optional(),
  evidenceRef: z.string().max(300).nullable().optional(),
  fact: z.string().max(2000).optional(),
  inference: z.string().max(2000).optional(),
  assumption: z.string().max(2000).optional(),
  control: z.string().max(1000).optional(),
  impact: z.string().max(2000).optional(),
  confidence: z.number().min(0).max(1).optional(),
  missingCheck: z.string().max(1000).optional(),
  observedExecutions: z.number().int().min(0).optional(),
  applicable: z.boolean().optional(),
  status: z.enum(["nuevo", "actualizado", "contradiccion", "sin_aplicabilidad"]).optional(),
  previousConclusion: z.string().max(2000).nullable().optional(),
  proposedOwner: z.string().max(200).optional(),
  recommendation: z.string().max(1000).optional(),
  nextReview: z.string().optional(),
  summaryMarkdown: z.string().optional()
});

registerArtifactContent("cti_finding", ctiFindingSchema);
