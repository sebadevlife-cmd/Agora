import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";

const MAX_CONTENT_BYTES = 512 * 1024;

const anyContent = z.record(z.string(), z.unknown());
const schemas = new Map<string, z.ZodType<Record<string, unknown>>>();

/**
 * Cada tipo de pieza puede registrar su esquema de contenido (p. ej. el editor de
 * presentaciones registra "deck"). Sin esquema, se acepta cualquier objeto JSON.
 */
export function registerArtifactContent(type: string, schema: z.ZodType<Record<string, unknown>>): void {
  schemas.set(type, schema);
}

export function validateContent(type: string, content: unknown): Record<string, unknown> {
  const parsed = (schemas.get(type) ?? anyContent).parse(content);
  if (Buffer.byteLength(JSON.stringify(parsed)) > MAX_CONTENT_BYTES) {
    throw badRequest("content_too_large", "El contenido de la pieza supera los 512 KB. Guardá los archivos pesados en Drive.");
  }
  return parsed;
}

const color = z.string().regex(/^#[\da-f]{6}$/i);

// Formato del prototipo (dist/model.js): cartel y documento con puntos.
const pieceContent = z.looseObject({
  name: z.string().max(140).optional(),
  headline: z.string().max(240).optional(),
  subtitle: z.string().max(1000).optional(),
  points: z.array(z.string().max(1000)).max(200).optional(),
  color: color.optional()
});

registerArtifactContent("poster", pieceContent);
registerArtifactContent("document", pieceContent);
