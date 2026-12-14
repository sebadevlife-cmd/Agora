/**
 * Lectura del detalle de una tarea bloqueada y armado de un aviso por proyecto.
 * El detalle guarda entradas con marca («Evidencia: …», «Nota: …», «Bloqueo: …», «Motivo: …»)
 * o párrafos separados por una línea en blanco. Del último «Nota:» sale el bloqueo; si no hay,
 * del último «Bloqueo:»; si no, del último párrafo. La «Evidencia:» se cita aparte.
 */

export interface BlockNote {
  block: string;
  next: string | null;
  evidence: string | null;
  detail: string;
}

const LABEL_SPLIT = /\s+(?=(?:Evidencia|Nota|Bloqueo|Motivo)\s*:)/i;
const ENTRY = /^(Evidencia|Nota|Bloqueo|Motivo)\s*:\s*([\s\S]*)$/i;
const NEXT_LINE = /^(?:pr[oó]ximo paso|siguiente paso|para seguir|acci[oó]n(?: siguiente)?|hay que|tenemos que|despu[eé]s)\b\s*:?\s*(.+)$/i;
const SIGNAL = /\b(bloque|bloquead|falta|falt[oó]|no pude|no puedo|no se pudo|necesit|requiere|requier|permiso|credencial|herramienta|acceso|token|clave|repositorio|rama|servidor|ssh|docker|error|falla|espera|aprobaci[oó]n|decisi[oó]n|conexi[oó]n|proveedor|depend)\w*/i;

/** Largo con el que el aviso cuenta lo esencial; el resto va como dato. */
const BLOCK_MAX = 280;
const EVIDENCE_MAX = 320;
const DETAIL_MAX = 500;

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Recorta en un límite de palabra y marca el corte. */
export function clipWords(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(" ");
  const end = space > max * 0.6 ? space : cut.length;
  return `${cut.slice(0, end).replace(/[\s,;:.…-]+$/g, "")}…`;
}

function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?…])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
}

function entriesOf(details: string): Array<{ label: string; text: string }> {
  const clean = String(details ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const list: Array<{ label: string; text: string }> = [];
  for (const chunk of clean.split(LABEL_SPLIT)) {
    const part = chunk.trim();
    if (!part) continue;
    const hit = part.match(ENTRY);
    if (hit) {
      list.push({ label: fold(hit[1]!), text: hit[2]!.trim() });
      continue;
    }
    const last = list[list.length - 1];
    if (last) last.text = `${last.text} ${part}`.trim();
  }
  return list;
}

/** Último bloque con contenido del detalle. */
export function lastDetailBlock(details: string | null | undefined): string | null {
  const raw = String(details ?? "").replace(/\r\n/g, "\n").trim();
  if (!raw) return null;
  const blocks = raw.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  let block = blocks[blocks.length - 1] ?? "";
  const tail = block.slice(-600).trim();
  return tail || null;
}

/**
 * Bloqueo, próximo paso y evidencia del detalle. El bloqueo sale del último «Nota:», del
 * último «Bloqueo:» o del último párrafo. Devuelve null si no hay nada escrito: en ese caso
 * no se avisa a la persona, se despierta al responsable.
 */
export function blockNote(details: string | null | undefined, title?: string): BlockNote | null {
  const entries = entriesOf(String(details ?? ""));
  const pick = (label: string) => [...entries].reverse().find((entry) => entry.label === label)?.text ?? null;
  const note = pick("nota");
  const blocked = pick("bloqueo") ?? pick("motivo");
  const paragraph = note || blocked ? null : lastDetailBlock(details);
  const source = note || blocked || paragraph;
  if (!source) return null;
  if (!note && !blocked && !SIGNAL.test(source)) return null;

  let next: string | null = null;
  const kept: string[] = [];
  for (const sentence of sentencesOf(source)) {
    const step = sentence.match(NEXT_LINE);
    if (step && !next) {
      next = clipWords(step[1]!, 200);
      continue;
    }
    kept.push(sentence);
  }
  const titleKey = title ? fold(title).replace(/[^a-z0-9]+/g, " ").trim() : "";
  const useful = kept.filter((sentence) => {
    const key = fold(sentence).replace(/[^a-z0-9]+/g, " ").trim();
    if (!key) return false;
    return !(titleKey && (key === titleKey || key.startsWith(titleKey)));
  });
  const candidate = useful.length ? useful : kept;
  const detail = clipWords(candidate.join(" ") || source, DETAIL_MAX);
  let block = candidate.slice(0, 2).join(" ");
  if (block.length > BLOCK_MAX) block = candidate[0] ?? block;
  block = clipWords(block, BLOCK_MAX);
  const evidence = pick("evidencia");
  if (!block) return null;
  return { block, next, evidence: evidence ? clipWords(evidence, EVIDENCE_MAX) : null, detail };
}

export interface BlockedItem {
  title: string;
  block: string;
  next: string | null;
  evidence: string | null;
  detail: string;
}

/** Un aviso por proyecto: el título cuenta las tareas y el motivo lista bloqueo y evidencia. */
export function blockedAlertText(projectTitle: string, items: BlockedItem[]): { title: string; reason: string; needed: string } {
  const count = items.length;
  const title = `Proyecto «${projectTitle}»: ${count} ${count === 1 ? "tarea bloqueada" : "tareas bloqueadas"}`.slice(0, 220);
  const reason = items
    .map((item) => {
      const head = `· «${item.title}»: ${clipWords(item.block, 240)}`;
      const evidence = item.evidence ? `\n  Evidencia: ${item.evidence}` : "";
      const detail = item.detail.length > item.block.length + 20 ? `\n  Detalle: ${item.detail}` : "";
      return `${head}${evidence}${detail}`;
    })
    .join("\n")
    .slice(0, 1200);
  const needed = items
    .map((item) => `· «${item.title}»: ${item.next ?? "escribí el próximo paso y reintentá"}`)
    .join("\n")
    .slice(0, 800);
  return { title, reason, needed };
}
