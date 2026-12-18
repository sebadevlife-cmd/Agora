import { Readable } from "node:stream";
import type { Queryable } from "../../lib/db.ts";
import { isUuid } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { BUILTIN_MODELS, guessModel } from "../llm/catalog.ts";
import type { ChatMessage, ContentPart, MessageContent } from "../llm/types.ts";
import { findFilesByIds } from "../drive/repo.ts";
import { createStorage } from "../drive/storage.ts";
import { loadDriveSettings } from "../drive/settings.ts";
import { isSpreadsheet, parseSpreadsheet, previewText } from "../drive/spreadsheet.ts";

const SPANISH = /\b(el|la|los|las|un|una|que|como|cómo|se|esto|esta|por|para|con|del|al|revisa|soluciona|hola|gracias|decime|podes|podés|necesito|mira|fijate|che|dale|bueno|mensaje|archivo)\b/gi;
const ENGLISH = /\b(the|what|how|this|please|need|going|you|is|are|i'd|don't|what's|from|there)\b/gi;

/** El castellano gana si hay marcas o más palabras en castellano. Si no se puede saber, sigue el idioma del producto. */
export function wroteSpanish(text: string): boolean {
  if (/[áéíóúñ¿¡]/i.test(text)) return true;
  const es = text.match(SPANISH)?.length ?? 0;
  const en = text.match(ENGLISH)?.length ?? 0;
  if (en > es) return false;
  return true;
}

/** Una línea para todos los agentes: el idioma lo fija el último mensaje, no un prompt por defecto. */
export const LANGUAGE_RULE =
  "- Respondé en el idioma del último mensaje de la persona: rioplatense (voseo) si escribió en castellano, inglés si escribió en inglés.";

const CANNED_ENGLISH = /rather not guess|what'?s happening|what do you need\? i'll take it from there|solid answer/i;
const foldTurn = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Último recurso, después de dos intentos de inferir y de Pybot. */
export const EVIDENCE_FALLBACK =
  "Todavía no tengo la evidencia para confirmar que quedó listo. Pasame el dato o el archivo y lo cierro.";

/**
 * Pybot en inglés no se muestra mientras un modelo todavía puede contestar.
 * Un archivo no lo ve, así que tampoco se adelanta.
 */
export function offlineReplyAllowed(userText: string, hasAttachment: boolean): boolean {
  return !hasAttachment && !wroteSpanish(userText);
}

/** Acepta a Pybot si sigue el idioma de la persona y no es una plantilla vacía. */
export function acceptOfflineReply(userText: string, reply: string, hasAttachment: boolean): boolean {
  const text = reply.trim();
  if (hasAttachment || !text) return false;
  if (CANNED_ENGLISH.test(text) || /no pude armar una respuesta/i.test(text)) return false;
  if (wroteSpanish(userText) && !wroteSpanish(text)) return false;
  return true;
}

const CONTINUATION = /^(?:[.?!¿¡…,;:]+|si|ok|okay|dale|eso|esto|bueno|gracias|guiame|segui|seguimos|y|ahora)$/;

/** Un punto, un «?», un «sí» o un «guiame»: sigue el tema, no abre otro. */
export function isContinuation(text: string): boolean {
  const folded = foldTurn(text).trim();
  if (!folded) return false;
  if (CONTINUATION.test(folded)) return true;
  return folded.split(/[^a-z0-9]+/).filter((word) => word.length > 2).length === 0;
}

/** El turno de usuario lleva el intercambio anterior cuando el mensaje no nombra un tema. */
export function userTurnText(instruction: string, prior: readonly string[]): string {
  if (!isContinuation(instruction) || !prior.length) return instruction;
  const tail = prior.slice(-6).join("\n");
  return `El mensaje de la persona es una continuación del tema vigente, no un pedido nuevo.\n\n${tail}\n\nMensaje: ${instruction}`;
}

const CLOSE_STATE = /(?<!\bno\s)(?<!\bsin\s)(?<!\btodavia\s)(?<!\baun\s)\b(?:quedo|esta)\s+(?:listo|lista|publicado|publicada|lanzado|lanzada|enviado|enviada|procesado|procesada|completo|completa)\b/;
const CLOSE_ACT = /\b(?:ya\s+)?(?:lo|la|los|las)\s+(?:envie|publique|lance|procese|complete)\b/;

/** Afirma un cierre. «lista» suelta, como en «la lista de requisitos», no cuenta. */
export function claimsClose(text: string): boolean {
  const folded = foldTurn(text);
  return CLOSE_STATE.test(folded) || CLOSE_ACT.test(folded);
}

const SHELL_EVIDENCE = /(?:^|\n)\S+@\S+:\S*[$#]|\b(?:chmod|mkdir|authorized_keys|sudo|systemctl)\b|\$\s+\S|\b(?:artifactid|campaignid|drivefileid)\b/i;

/** La persona ya pegó la terminal, un comando o un id. Eso alcanza para hablar de ese paso. */
export function userBroughtEvidence(text: string): boolean {
  return SHELL_EVIDENCE.test(text);
}

/** Lo que ve Pybot cuando las APIs no dejaron texto: el hilo, no solo la última línea. */
export function pybotBrief(system: string, userText: string): string {
  const block = /## Conversación reciente\n([\s\S]*?)(?=\n## |$)/.exec(system)?.[1]?.trim() ?? "";
  const tail = block.split("\n").filter((line) => line.trim() && !line.startsWith("Las líneas marcadas")).slice(-8).join("\n").slice(-1500);
  return [
    tail ? `Conversación:\n${tail}` : "",
    `Mensaje: ${userText.trim().slice(0, 500)}`,
    "Seguí el tema en rioplatense, con voseo. No digas que perdiste el contexto. No des un paso por hecho."
  ].filter(Boolean).join("\n\n").slice(0, 2000);
}

/** El despertar antepone el nombre del timer, así que el marcador no siempre va al inicio. */
export function followUpDepth(instruction: string): number {
  return Number(/\[seguimiento (\d+)\]/.exec(instruction)?.[1] ?? 0);
}

/** Regla del prompt base para relevar un servidor según las tools de lectura que tenga el agente. */
export function serverReadRule(readTools: readonly string[]): string {
  const hasOps = readTools.includes("ops.server_read");
  const hasSsh = readTools.includes("ssh.read");
  if (!hasOps && !hasSsh) {
    return "- Si te piden relevar un servidor, en esta respuesta no tenés una herramienta de lectura de servidores: decí en una frase qué falta (servidor registrado, clave en la bóveda o permiso) y no marques el relevamiento como listo.";
  }
  const call = hasOps && hasSsh
    ? "llamá en esta respuesta a la lectura que corresponda: ops.server_read (por ejemplo con probe survey) o ssh.read (lectura simple de un servidor registrado que ves con ssh.host_list)"
    : hasOps
      ? "llamá a ops.server_read en esta respuesta"
      : "llamá a ssh.read en esta respuesta (mirá los servidores registrados con ssh.host_list)";
  const missing = hasOps && hasSsh
    ? "clave, servidor registrado, host o known_hosts"
    : hasSsh
      ? "clave en la bóveda, servidor registrado o permiso"
      : "clave, host o known_hosts";
  return `- Si te piden relevar un servidor, ${call}. No digas que ya está operativo, no coordines especialistas y no marques el relevamiento como listo sin la salida y el código. Si la tool falla, decí en una frase qué falta: ${missing}.`;
}

/** Corrección cuando la vuelta anterior no ejecutó ninguna lectura del servidor. */
export function serverReadSteer(readTools: readonly string[]): string {
  const hasOps = readTools.includes("ops.server_read");
  const hasSsh = readTools.includes("ssh.read");
  const call = hasOps && hasSsh
    ? "Llamá a ops.server_read con probe survey o a ssh.read con una lectura simple del host de la conversación (primero ssh.host_list si no sabés el identificador)."
    : hasSsh
      ? "Llamá a ssh.host_list para ver los servidores registrados y a ssh.read con una lectura simple del servidor de la conversación."
      : "Llamá a ops.server_read con probe survey y el host de la conversación.";
  const missing = hasOps && hasSsh
    ? "clave, servidor registrado, host o known_hosts"
    : hasSsh
      ? "clave en la bóveda, servidor registrado o permiso"
      : "clave, host o known_hosts";
  return `La vuelta anterior no ejecutó nada. ${call} Si falla, decí en una frase qué falta: ${missing}. No marques el relevamiento como listo.`;
}

export const SERVER_READ_STEER = serverReadSteer(["ops.server_read"]);

export function serverTopic(text: string): boolean {
  return /\b(servidor|ssh|moodle|relevamiento|php)\b/.test(foldTurn(text));
}

/** «Hacelo» o «avanzá», o el despertar que ya trae la orden de leer el servidor. */
export function asksToProceed(text: string): boolean {
  const folded = foldTurn(text);
  if (/ops\.server_read\b|ssh\.read\b/.test(folded)) return true;
  return /\b(hacelo|avanza|procede)\b/.test(folded);
}

export function claimsSurveyDone(text: string): boolean {
  const folded = foldTurn(text);
  return /\b(quedo operativo|canal seguro|tareas marcadas|marcadas como listas|puse en marcha el relevamiento|ya realiz)\b/.test(folded)
    || (/\brelevamiento\b/.test(folded) && /\b(listo|completo|hecho|cerrad)\b/.test(folded));
}

/** Afirma que el relevamiento o la spec ya quedaron guardados. */
export function claimsRegisteredWork(text: string): boolean {
  const folded = foldTurn(text);
  return /\b(quedo relevad|ya releve|deje la especificacion|dejo la especificacion|quedo registrad|dejo registrad|deje registrad)\b/.test(folded);
}

export function namesMissingServerConfig(text: string): boolean {
  const folded = foldTurn(text);
  return /\b(clave|known_hosts|knownhosts|allowedhosts|host)\b/.test(folded)
    && /\b(falta|configur|no esta|boveda)\b/.test(folded);
}

export function refSupportsVision(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed === "rules" || trimmed === "auto") return false;
  const modelId = trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed.includes(":") ? trimmed.slice(trimmed.indexOf(":") + 1) : trimmed;
  const known = BUILTIN_MODELS.find((model) => model.id === modelId);
  if (known) return known.capabilities.vision;
  return guessModel("unknown", modelId).capabilities.vision;
}

/** auto deja la visión a la cascada (ahí se filtra por capacidad). Un modelo concreto se mira en el catálogo. */
export function chainCanSeeImages(refs: readonly string[]): boolean {
  if (refs.some((ref) => ref.trim() === "auto")) return true;
  return refs.some(refSupportsVision);
}

export interface TurnFile {
  name: string;
  mimeType: string;
  bytes: Buffer;
}

const IMAGE = /^image\/(png|jpeg|jpg|webp|gif)$/;
const TEXT = /^(text\/|application\/(json|xml|javascript|yaml|x-yaml))/;

function pdfText(bytes: Buffer): string {
  const raw = bytes.toString("latin1");
  const bits: string[] = [];
  for (const match of raw.matchAll(/\((?:\\.|[^\\)]){3,}\)/g)) {
    const piece = match[0].slice(1, -1).replace(/\\n/g, "\n").replace(/\\(.)/g, "$1").replace(/[^\x09\x0a\x0d\x20-\x7e]/g, " ").trim();
    if (piece.length > 2) bits.push(piece);
    if (bits.join(" ").length > 4000) break;
  }
  return bits.join(" ").replace(/\s+/g, " ").trim().slice(0, 4000);
}

function describeFile(file: TurnFile, vision: boolean): string {
  const mime = file.mimeType.toLowerCase();
  if (IMAGE.test(mime)) {
    if (vision) return `No se pudo cargar la imagen adjunta «${file.name}».`;
    return `Adjunto «${file.name}» (${mime}, ${file.bytes.length} bytes), una captura. Este modelo no recibe imágenes: no veo la pantalla y no voy a inventar lo que muestra.`;
  }
  if (mime === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
    const text = pdfText(file.bytes);
    return text
      ? `Texto extraído de «${file.name}» (puede estar incompleto): ${text}`
      : `Adjunto «${file.name}», un PDF del que no pude extraer texto.`;
  }
  if (TEXT.test(mime) || /\.(txt|md|json|csv|ts|js|py)$/i.test(file.name)) {
    const text = file.bytes.toString("utf8").replace(/\u0000/g, "").trim().slice(0, 8000);
    return text ? `Contenido de «${file.name}»:\n${text}` : `Adjunto «${file.name}», vacío.`;
  }
  if (isSpreadsheet(file.name, mime) && file.bytes.length) {
    return spreadsheetPreview(file, 10);
  }
  return `Adjunto «${file.name}» (${mime || "archivo"}, ${file.bytes.length} bytes). No pude leer su contenido.`;
}

/** Arma el mensaje que disparó el turno. Con visión, la imagen va como parte; si no, una descripción corta. */
export function userMessageContent(instruction: string, files: readonly TurnFile[], vision: boolean): MessageContent {
  if (!files.length) return instruction;
  const text = instruction.trim() || "Revisá el archivo adjunto.";
  const parts: ContentPart[] = [{ type: "text", text }];
  for (const file of files) {
    const mime = file.mimeType.toLowerCase() || "application/octet-stream";
    if (vision && IMAGE.test(mime) && file.bytes.length) {
      parts.push({ type: "image", mediaType: mime === "image/jpg" ? "image/jpeg" : mime, data: file.bytes.toString("base64") });
      continue;
    }
    const note = describeFile(file, vision);
    if (note) parts.push({ type: "text", text: note });
  }
  return parts;
}

async function readBytes(stream: Readable, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > max) return Buffer.concat(chunks);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Lee los drive file id del mensaje que disparó el turno. Un archivo que falta no corta la respuesta. */
export async function loadTurnFiles(db: Queryable, roomId: string, attachments: readonly unknown[], nodeEnv: string): Promise<TurnFile[]> {
  const ids = attachments.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const id = (item as { fileId?: unknown }).fileId;
    return typeof id === "string" && isUuid(id) ? [id] : [];
  });
  if (!ids.length) return [];
  const rows = await findFilesByIds(db, roomId, ids);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const storage = createStorage(loadDriveSettings(process.env, nodeEnv));
  const files: TurnFile[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    try {
      const maxBytes = isSpreadsheet(row.name, row.mime) ? 20_000_000 : 6_000_000;
      const bytes = await readBytes(await storage.read(row.storage_key), maxBytes);
      files.push({ name: row.name, mimeType: row.mime, bytes });
    } catch {
      files.push({ name: row.name, mimeType: row.mime, bytes: Buffer.alloc(0) });
    }
  }
  return files;
}

/** Preview de una planilla adjunta para el contexto del turno. */
function spreadsheetPreview(file: TurnFile, maxRows = 10): string {
  try {
    const preview = parseSpreadsheet(file.bytes, file.name, { maxRows });
    return previewText(preview, maxRows);
  } catch (error) {
    return `Adjunto «${file.name}» es una planilla, pero no pude leerla: ${error instanceof AppError ? error.message : "formato no reconocido"}.`;
  }
}

export function latestUserText(messages: readonly ChatMessage[]): string {
  const last = [...messages].reverse().find((message) => message.role === "user");
  if (!last) return "";
  return typeof last.content === "string" ? last.content : last.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}
