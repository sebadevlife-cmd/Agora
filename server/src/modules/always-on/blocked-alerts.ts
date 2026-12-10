/**
 * Lectura del detalle de una tarea bloqueada y armado de un aviso por proyecto.
 * El detalle guarda una nota por línea («Nota: …», «Evidencia: …») o párrafos separados
 * por una línea en blanco. Del último bloque se saca el bloqueo concreto y el próximo paso.
 */

export interface BlockNote {
  block: string;
  next: string | null;
}

const SIGNAL = /\b(bloque|bloquead|falta|falt[oó]|no pude|no puedo|no se pudo|necesit|permiso|credencial|herramienta|acceso|token|clave|repositorio|rama|servidor|ssh|docker|error|falla|espera|aprobaci[oó]n|decisi[oó]n|conexi[oó]n|proveedor|depend)\w*/i;
const NEXT_LINE = /^(?:pr[oó]ximo paso|siguiente paso|para seguir|acci[oó]n(?: siguiente)?|hay que|tenemos que|despu[eé]s|pendiente)\b\s*:?\s*(.+)$/i;
const LABEL = /^(?:evidencia|nota|avance|bloqueo|motivo)\s*:\s*/i;

const clip = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** Último bloque con contenido del detalle. Si no hay líneas en blanco, la última línea larga. */
export function lastDetailBlock(details: string | null | undefined): string | null {
  const clean = String(details ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return null;
  const blocks = clean.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  let block = blocks[blocks.length - 1] ?? "";
  if (blocks.length === 1) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length > 1) {
      block = lines[lines.length - 1]!;
      if (block.length < 40) block = lines.slice(-3).join(" ");
    }
  }
  const tail = block.slice(-600).trim();
  return tail || null;
}

/**
 * Bloqueo y próximo paso del último bloque. Devuelve null cuando el detalle no dice nada:
 * en ese caso no se avisa a la persona, se despierta al responsable para que lo escriba.
 */
export function blockNote(details: string | null | undefined): BlockNote | null {
  const raw = lastDetailBlock(details);
  if (!raw) return null;
  const lines = raw.split("\n").map((line) => line.replace(LABEL, "").trim()).filter(Boolean);
  const body = clip(lines.join(" "), 400);
  const next = lines.map((line) => line.match(NEXT_LINE)?.[1]).find(Boolean) ?? null;
  if (!body && !next) return null;
  if (!next && !SIGNAL.test(body)) return null;
  return { block: body || clip(next!, 400), next: next ? clip(next, 200) : null };
}

export interface BlockedItem {
  title: string;
  block: string;
  next: string | null;
}

/** Un aviso por proyecto: el título cuenta las tareas y el motivo lista cada bloqueo. */
export function blockedAlertText(projectTitle: string, items: BlockedItem[]): { title: string; reason: string; needed: string } {
  const count = items.length;
  const title = `Proyecto «${projectTitle}»: ${count} ${count === 1 ? "tarea bloqueada" : "tareas bloqueadas"}`.slice(0, 220);
  const reason = items
    .map((item) => `· «${item.title}»: ${clip(item.block, 240)}`)
    .join("\n")
    .slice(0, 1200);
  const needed = items
    .map((item) => `· «${item.title}»: ${item.next ? clip(item.next, 220) : "escribí el próximo paso y reintentá"}`)
    .join("\n")
    .slice(0, 800);
  return { title, reason, needed };
}
