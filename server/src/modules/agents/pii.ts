/**
 * Seudonimización reversible antes de llamar a un proveedor externo. Cada valor
 * sensible se reemplaza por un token estable dentro del trabajo (⟦EMAIL_1⟧, ⟦TELEFONO_2⟧...)
 * y la respuesta del modelo (texto y argumentos de tools) se restaura con el mismo mapa.
 */

export type PiiKind = "EMAIL" | "IBAN" | "DNI" | "NIE" | "CIF" | "TELEFONO" | "NOMBRE";

interface Detector {
  kind: PiiKind;
  pattern: RegExp;
}

// El orden importa: lo más específico primero para que un IBAN no termine como teléfono.
const detectors: Detector[] = [
  { kind: "EMAIL", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { kind: "IBAN", pattern: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g },
  { kind: "NIE", pattern: /\b[XYZ]-?\d{7}-?[A-Z]\b/g },
  { kind: "DNI", pattern: /\b\d{8}-?[A-HJ-NP-TV-Z]\b/g },
  { kind: "CIF", pattern: /\b[ABCDEFGHJNPQRSUVW]-?\d{7}-?[0-9A-J]\b/g },
  {
    kind: "TELEFONO",
    pattern: /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3}[\s.-]?\d{2,3}[\s.-]?\d{2,4}\b/g
  }
];

const TOKEN = /⟦([A-Z]+_\d+)⟧/g;
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class Pseudonymizer {
  private readonly forward = new Map<string, string>();
  private readonly reverse = new Map<string, string>();
  private readonly counters = new Map<PiiKind, number>();
  private readonly namePattern: RegExp | null;

  /** names: nombres sensibles aportados por el contexto (p. ej. contactos de un CRM). */
  constructor(options: { names?: readonly string[] } = {}) {
    const names = [...new Set((options.names ?? []).map((name) => name.trim()).filter((name) => name.length >= 3))]
      .sort((a, b) => b.length - a.length);
    this.namePattern = names.length
      ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`, "giu")
      : null;
  }

  private tokenFor(kind: PiiKind, value: string): string {
    const key = `${kind}:${kind === "NOMBRE" || kind === "EMAIL" ? value.toLowerCase() : value.replace(/[\s.-]/g, "")}`;
    const existing = this.forward.get(key);
    if (existing) return existing;
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    const token = `⟦${kind}_${n}⟧`;
    this.forward.set(key, token);
    this.reverse.set(token, value);
    return token;
  }

  /** Los UUID (ids de piezas, versiones, mensajes) se dejan intactos: no son PII y las tools los necesitan. */
  pseudonymize(text: string): string {
    return text.split(UUID).map((part, index) => (index % 2 ? part : this.mask(part))).join("");
  }

  private mask(text: string): string {
    let out = text;
    for (const { kind, pattern } of detectors) {
      out = out.replace(pattern, (match) => {
        if (kind === "TELEFONO" && match.replace(/\D/g, "").length < 9) return match;
        return this.tokenFor(kind, match);
      });
    }
    if (this.namePattern) out = out.replace(this.namePattern, (match) => this.tokenFor("NOMBRE", match));
    return out;
  }

  restore(text: string): string {
    return text.replace(TOKEN, (token) => this.reverse.get(token) ?? token);
  }

  /** Recorre objetos y arrays; sólo transforma strings (las claves quedan igual). */
  pseudonymizeDeep<T>(value: T): T {
    return mapStrings(value, (text) => this.pseudonymize(text));
  }

  restoreDeep<T>(value: T): T {
    return mapStrings(value, (text) => this.restore(text));
  }

  /** Cantidad de valores reemplazados (útil para progreso y auditoría; nunca los valores). */
  get size(): number {
    return this.reverse.size;
  }

  kinds(): Record<string, number> {
    return Object.fromEntries(this.counters);
  }
}

function mapStrings<T>(value: T, fn: (text: string) => string): T {
  if (typeof value === "string") return fn(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, mapStrings(item, fn)])) as T;
  }
  return value;
}
