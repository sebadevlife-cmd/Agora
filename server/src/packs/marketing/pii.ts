import type { Queryable } from "../../lib/db.ts";
import { registerContextProvider } from "../../modules/packs/index.ts";

/**
 * Los contactos que entran a la sala (CRM, formularios, WhatsApp, llamadas) quedan
 * registrados como valores sensibles (nombres y teléfonos). El proveedor de contexto los
 * entrega como sensitiveNames y fuerza la seudonimización: con un modelo externo el
 * runtime los cambia por ⟦NOMBRE_n⟧ (los correos los detecta por patrón) y restaura la respuesta.
 */

const clean = (name: unknown): string | null => {
  if (typeof name !== "string") return null;
  const value = name.replace(/\s+/g, " ").trim();
  return value.length >= 3 && value.length <= 120 ? value : null;
};

/** Nombre completo y cada parte de 3+ letras (para que «Juan» solo también se proteja). */
export function nameVariants(names: Iterable<unknown>): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    const full = clean(raw);
    if (!full) continue;
    out.add(full);
    for (const part of full.split(" ")) if (part.length >= 3 && /^\p{L}/u.test(part)) out.add(part);
  }
  return [...out];
}

/**
 * Formatos con que un teléfono puede aparecer en el texto (tal cual, sólo dígitos, E.164 y
 * los 8 dígitos locales «XXXX-XXXX»): el detector genérico no reconoce todos los formatos
 * argentinos, así que se protegen también como valores literales.
 */
export function phoneVariants(phones: Iterable<unknown>): string[] {
  const out = new Set<string>();
  for (const raw of phones) {
    if (typeof raw !== "string") continue;
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    const value = raw.replace(/\s+/g, " ").trim();
    if (value.length <= 40) out.add(value);
    out.add(digits);
    out.add(`+${digits}`);
    const local = digits.slice(-8);
    out.add(`${local.slice(0, 4)}-${local.slice(4)}`);
    out.add(`${local.slice(0, 4)} ${local.slice(4)}`);
  }
  return [...out];
}

export async function rememberSensitiveNames(q: Queryable, roomId: string, names: Iterable<unknown>, source: string, phones: Iterable<unknown> = []): Promise<number> {
  const values = [...nameVariants(names), ...phoneVariants(phones)];
  if (!values.length) return 0;
  await q.query(
    `INSERT INTO marketing_sensitive_name (room_id, name, source)
     SELECT $1, name, $3 FROM unnest($2::text[]) AS name
     ON CONFLICT (room_id, name) DO NOTHING`,
    [roomId, values, source]
  );
  return values.length;
}

export async function sensitiveNamesFor(q: Queryable, roomId: string, limit = 5000): Promise<string[]> {
  const rows = await q.query<{ name: string }>(
    "SELECT name FROM marketing_sensitive_name WHERE room_id = $1 ORDER BY created_at DESC LIMIT $2",
    [roomId, limit]
  );
  return rows.map((row) => row.name);
}

registerContextProvider({
  name: "marketing-contacts",
  order: 150,
  async provide({ db, room }) {
    const names = await sensitiveNamesFor(db, room.id);
    if (!names.length) return null;
    return {
      key: "marketing-contacts",
      title: "Datos de contactos",
      content: "La sala tiene datos de contactos de CRM, formularios o llamadas. Referite a cada contacto por su referencia (lead_ref) y nunca copies sus datos personales en piezas públicas.",
      sensitiveNames: names,
      requirePseudonymization: true
    };
  }
});
