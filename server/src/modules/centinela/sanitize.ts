/**
 * Redacción de secretos en texto libre. El centinela nunca lee valores de la
 * bóveda; aun así, un aviso o un detalle de tarea puede traer una clave pegada
 * por error. Todo lo que sale hacia el inventario, la auditoría o un aviso pasa
 * por acá.
 */

const REDACTED = "⟦SECRETO⟧";

const PATTERNS: Array<{ pattern: RegExp; replace: (match: string, ...groups: string[]) => string }> = [
  // Bloques de clave privada (PEM / OpenSSH / PuTTY).
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => REDACTED
  },
  // Tokens conocidos por su prefijo.
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replace: () => REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: () => REDACTED },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replace: () => REDACTED },
  { pattern: /\bsk-proj-[A-Za-z0-9_-]{16,}\b/g, replace: () => REDACTED },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, replace: () => REDACTED },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: () => REDACTED },
  // Cabecera Bearer / Basic.
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, replace: (_m, scheme) => `${scheme} ${REDACTED}` },
  // Asignaciones del estilo password=..., api_key: ..., "token": "...".
  {
    pattern: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|private[_-]?key)\b(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\2/gi,
    replace: (_m, sep, quote) => `credencial${sep}${quote}${REDACTED}${quote}`
  }
];

export function sanitizar<T>(value: T): T {
  return sanitizarUnknown(value) as T;
}

function sanitizarUnknown(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let text = value;
    for (const { pattern, replace } of PATTERNS) {
      text = text.replace(pattern, replace as (substring: string, ...args: any[]) => string);
    }
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizarUnknown(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (/secret|ciphertext|password|token_value/i.test(key) && typeof inner === "string" && inner.length > 0) {
        out[key] = REDACTED;
      } else {
        out[key] = sanitizarUnknown(inner);
      }
    }
    return out;
  }
  return value;
}

/** `true` si el texto (o un objeto serializado) contiene algo con forma de secreto. */
export function pareceSecreto(value: unknown): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (!text) return false;
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return true;
  if (/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/.test(text)) return true;
  if (/\bgithub_pat_[A-Za-z0-9_]{20,}\b/.test(text)) return true;
  if (/\bsk-[A-Za-z0-9_-]{16,}\b/.test(text)) return true;
  if (/\b(?:password|secret|token|api[_-]?key)\b\s*[:=]\s*["']?[^\s"',;]{6,}/i.test(text)) return true;
  return false;
}
