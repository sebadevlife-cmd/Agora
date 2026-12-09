const LIMITS: Record<string, number> = { name: 140, headline: 240, subtitle: 1000 };
const COLOR = /^#[\da-f]{6}$/i;

/**
 * Aplica un parche sobre el contenido de una pieza con las reglas del prototipo
 * (dist/model.js applyEdit) para carteles y documentos; el resto de tipos hace un
 * merge superficial. Aplicar el parche sobre la última versión es lo que permite
 * reintentar tras un 409 sin pisar cambios ajenos.
 */
export function applyArtifactPatch(type: string, content: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  if (type !== "poster" && type !== "document") return { ...content, ...patch };
  const next: Record<string, unknown> = { ...content };
  for (const field of ["name", "headline", "subtitle"] as const) {
    const value = patch[field];
    if (typeof value === "string") {
      const trimmed = value.trim().slice(0, LIMITS[field]);
      if (trimmed || field === "subtitle") next[field] = trimmed;
    }
  }
  if (typeof patch.color === "string" && COLOR.test(patch.color)) next.color = patch.color;
  if (Array.isArray(patch.points)) {
    next.points = patch.points
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().slice(0, 1000))
      .filter(Boolean);
  }
  if (Array.isArray(patch.addPoints)) {
    const current = Array.isArray(next.points) ? (next.points as string[]) : [];
    const added = patch.addPoints
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().slice(0, 1000))
      .filter((value) => value && !current.includes(value));
    next.points = [...current, ...added];
  }
  return next;
}

export const sameContent = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
