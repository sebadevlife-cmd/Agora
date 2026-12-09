import { badRequest } from "../../lib/errors.ts";
import type { Principal } from "../../lib/principal.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import { registerTool, type ToolContext, type ToolDefinition, type ToolOutput } from "../../modules/packs/index.ts";

/** Persona en cuyo nombre corre la tool: la que llama, o la que encoló el trabajo del agente. */
export async function onBehalfOf(ctx: ToolContext): Promise<Principal | null> {
  if (ctx.actor.principal.type === "human") return ctx.actor.principal;
  if (!ctx.job) return null;
  const [row] = await ctx.db.query<{ created_by_type: string | null; created_by_id: string | null }>(
    "SELECT created_by_type, created_by_id FROM job WHERE id = $1 AND org_id = $2",
    [ctx.job.id, ctx.actor.orgId]
  );
  return row?.created_by_type === "human" && row.created_by_id ? { type: "human", id: row.created_by_id } : null;
}

export interface SaveArtifactInput {
  type: string;
  title: string;
  content: Record<string, unknown>;
  /** Si viene, se agrega una versión a esa pieza; si no, se crea una nueva. */
  artifactId?: string | null;
  note?: string;
}

export interface SavedArtifact {
  artifactId: string;
  revisionId: string | null;
  label: string | null;
  created: boolean;
}

/** Crea la pieza o le suma una versión, con la validación de contenido del tipo y el ACL de la sala. */
export async function saveArtifact(ctx: ToolContext, input: SaveArtifactInput): Promise<SavedArtifact> {
  const title = input.title.trim().slice(0, 140) || "Sin título";
  if (input.artifactId) {
    const current = await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, input.artifactId);
    if (current.type !== input.type) {
      throw badRequest("artifact_type_mismatch", `La pieza «${current.title}» no es del tipo ${input.type}.`);
    }
    const { revision } = await artifacts.createRevision(ctx.db, ctx.actor, ctx.roomId, current.id, {
      baseRevisionId: current.currentRevisionId, content: input.content, note: input.note ?? "Actualización", title
    });
    return { artifactId: current.id, revisionId: revision.id, label: revision.label, created: false };
  }
  const created = await artifacts.createArtifact(ctx.db, ctx.actor, ctx.roomId, {
    type: input.type, title, content: input.content, note: input.note ?? "Primera versión"
  });
  return { artifactId: created.id, revisionId: created.currentRevisionId, label: created.currentRevision?.label ?? null, created: true };
}

/** Última pieza de un tipo en la sala (o la indicada), con su contenido vigente. */
export async function findArtifact(ctx: Pick<ToolContext, "db" | "actor" | "roomId">, type: string, artifactId?: string | null) {
  if (artifactId) {
    const artifact = await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, artifactId);
    return artifact.type === type ? artifact : null;
  }
  const list = await artifacts.listArtifacts(ctx.db, ctx.actor, ctx.roomId);
  return list.filter((artifact) => artifact.type === type).at(-1) ?? null;
}

export const savedOutput = (saved: SavedArtifact, data: Record<string, unknown>, summary: string): ToolOutput => ({
  data: { ...data, artifactId: saved.artifactId, revisionLabel: saved.label },
  artifactId: saved.artifactId,
  revisionId: saved.revisionId,
  summary
});

// --- Conectores externos (interfaz + modo simulado) ---------------------------

export type ConnectorMode = "mock" | string;

export function connectorMode(ctx: Pick<ToolContext, "config">): ConnectorMode {
  const mode = ctx.config.mode;
  return typeof mode === "string" && mode.trim() ? mode.trim() : "mock";
}

export interface ConnectorToolOptions<I> extends Omit<ToolDefinition<I>, "handler" | "secrets"> {
  /** Sistema externo (crm, helpdesk, facturación...). */
  connector: string;
  /** Implementación simulada y determinista. Los conectores reales llegan después. */
  mock(input: I, ctx: ToolContext): Promise<ToolOutput>;
}

/**
 * Tool con interfaz estable hacia un sistema externo. Por defecto corre en modo simulado
 * (config.mode = "mock"); un conector real leerá sus credenciales por nombre de secreto
 * (config.secretName, que también tiene que figurar en config.allowedSecrets).
 */
export function registerConnectorTool<I>(options: ConnectorToolOptions<I>) {
  const { connector, mock, ...definition } = options;
  return registerTool<I>({
    ...definition,
    description: `${definition.description} Modo simulado por defecto; credenciales por nombre de secreto de la bóveda (config.secretName).`,
    secrets: "room-config",
    async handler(input, ctx) {
      const mode = connectorMode(ctx);
      if (mode !== "mock") {
        throw badRequest("connector_not_available", `El conector «${mode}» de ${connector} todavía no está disponible en Ágora. Usá el modo simulado.`);
      }
      const output = await mock(input, ctx);
      const data = output.data && typeof output.data === "object" && !Array.isArray(output.data)
        ? { ...(output.data as Record<string, unknown>), mock: true }
        : { value: output.data, mock: true };
      return { ...output, data, summary: `${output.summary ?? "Listo."} (simulado)` };
    }
  });
}
