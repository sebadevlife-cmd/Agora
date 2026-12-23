/**
 * Huella de un aviso: dos avisos con la misma huella son el mismo problema.
 * Compartida por el sistema de avisos y el centinela (sin dependencias para
 * evitar ciclos de importación).
 */

/** Proyecto de ejemplo, prueba o demo (por ejemplo T-202). */
export const EXAMPLE_PROJECT = /\bT-\d+\b|\b(?:ejemplo|prueba|demo|sandbox)\b/i;

export function esProyectoEjemplo(title: string | null | undefined): boolean {
  return EXAMPLE_PROJECT.test(String(title ?? "").trim());
}

export const FINGERPRINT_PROYECTO_EJEMPLO = "proyecto_ejemplo";

/**
 * Huella por defecto: la clave de deduplicación, salvo que el aviso sea el cierre
 * de un proyecto de ejemplo o prueba. Esos comparten una sola huella por organización.
 */
export function alertFingerprint(kind: string, dedupeKey: string, title: string): string {
  if (kind === "project_done" && esProyectoEjemplo(title)) return FINGERPRINT_PROYECTO_EJEMPLO;
  return dedupeKey;
}
