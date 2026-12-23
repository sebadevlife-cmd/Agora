import { requireRoomAccess } from "../../lib/access.ts";
import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { alertFingerprint, esProyectoEjemplo, FINGERPRINT_PROYECTO_EJEMPLO } from "../alerts/fingerprint.ts";
import { enqueueInbox } from "../always-on/service.ts";
import { saveRoomOverrides, type ConfigLayer } from "../agents/config.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { taskStem } from "../desk/ownership.ts";
import { getTool } from "../tools/registry.ts";
import type { Causa, PedidoCampo, PedidoHumano } from "./causas.ts";
import { CATALOGO_CAUSAS } from "./causas.ts";
import { buildInventory, toolSecretNames, type AgentInfo, type Inventory, type RoomInfo, type SecretMeta } from "./inventario.ts";
import { sanitizar } from "./sanitize.ts";

export type ModoCentinela = "simulacion" | "real";

export interface CentinelaConfig {
  orgId: string;
  mode: ModoCentinela;
  intervalHours: number;
  maxActions: number;
  maxWakes: number;
  dailyCostLimitUsd: number;
}

export const DEFAULT_CONFIG: Omit<CentinelaConfig, "orgId"> = {
  mode: "simulacion", intervalHours: 4, maxActions: 15, maxWakes: 5, dailyCostLimitUsd: 1
};

interface ConfigRow {
  org_id: string; mode: ModoCentinela; interval_hours: number; max_actions: number; max_wakes: number; daily_cost_limit_usd: string | number;
}

const toConfig = (row: ConfigRow | undefined, orgId: string): CentinelaConfig => row ? {
  orgId, mode: row.mode, intervalHours: row.interval_hours, maxActions: row.max_actions,
  maxWakes: row.max_wakes, dailyCostLimitUsd: Number(row.daily_cost_limit_usd)
} : { orgId, ...DEFAULT_CONFIG };

export async function getConfig(q: Queryable, orgId: string): Promise<CentinelaConfig> {
  const [row] = await q.query<ConfigRow>(
    "SELECT org_id, mode, interval_hours, max_actions, max_wakes, daily_cost_limit_usd FROM centinela_config WHERE org_id = $1", [orgId]);
  return toConfig(row, orgId);
}

export interface ConfigInput {
  mode?: ModoCentinela;
  intervalHours?: number;
  maxActions?: number;
  maxWakes?: number;
  dailyCostLimitUsd?: number;
}

async function isOrgAdmin(q: Queryable, actor: Actor): Promise<boolean> {
  if (actor.principal.type !== "human") return false;
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL", [actor.principal.id, actor.orgId]);
  return row?.org_role === "admin";
}

async function requireAdmin(q: Queryable, actor: Actor): Promise<void> {
  if (!(await isOrgAdmin(q, actor))) throw forbidden("Esta acción es sólo para la administración de la organización.");
}

export async function putConfig(db: Db, actor: Actor, input: ConfigInput): Promise<CentinelaConfig> {
  await requireAdmin(db, actor);
  const current = await getConfig(db, actor.orgId);
  const next: CentinelaConfig = {
    orgId: actor.orgId,
    mode: input.mode ?? current.mode,
    intervalHours: input.intervalHours ?? current.intervalHours,
    maxActions: input.maxActions ?? current.maxActions,
    maxWakes: input.maxWakes ?? current.maxWakes,
    dailyCostLimitUsd: input.dailyCostLimitUsd ?? current.dailyCostLimitUsd
  };
  await db.query(
    `INSERT INTO centinela_config (org_id, mode, interval_hours, max_actions, max_wakes, daily_cost_limit_usd, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (org_id) DO UPDATE SET mode = EXCLUDED.mode, interval_hours = EXCLUDED.interval_hours,
       max_actions = EXCLUDED.max_actions, max_wakes = EXCLUDED.max_wakes,
       daily_cost_limit_usd = EXCLUDED.daily_cost_limit_usd, updated_at = now()`,
    [next.orgId, next.mode, next.intervalHours, next.maxActions, next.maxWakes, next.dailyCostLimitUsd]
  );
  return next;
}

// --- Reporte de una pasada ----------------------------------------------------

export type ResultadoAccion =
  | "resuelto" | "asignado" | "pedido_humano" | "cerrado" | "agrupado"
  | "simulado" | "sin_accion" | "omitido_por_tope" | "error";

export interface AccionReporte {
  alertId: string | null;
  roomId: string | null;
  roomName: string | null;
  title: string;
  fingerprint: string | null;
  cause: Causa;
  decision: ResultadoAccion;
  /** false en simulación: la decisión se calculó y auditó, pero no se aplicó. */
  applied: boolean;
  actions: string[];
  summary: string;
}

export interface PassReport {
  runId: string;
  orgId: string;
  mode: ModoCentinela;
  applied: boolean;
  trigger: string;
  alertsSeen: number;
  actions: number;
  skipped: number;
  costUsd: number;
  resolved: number;
  assigned: number;
  humanRequests: number;
  closed: number;
  grouped: number;
  items: AccionReporte[];
  startedAt: string;
  finishedAt: string;
}

export interface RunOptions {
  mode?: ModoCentinela;
  trigger?: string;
  now?: Date;
}

/** Etiquetas legibles de las acciones auditadas. */
export const ACCIONES = {
  habilitarHerramienta: "habilitar_herramienta_sala",
  asignarHerramienta: "asignar_herramienta_agente",
  reintentarTarea: "reintentar_tarea",
  despertarAgente: "despertar_agente",
  moverTarea: "mover_tarea_a_sala_con_repo",
  reemplazarRuta: "reemplazar_ruta_local_por_credencial",
  archivarProyecto: "archivar_proyecto",
  cerrarAviso: "cerrar_aviso",
  agruparAvisos: "agrupar_avisos",
  pedidoHumano: "pedido_a_persona"
} as const;

// --- Clasificador de causas ---------------------------------------------------

const TOOL_ID_RE = /\b([a-z][a-z0-9_]*\.[a-z][a-z0-9_]+)\b/g;
const SECRET_REF_RE = /\b([a-z0-9][a-z0-9_]*\.[a-z0-9_]+)\b/g;

interface Decision {
  causa: Causa;
  summary: string;
  /** Pasos autónomos a ejecutar en modo real; en simulación se auditan sin aplicar. */
  steps: Array<Step>;
  pedido?: PedidoHumano;
  cerrar?: boolean;
}

type Step =
  | { type: "habilitarHerramienta"; toolId: string }
  | { type: "asignarHerramienta"; toolId: string; agentId: string }
  | { type: "reintentarTarea"; taskId: string }
  | { type: "despertarAgente"; agentId: string; taskTitle: string; detail: string; taskId?: string }
  | { type: "moverTarea"; taskId: string; destRoomId: string; destProjectId: string }
  | { type: "reemplazarRuta"; taskId: string; secretName: string }
  | { type: "archivarProyecto"; projectId: string }
  | { type: "cerrarAviso"; status: "resolved" | "dismissed" };

const fold = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

function textOf(alert: { title: string; reason: string; needed: string; means: string | null }, task?: { title: string; details: string; blockReason: string }): string {
  return fold([alert.title, alert.reason, alert.needed, alert.means ?? "", task?.title ?? "", task?.details ?? "", task?.blockReason ?? ""].join(" "));
}

function toolsInText(text: string, inv: Inventory): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TOOL_ID_RE)) {
    const id = match[1]!;
    if (!inv.toolById.has(id)) continue;
    // Sólo cuenta la herramienta que el aviso señala como faltante o respondida
    // («X no está asignada», «X: forbidden», «la herramienta X»), no cualquier mención.
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const signal = new RegExp(`${escaped}\\s*(?:\\(|\\)|:|,\\s*)?\\s*(?:no est[aá]|sin asignar|: forbidden|respondi[oó]|falla)|(?:herramienta|tool)\\s*[«\"']?${escaped}`, "i");
    if (signal.test(text)) found.add(id);
  }
  return [...found];
}

function secretsInText(text: string, inv: Inventory): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(SECRET_REF_RE)) {
    const name = match[1]!;
    if (inv.secretByName.has(name)) found.add(name);
  }
  return [...found];
}

/** Busca si el texto nombra una credencial que existe en la bóveda. */
function namedSecretInText(text: string, inv: Inventory): SecretMeta | null {
  for (const [name, meta] of inv.secretByName) {
    if (text.includes(name.toLowerCase())) return meta;
  }
  return null;
}

/** Herramienta preferida para una credencial existente: una que la use y esté habilitada en la sala. */
function toolForSecret(room: RoomInfo, secret: SecretMeta, inv: Inventory): string | null {
  const users = secret.usedByTools.filter((id) => inv.toolById.has(id));
  const enabled = users.find((id) => room.tools[id]?.enabled);
  return enabled ?? users[0] ?? null;
}

function roomToolEnabled(room: RoomInfo, toolId: string): boolean {
  const state = room.tools[toolId];
  if (state) return state.enabled;
  const tool = getTool(toolId);
  return tool ? (tool.defaultEnabled ?? (tool.risk === "read" || tool.risk === "write")) : false;
}

// --- Clasificación de un aviso ------------------------------------------------

function clasificar(inv: Inventory, alert: Inventory["alerts"][number]): Decision {
  const room = inv.roomById.get(alert.roomId);
  const task = alert.taskId ? inv.taskById.get(alert.taskId) : undefined;
  const project = alert.projectId ? inv.projectById.get(alert.projectId) : undefined;
  const agent = alert.agentId ? room?.agents.find((item) => item.id === alert.agentId) : undefined;
  const text = textOf(alert, task);

  if (!room) {
    return { causa: "requiere_revision", summary: "La sala del aviso ya no existe o está archivada.", steps: [], pedido: { question: "Este aviso es de una sala que ya no está activa. ¿Lo descartamos?", fields: [], decisionSiNo: true } };
  }

  // 1. Proyecto de ejemplo o prueba (por ejemplo T-202).
  if (project?.ejemplo || (alert.kind === "project_done" && esProyectoEjemplo(alert.title))) {
    const steps: Step[] = [];
    if (alert.projectId && inv.projectById.get(alert.projectId)?.status !== "archivado") {
      steps.push({ type: "archivarProyecto", projectId: alert.projectId });
    }
    steps.push({ type: "cerrarAviso", status: "resolved" });
    return { causa: "proyecto_ejemplo", summary: `Aviso de cierre del proyecto de ejemplo «${sanitizar(alert.title)}»: se archiva el proyecto, se cierra el aviso y no se repite.`, steps, cerrar: true };
  }

  // 2. Trabajo duplicado u obsoleto.
  if (task && /\[?duplicad[ao]\]?/i.test(task.title)) {
    return { causa: "duplicado_obsoleto", summary: `La tarea «${task.title}» está marcada como duplicada: se cierra el aviso.`, steps: [{ type: "cerrarAviso", status: "resolved" }], cerrar: true };
  }
  if (task) {
    const normalized = taskStem(task.title).replace(/\[?duplicad[ao]\]?/g, "").trim();
    const twin = inv.tasks.find((other) => other.id !== task.id && other.roomId !== task.roomId
      && taskStem(other.title).replace(/\[?duplicad[ao]\]?/g, "").trim() === normalized
      && ["pendiente", "en curso", "en revision"].includes(other.status) && other.title.length > 6);
    if (twin && normalized.length > 8) {
      const twinRoom = inv.roomById.get(twin.roomId);
      const mineHasRepo = room.hasRepo;
      const twinHasRepo = Boolean(twinRoom?.hasRepo);
      // Si una sala tiene repo y la otra no, la tarea real vive en la sala con repo.
      // Si las dos tienen el mismo estado, queda la más antigua.
      const mineIsDuplicate = mineHasRepo !== twinHasRepo ? !mineHasRepo : new Date(task.createdAt) > new Date(twin.createdAt);
      if (mineIsDuplicate) {
        return {
          causa: "duplicado_obsoleto",
          summary: `«${task.title}» se repite en «${twinRoom?.name ?? "otra sala"}»: se cierra este aviso y queda el de la otra sala.`,
          steps: [{ type: "cerrarAviso", status: "dismissed" }], cerrar: true
        };
      }
    }
  }
  // Aviso de bloqueo sobre una tarea que ya no está bloqueada: no corresponde a la realidad.
  if (task && ["missing_means", "stuck", "denied"].includes(alert.kind) && task.status !== "bloqueado" && !alert.dedupeKey.startsWith("review:") && !alert.dedupeKey.startsWith("watch_cap:")) {
    return {
      causa: "duplicado_obsoleto",
      summary: `La tarea «${task.title}» ya está «${task.status}»: el aviso de bloqueo no corresponde a la realidad y se cierra.`,
      steps: [{ type: "cerrarAviso", status: "resolved" }], cerrar: true
    };
  }

  // 3. Ruta local de Windows (.ppk) en una tarea: reemplazarla por la credencial de la bóveda.
  const PPK_RE = /[A-Za-z]:\\[^\s"'`]*\.ppk\b/i;
  const ppkTask = (task && PPK_RE.test(task.details) ? task : undefined)
    ?? inv.tasks.find((item) => item.roomId === room.id && item.status === "bloqueado" && PPK_RE.test(item.details))
    ?? inv.tasks.find((item) => item.roomId === room.id && item.status === "bloqueado" && /\.ppk\b/i.test(item.details))
    ?? inv.tasks.find((item) => item.roomId === room.id && ["bloqueado", "pendiente"].includes(item.status) && /\.ppk\b/i.test(item.details));
  const ppkText = [alert.reason, ppkTask?.details ?? "", task?.details ?? ""].join(" ");
  const ppk = PPK_RE.exec(ppkText);
  if (ppk) {
    const candidates = [...inv.secretByName.values()].filter((secret) => secret.name.startsWith("ssh."));
    // 1) El texto cita la IP de un host SSH registrado: esa es la credencial.
    const foldedPpk = fold(ppkText);
    const hostMatch = inv.sshHosts.find((host) => host.enabled && host.address && foldedPpk.includes(host.address.toLowerCase()));
    const byHost = hostMatch ? inv.secretByName.get(hostMatch.secretName) : undefined;
    // 2) Si no, se puntúa por nombre de la credencial contra el contexto.
    const context = fold([text, room.name, project?.title ?? "", ppkTask?.title ?? "", ppkTask?.details ?? ""].join(" "));
    const scored = candidates.map((secret) => {
      const tokens = secret.name.replace(/^ssh\./, "").split(/[_.-]+/).filter((token) => token.length >= 2);
      return { secret, score: tokens.filter((token) => context.includes(token)).length };
    }).filter((item) => item.score > 0).sort((a, b) => b.score - a.score);
    const best = scored[0];
    const secret = byHost ?? (best && (scored.length === 1 || best.score > (scored[1]?.score ?? 0)) ? best.secret
      : candidates.length === 1 ? candidates[0] : undefined);
    const ppkAgent = agent ?? (ppkTask?.ownerType === "agent" && ppkTask.ownerId
      ? room.agents.find((item) => item.id === ppkTask.ownerId) : undefined);
    if (secret && ppkTask) {
      const steps: Step[] = [];
      if (PPK_RE.test(ppkTask.details)) steps.push({ type: "reemplazarRuta", taskId: ppkTask.id, secretName: secret.name });
      const sshToolId = ["ssh.read", "ssh.ised_read"].find((id) => inv.toolById.has(id));
      if (sshToolId && ppkAgent && !ppkAgent.toolIds.includes(sshToolId)) {
        if (!roomToolEnabled(room, sshToolId)) steps.push({ type: "habilitarHerramienta", toolId: sshToolId });
        steps.push({ type: "asignarHerramienta", toolId: sshToolId, agentId: ppkAgent.id });
      }
      if (ppkTask.status === "bloqueado") steps.push({ type: "reintentarTarea", taskId: ppkTask.id });
      if (ppkAgent) steps.push({ type: "despertarAgente", agentId: ppkAgent.id, taskTitle: ppkTask.title, detail: `Retomá «${ppkTask.title}». La ruta local .ppk ya no aplica: usá la credencial «${secret.name}» con la herramienta SSH de la sala.` });
      steps.push({ type: "cerrarAviso", status: "resolved" });
      return { causa: "credencial_sin_asignar", summary: `La tarea «${ppkTask.title}» cita una ruta local de Windows; se reemplaza por la credencial «${secret.name}» de la bóveda y se retoma con SSH.`, steps, cerrar: true };
    }
    return {
      causa: "falta_dato_persona", summary: "La tarea cita una ruta local de Windows que un agente en la nube no puede usar.",
      steps: [], pedido: { question: `La tarea «${sanitizar(alert.title)}» usa un archivo de Windows que no sirve en la nube. ¿Qué credencial SSH de la Bóveda usamos?`, fields: [{ name: "credencial", label: "Nombre de la credencial SSH en la Bóveda (por ejemplo ssh.mi_servidor)" }], decisionSiNo: false }
    };
  }

  // 4. Conector no implementado (credencial y conector existen, la herramienta no).
  const explicitSecret = alert.means?.startsWith("secret:") ? alert.means.slice("secret:".length) : null;
  const explicitTool = alert.means?.startsWith("tool:") ? alert.means.slice("tool:".length) : null;
  const mentionedSecret = explicitSecret ? inv.secretByName.get(explicitSecret) ?? { name: explicitSecret } as SecretMeta : namedSecretInText(text, inv);
  const mentionedTools = toolsInText(text, inv);

  // Conector citado como no registrado como herramienta (por ejemplo tools.discover devuelve 0).
  if (/tools\.discover\s+devuelve\s+0|no\s+est[aá]\s+registrad[ao]\s+como\s+herramienta/i.test(text)) {
    const connector = mentionedSecret?.connectorId ? inv.connectorById.get(mentionedSecret.connectorId)
      : inv.connectors.find((item) => text.includes(item.id.replace(/-/g, "_")) || text.includes(item.id));
    return {
      causa: "conector_no_implementado",
      summary: connector ? `El conector «${connector.name}» tiene credencial pero no está registrado como herramienta.` : "El conector citado no está registrado como herramienta.",
      steps: [], pedido: { question: `La credencial ${connector ? `de «${connector.name}»` : "del conector"} ya está guardada, pero todavía no existe la herramienta que la usa. ¿Querés que la implementemos?`, fields: [], decisionSiNo: true }
    };
  }

  // Sala sin repo local o en modo simulado (antes de asignar herramientas que necesitan repo).
  const roomWithoutRepo = !room.hasRepo;
  const localRootMissing = /localroot|local\.read_tree\s*:\s*forbidden|sin montar/.test(text)
    && !room.repoRefs.some((ref) => ref.startsWith("localRoot:"));
  const repoSignal = /(?:repositori|\brepo\b|read_tree|localroot|allowedrepos|modo simulado|simulad|no tiene.*montad|sin\s+montar)/i.test(text);
  if ((roomWithoutRepo || localRootMissing) && repoSignal && !explicitTool) {
    const candidates = inv.rooms.filter((other) => other.id !== room.id && !other.archived && other.hasRepo);
    const projectTitle = project?.title ?? task?.title ?? "";
    const stem = task ? taskStem(task.title) : "";
    const destProject = !task ? undefined : inv.projects.find((other) => other.id !== project?.id && other.roomId !== room.id
      && candidates.some((candidate) => candidate.id === other.roomId)
      && (other.title === projectTitle || (stem.length > 8 && taskStem(other.title) === stem)));
    if (task && destProject) {
      const steps: Step[] = [{ type: "moverTarea", taskId: task.id, destRoomId: destProject.roomId, destProjectId: destProject.id }];
      if (task.status === "bloqueado") steps.push({ type: "reintentarTarea", taskId: task.id });
      const destAgent = inv.roomById.get(destProject.roomId)?.agents.find((item) => item.id === agent?.id) ?? inv.roomById.get(destProject.roomId)?.agents[0];
      if (destAgent) steps.push({ type: "despertarAgente", agentId: destAgent.id, taskTitle: task.title, detail: `El centinela movió la tarea «${task.title}» a esta sala, que tiene repositorio. Completala.`, taskId: task.id });
      steps.push({ type: "cerrarAviso", status: "resolved" });
      return { causa: "sala_sin_repo", summary: `La sala no tiene repositorio; la tarea «${task.title}» se mueve a «${inv.roomById.get(destProject.roomId)?.name}», que sí lo tiene.`, steps, cerrar: true };
    }
    const options = candidates.slice(0, 3);
    return {
      causa: "sala_sin_repo", summary: "La sala no tiene repositorio montado o sus herramientas de GitHub están en modo simulado.",
      steps: [], pedido: {
        question: options.length
          ? `La sala «${room.name}» no tiene un repositorio conectado. ¿Lo conectamos en esta sala o pasamos el trabajo a ${options.map((item) => `«${item.name}»`).join(", ")}?`
          : `La sala «${room.name}» no tiene un repositorio conectado. ¿Qué repositorio (dueño/nombre) le conectamos?`,
        fields: [{ name: "decision", label: options.length ? `Conectar un repositorio acá o mover a ${options.map((item) => item.name).join(" / ")}` : "Repositorio (dueño/nombre)" }],
        decisionSiNo: false
      }
    };
  }

  // Falta un dato de una persona: contraseña, host/usuario SSH, known_hosts o respuesta.
  if (/(?:wp-admin|sin contrase|falta(?:n)?\s+(?:la\s+)?contrase|contrasena|password)/i.test(text)) {
    const fields: PedidoCampo[] = [
      { name: "usuario", label: "Usuario de acceso" },
      { name: "clave", label: "Contraseña de acceso", secreto: true }
    ];
    return { causa: "falta_dato_persona", summary: "Falta una contraseña que no está en la bóveda.", steps: [], pedido: { question: `Cargá el usuario y la contraseña de «${alert.title}» (wp-admin). Se guardan en la Bóveda y no se muestran.`, fields, decisionSiNo: false } };
  }
  if (/(?:ssh_unconfigured|known_hosts|usuario ssh|host\s*(?:o|\/|y)\s*ip|falta(?:n)?\s+host|falta lectura ssh|lectura ssh v[aá]lida|ssh v[aá]lid|servidor: salud|configur[aá] el host ssh)/i.test(text)) {
    const fields: PedidoCampo[] = [
      { name: "host", label: "Host o IP" },
      { name: "usuario", label: "Usuario SSH" },
      { name: "known_hosts", label: "Huella de seguridad del servidor (known_hosts)" }
    ];
    return { causa: "falta_dato_persona", summary: "Falta el host, usuario, clave o known_hosts del servidor SSH.", steps: [], pedido: { question: `Completá los datos SSH de la tarea «${alert.title}». Se guardan en la sala, sin la clave privada.`, fields, decisionSiNo: false } };
  }
  if (/(?:espera(?:n|ndo)?\s+(?:a\s+|la\s+salida\s+de\s+|respuesta\s+de\s+)?(?:seba|sebastian|julia|vale)|esperando\s+(?:a\s+)?(?:una\s+)?persona|bloquead[ao]\s+por\s+persona)/i.test(text)) {
    return { causa: "falta_dato_persona", summary: "La tarea espera la respuesta de una persona.", steps: [], pedido: { question: `«${alert.title}» está esperando tu respuesta. ¿Ya está resuelto?`, fields: [], decisionSiNo: true } };
  }

  for (const connector of inv.connectors) {
    const fields = connector.fields.map((field) => field.name.toLowerCase());
    const textMentions = text.includes(connector.id.replace(/-/g, "_")) || text.includes(connector.id) || fold(connector.name) && text.includes(fold(connector.name));
    const secretOfConnector = mentionedSecret && connector.id === mentionedSecret.connectorId;
    if ((textMentions || secretOfConnector) && !connector.implemented && connector.id !== "github" && connector.id !== "ssh") {
      return {
        causa: "conector_no_implementado",
        summary: `El conector «${connector.name}» tiene credencial pero ninguna herramienta registrada lo usa.`,
        steps: [], pedido: { question: `La credencial de «${connector.name}» ya está guardada, pero todavía no hay una herramienta que la use. ¿Querés que la implementemos?`, fields: [], decisionSiNo: true }
      };
    }
    if (secretOfConnector && connector.missing.length && connector.missing.length <= 3 && !connector.tools.some((id) => inv.toolById.has(id))) {
      // Campos del conector que faltan cargar (nunca el valor).
      return {
        causa: "falta_dato_persona", summary: `Al conector «${connector.name}» le faltan ${connector.missing.length} campo(s).`,
        steps: [], pedido: {
          question: `Al conector «${connector.name}» le falta${connector.missing.length === 1 ? "" : "n"} ${connector.missing.length} dato${connector.missing.length === 1 ? "" : "s"}. Completalo${connector.missing.length === 1 ? "" : "s"} en Conectores.`,
          fields: connector.missing.map((name) => ({ name, label: `Dato «${name}» del conector ${connector.name}`, secreto: true })),
          decisionSiNo: false
        }
      };
    }
  }

  // 4b. Familia citada por nombre (n8n, ssh, github, openai ads): elegir la herramienta del conector.
  if (alert.kind === "missing_means" && !explicitTool && !explicitSecret && !mentionedTools.length) {
    const families: Array<{ id: string; re: RegExp; prefer?: RegExp }> = [
      { id: "n8n", re: /\bn8n\b/ },
      { id: "ssh", re: /\bssh\b/, prefer: /^ssh\.(?:ised_read|read)$/i },
      { id: "github", re: /\bgithub\b/, prefer: /^github\./i },
      { id: "openai_ads", re: /openai[\s_-]?ads/i }
    ];
    for (const family of families) {
      if (!family.re.test(text)) continue;
      if (family.id === "github" && (room.githubSimulated || !room.hasRepo)) {
        return {
          causa: "sala_sin_repo", summary: "La sala tiene las herramientas de GitHub en modo simulado o sin repositorio configurado.",
          steps: [], pedido: { question: `La sala «${room.name}» tiene GitHub en modo de prueba o sin repositorio. ¿Le conectamos el repositorio?`, fields: [{ name: "repositorio", label: "Repositorio (dueño/nombre)" }], decisionSiNo: false }
        };
      }
      const connector = inv.connectors.find((item) => item.id === family.id || item.id.replace(/-/g, "_") === family.id);
      if (!connector) continue;
      const available = connector.tools.map((id) => inv.toolById.get(id));
      if (!connector.implemented || !available.length) {
        return {
          causa: "conector_no_implementado", summary: `El conector «${connector.name}» no tiene herramienta registrada.`,
          steps: [], pedido: { question: `La credencial de «${connector.name}» ya está guardada, pero todavía no hay una herramienta que la use. ¿Querés que la implementemos?`, fields: [], decisionSiNo: true }
        };
      }
      const usable = available.filter((tool): tool is NonNullable<typeof tool> => Boolean(tool) && !tool!.sensitive);
      if (!usable.length) {
        return {
          causa: "herramienta_no_asignada", summary: `Las herramientas de «${connector.name}» tienen capacidad sensible y el centinela no las asigna solo.`,
          steps: [], pedido: { question: `Las herramientas de «${connector.name}» pueden hacer acciones sensibles. ¿Le damos una al agente de esta sala?`, fields: [], decisionSiNo: true }
        };
      }
      const satisfied = usable.filter((tool) => toolSecretNames(tool).every((name) => inv.secretByName.has(name)));
      const pool = satisfied.length ? satisfied : usable;
      const notAssigned = agent ? pool.filter((tool) => !agent.toolIds.includes(tool.id)) : pool;
      const candidatos = notAssigned.length ? notAssigned : pool;
      const chosen = (family.prefer ? candidatos.find((tool) => family.prefer!.test(tool.id)) : undefined)
        ?? candidatos.find((tool) => roomToolEnabled(room, tool.id)) ?? candidatos[0]!;
      if (!agent) {
        return {
          causa: "herramienta_no_asignada", summary: `Falta «${chosen.name}» y el aviso no indica el agente.`,
          steps: [], pedido: { question: `¿A qué agente de «${room.name}» le damos «${chosen.name}»?`, fields: [{ name: "agente", label: "Nombre del agente" }], decisionSiNo: false }
        };
      }
      const steps: Step[] = [];
      if (!roomToolEnabled(room, chosen.id)) steps.push({ type: "habilitarHerramienta", toolId: chosen.id });
      if (!agent.toolIds.includes(chosen.id)) steps.push({ type: "asignarHerramienta", toolId: chosen.id, agentId: agent.id });
      if (steps.length) {
        if (task?.status === "bloqueado") steps.push({ type: "reintentarTarea", taskId: task.id });
        steps.push({ type: "despertarAgente", agentId: agent.id, taskTitle: task?.title ?? alert.title, detail: `El centinela te habilitó «${chosen.name}» en la sala. Retomá «${task?.title ?? alert.title}» y completala.` });
        steps.push({ type: "cerrarAviso", status: "resolved" });
        return { causa: "herramienta_no_asignada", summary: `Faltaba «${chosen.name}» del conector ${connector.name}: se asigna a ${agent.name}, se despierta al agente y se cierra el aviso.`, steps, cerrar: true };
      }
      // La herramienta de la familia ya está habilitada y asignada: el aviso quedó viejo.
      return {
        causa: "herramienta_no_asignada", summary: `«${chosen.name}» ya está habilitada y asignada a ${agent.name}: el aviso quedó viejo y se cierra.`,
        steps: [{ type: "cerrarAviso", status: "resolved" }], cerrar: true
      };
    }
  }

  // 5. Herramienta citada (means tool:x o ids en el texto).
  const toolIds = [...new Set([...(explicitTool && getTool(explicitTool) ? [explicitTool] : []), ...mentionedTools])];
  if (toolIds.length) {
    const toolId = explicitTool && getTool(explicitTool) ? explicitTool : toolIds[0]!;
    const tool = inv.toolById.get(toolId) ?? getTool(toolId) ? inv.toolById.get(toolId) : undefined;
    if (!tool) {
      return {
        causa: "conector_no_implementado", summary: `La herramienta «${toolId}» no existe en el catálogo.`,
        steps: [], pedido: { question: `La herramienta «${toolId}» todavía no existe. ¿Pedimos que la implementen?`, fields: [], decisionSiNo: true }
      };
    }
    // Política: una herramienta con capacidad sensible (publicar, desplegar, gastar, fusionar) no se asigna sola.
    if (tool.sensitive) {
      return {
        causa: "herramienta_no_asignada", summary: `La herramienta «${tool.name}» tiene una capacidad sensible y el centinela no la asigna solo.`,
        steps: [], pedido: { question: `«${tool.name}» puede hacer acciones sensibles (${tool.capabilities.join(", ")}). ¿Se la damos al agente de esta sala?`, fields: [], decisionSiNo: true }
      };
    }
    const steps: Step[] = [];
    const causes: Causa[] = [];
    if (!roomToolEnabled(room, toolId)) {
      steps.push({ type: "habilitarHerramienta", toolId });
      causes.push(mentionedSecret ? "credencial_sin_asignar" : "herramienta_no_asignada");
    }
    if (agent && !agent.toolIds.includes(toolId)) {
      steps.push({ type: "asignarHerramienta", toolId, agentId: agent.id });
      causes.push(mentionedSecret ? "credencial_sin_asignar" : "herramienta_no_asignada");
    }
    if (steps.length) {
      if (task?.status === "bloqueado") steps.push({ type: "reintentarTarea", taskId: task.id });
      if (agent) steps.push({ type: "despertarAgente", agentId: agent.id, taskTitle: task?.title ?? alert.title, detail: `El centinela te habilitó «${tool.name}» en la sala. Retomá la tarea «${task?.title ?? alert.title}» y completala.` });
      steps.push({ type: "cerrarAviso", status: "resolved" });
      const causa = causes[0] ?? "herramienta_no_asignada";
      return {
        causa,
        summary: `${causa === "credencial_sin_asignar" ? "La credencial existe pero la herramienta no estaba asignada" : `Faltaba «${tool.name}»`}: se habilita en la sala, se asigna al agente y se despierta${task ? ` para «${task.title}»` : ""}.`,
        steps, cerrar: true
      };
    }
    // La herramienta ya estaba asignada y habilitada: si la tarea quedó bloqueada, se reintenta y se despierta.
    if (task?.status === "bloqueado") {
      const retry: Step[] = [{ type: "reintentarTarea", taskId: task.id }];
      if (agent) retry.push({ type: "despertarAgente", agentId: agent.id, taskTitle: task.title, detail: `La herramienta «${tool.name}» ya está asignada. Retomá «${task.title}».` });
      retry.push({ type: "cerrarAviso", status: "resolved" });
      return { causa: "herramienta_no_asignada", summary: `«${tool.name}» ya está asignada: se reintenta la tarea «${task.title}» y se despierta al agente.`, steps: retry, cerrar: true };
    }
  }

  // 6. Credencial: existe en la bóveda o falta.
  if (mentionedSecret || explicitSecret) {
    const name = explicitSecret ?? mentionedSecret!.name;
    const secret = inv.secretByName.get(name);
    if (secret) {
      const toolId = toolForSecret(room, secret, inv);
      if (!toolId) {
        // Existe la credencial y el conector: no hay herramienta que la use.
        const connector = secret.connectorId ? inv.connectorById.get(secret.connectorId) : undefined;
        if (connector && !connector.implemented) {
          return { causa: "conector_no_implementado", summary: `La credencial «${name}» existe, pero el conector «${connector.name}» no tiene herramienta registrada.`, steps: [], pedido: { question: `La credencial «${name}» ya está guardada, pero falta la herramienta de «${connector.name}» que la usa. ¿Querés que la implementemos?`, fields: [], decisionSiNo: true } };
        }
        return {
          causa: "falta_dato_persona", summary: `La credencial «${name}» existe pero ninguna herramienta del catálogo la usa.`,
          steps: [], pedido: { question: `La credencial «${name}» está guardada, pero ninguna herramienta la usa. ¿Lo revisamos?`, fields: [], decisionSiNo: true }
        };
      }
      const tool = inv.toolById.get(toolId)!;
      if (tool.sensitive) {
        return { causa: "credencial_sin_asignar", summary: `La herramienta «${tool.name}» que usa «${name}» tiene capacidad sensible.`, steps: [], pedido: { question: `«${tool.name}» puede hacer acciones sensibles. ¿La damos en esta sala para usar la credencial «${name}»?`, fields: [], decisionSiNo: true } };
      }
      const steps: Step[] = [];
      if (!roomToolEnabled(room, toolId)) steps.push({ type: "habilitarHerramienta", toolId });
      if (agent && !agent.toolIds.includes(toolId)) steps.push({ type: "asignarHerramienta", toolId, agentId: agent.id });
      if (steps.length) {
        if (task?.status === "bloqueado") steps.push({ type: "reintentarTarea", taskId: task.id });
        if (agent) steps.push({ type: "despertarAgente", agentId: agent.id, taskTitle: task?.title ?? alert.title, detail: `El centinela asignó la credencial existente «${name}» mediante «${tool.name}». Retomá «${task?.title ?? alert.title}».` });
        steps.push({ type: "cerrarAviso", status: "resolved" });
        return {
          causa: "credencial_sin_asignar",
          summary: `La credencial «${name}» ya está en la bóveda: se habilita «${tool.name}» en la sala, se asigna al agente y se retoma la tarea.`,
          steps, cerrar: true
        };
      }
      // Credencial y herramienta listas: probar la condición de salida = reintentar si la tarea sigue bloqueada.
      if (task?.status === "bloqueado") {
        const retry: Step[] = [{ type: "reintentarTarea", taskId: task.id }];
        if (agent) retry.push({ type: "despertarAgente", agentId: agent.id, taskTitle: task.title, detail: `La credencial «${name}» y «${tool.name}» ya están listas. Retomá «${task.title}».` });
        retry.push({ type: "cerrarAviso", status: "resolved" });
        return { causa: "credencial_sin_asignar", summary: `La credencial «${name}» y «${tool.name}» ya están asignadas: se reintenta «${task.title}» y se despierta al agente.`, steps: retry, cerrar: true };
      }
    } else {
      return {
        causa: "credencial_faltante",
        summary: `La credencial «${name}» no existe en la bóveda.`,
        steps: [], pedido: {
          question: `Falta guardar la credencial «${name}» en la Bóveda (o en Conectores). Al guardarla, el aviso se destraba solo.`,
          fields: [{ name, label: `Valor de ${name} (se guarda sin mostrarse)`, secreto: true }], decisionSiNo: false
        }
      };
    }
  }

  // 9. Cierre en info de un proyecto que no es de ejemplo: no hay nada que hacer.
  if (alert.kind === "project_done" && alert.severity === "info") {
    return { causa: "requiere_revision", summary: "Aviso informativo de proyecto terminado: no requiere acción.", steps: [] };
  }

  // 10. Sin causa segura: pedir decisión, no adivinar.
  return {
    causa: "requiere_revision", summary: "El centinela no reconoce la causa con seguridad.",
    steps: [], pedido: { question: `El centinela no pudo identificar el problema de «${alert.title}» en «${room.name}». Detalle: ${alert.reason.slice(0, 200)}. ¿Lo descartamos o cómo seguimos?`, fields: [], decisionSiNo: true }
  };
}

// --- Pasada -------------------------------------------------------------------

interface Counters {
  actions: number;
  wakes: number;
  skipped: number;
}

async function auditar(db: Db, input: {
  runId: string; orgId: string; roomId: string | null; alertId: string | null; cause: Causa | null;
  fingerprint: string | null; decision: string; action: string; applied: boolean;
  before: unknown; after: unknown; actor: Actor;
}) {
  await db.query(
    `INSERT INTO centinela_action (id, run_id, org_id, room_id, alert_id, cause, fingerprint, decision, action, applied, before, after, actor_type, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14)`,
    [newId(), input.runId, input.orgId, input.roomId, input.alertId, input.cause, input.fingerprint,
      input.decision, input.action, input.applied, json(sanitizar(input.before ?? null)), json(sanitizar(input.after ?? null)),
      input.actor.principal.type, input.actor.principal.id]
  );
}

async function siguienteOrdenable(db: Queryable, taskId: string): Promise<number> {
  const [row] = await db.query<{ n: number }>("SELECT coalesce(max(sequence), 0)::int AS n FROM desk_task WHERE project_id = (SELECT project_id FROM desk_task WHERE id = $1)", [taskId]);
  return (row?.n ?? 0) + 1;
}

async function ejecutarStep(db: Db, actor: Actor, inv: Inventory, alert: Inventory["alerts"][number], step: Step, ctx: {
  apply: boolean; counters: Counters; maxActions: number; maxWakes: number; runId: string; causa: Causa; fingerprint: string | null;
}): Promise<string | null> {
  const { apply } = ctx;
  const room = inv.roomById.get(alert.roomId);
  if (ctx.counters.actions >= ctx.maxActions) {
    ctx.counters.skipped += 1;
    return null;
  }
  const audit = (action: string, before: unknown, after: unknown) =>
    auditar(db, { runId: ctx.runId, orgId: actor.orgId, roomId: alert.roomId, alertId: alert.id, cause: ctx.causa, fingerprint: ctx.fingerprint, decision: apply ? "aplicado" : "simulado", action, applied: apply, before, after, actor });

  switch (step.type) {
    case "habilitarHerramienta": {
      if (!room) return null;
      const tool = getTool(step.toolId);
      if (!tool || room.archived) return null;
      const prev = room.tools[step.toolId];
      const prevEnabled = prev ? prev.enabled : roomToolEnabled(room, step.toolId);
      if (prevEnabled) return null;
      await audit(ACCIONES.habilitarHerramienta, { toolId: step.toolId, enabled: prevEnabled }, { toolId: step.toolId, enabled: true });
      if (apply) {
        await db.query(
          `INSERT INTO room_tool_setting (room_id, tool_id, enabled, requires_approval, config, updated_by_type, updated_by_id)
           VALUES ($1, $2, true, NULL, '{}'::jsonb, $3, $4)
           ON CONFLICT (room_id, tool_id) DO UPDATE SET enabled = true, updated_by_type = EXCLUDED.updated_by_type,
             updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
          [room.id, step.toolId, actor.principal.type, actor.principal.id]
        );
        room.tools[step.toolId] = { toolId: step.toolId, enabled: true, requiresApproval: Boolean(tool.defaultRequiresApproval), config: {}, configured: true };
      }
      ctx.counters.actions += 1;
      return `habilitar ${tool.name} en la sala`;
    }
    case "asignarHerramienta": {
      if (!room) return null;
      const tool = getTool(step.toolId);
      const agent = room.agents.find((item) => item.id === step.agentId);
      if (!tool || !agent) return null;
      if (agent.toolIds.includes(step.toolId)) return null;
      const current = [...agent.toolIds];
      const next = [...current, step.toolId];
      await audit(ACCIONES.asignarHerramienta, { agentId: agent.id, agent: agent.name, toolIds: current }, { agentId: agent.id, agent: agent.name, toolIds: next });
      if (apply) {
        const [row] = await db.query<{ overrides: ConfigLayer }>("SELECT overrides FROM room_agent_config WHERE room_id = $1 AND agent_id = $2", [room.id, agent.id]);
        const overrides: ConfigLayer = { ...(row?.overrides ?? {}), toolIds: next };
        await saveRoomOverrides(db, room.id, agent.id, overrides, { type: actor.principal.type, id: actor.principal.id });
        agent.toolIds = next;
      }
      ctx.counters.actions += 1;
      return `asignar ${tool.name} a ${agent.name}`;
    }
    case "reemplazarRuta": {
      const task = inv.taskById.get(step.taskId);
      const secret = inv.secretByName.get(step.secretName);
      if (!task || !secret) return null;
      const before = task.details;
      const after = before.replace(/[A-Za-z]:\\[^\s"'`]*\.ppk\b/gi, `credencial «${step.secretName}» de la bóveda`);
      if (before === after) return null;
      await audit(ACCIONES.reemplazarRuta, { taskId: task.id, details: before }, { taskId: task.id, details: after, secretName: step.secretName });
      if (apply) {
        await db.query("UPDATE desk_task SET details = $2 WHERE id = $1", [task.id, after]);
        task.details = after;
      }
      ctx.counters.actions += 1;
      return `reemplazar la ruta local .ppk por la credencial ${step.secretName}`;
    }
    case "moverTarea": {
      const task = inv.taskById.get(step.taskId);
      const dest = inv.roomById.get(step.destRoomId);
      if (!task || !dest || dest.archived || task.projectId === step.destProjectId) return null;
      const [dup] = await db.query("SELECT 1 FROM desk_task WHERE project_id = $1 AND stem = $2 AND id <> $3", [step.destProjectId, task.stem, task.id]);
      if (dup) return null;
      await audit(ACCIONES.moverTarea, { taskId: task.id, roomId: task.roomId, projectId: task.projectId }, { taskId: task.id, roomId: step.destRoomId, projectId: step.destProjectId });
      if (apply) {
        await db.query("UPDATE desk_task SET project_id = $2, room_id = $3 WHERE id = $1", [task.id, step.destProjectId, step.destRoomId]);
        task.projectId = step.destProjectId;
        task.roomId = step.destRoomId;
        task.sequence = await siguienteOrdenable(db, task.id);
      }
      ctx.counters.actions += 1;
      return `mover la tarea «${task.title}» a ${dest.name}`;
    }
    case "reintentarTarea": {
      const task = inv.taskById.get(step.taskId);
      if (!task || task.status !== "bloqueado") return null;
      await audit(ACCIONES.reintentarTarea, { taskId: task.id, status: task.status, blockKind: task.blockKind, blockReason: task.blockReason }, { taskId: task.id, status: "en curso", blockKind: null, blockReason: "" });
      if (apply) {
        await db.query(
          "UPDATE desk_task SET status = 'en curso', block_kind = NULL, block_reason = '', idle_turns = 0 WHERE id = $1 AND status = 'bloqueado'",
          [task.id]
        );
        task.status = "en curso"; task.blockKind = null; task.blockReason = ""; task.idleTurns = 0;
      }
      ctx.counters.actions += 1;
      return `reintentar la tarea «${task.title}»`;
    }
    case "despertarAgente": {
      if (ctx.counters.wakes >= ctx.maxWakes) return null;
      const targetRoom = inv.roomById.get(inv.taskById.get(step.taskId ?? "")?.roomId ?? alert.roomId) ?? room;
      const agent = targetRoom?.agents.find((item) => item.id === step.agentId);
      if (!targetRoom || !agent || agent.archived) return null;
      const detail = sanitizar(step.detail).slice(0, 4000);
      await audit(ACCIONES.despertarAgente, { agentId: agent.id, agent: agent.name, roomId: targetRoom.id }, { agentId: agent.id, agent: agent.name, roomId: targetRoom.id, summary: "Tarea concreta", detail });
      if (apply) {
        await enqueueInbox(db, actor, targetRoom.id, agent.id, {
          source: "schedule", summary: "Tarea concreta", detail,
          idempotencyKey: `centinela:wake:${alert.id}:${agent.id}`
        });
      }
      ctx.counters.wakes += 1;
      ctx.counters.actions += 1;
      return `despertar a ${agent.name} con la tarea concreta`;
    }
    case "archivarProyecto": {
      const project = inv.projectById.get(step.projectId);
      if (!project || project.status === "archivado") return null;
      await audit(ACCIONES.archivarProyecto, { projectId: project.id, title: project.title, status: project.status }, { projectId: project.id, title: project.title, status: "archivado" });
      if (apply) {
        await db.query("UPDATE desk_project SET status = 'archivado' WHERE id = $1 AND status <> 'archivado'", [project.id]);
        project.status = "archivado";
      }
      ctx.counters.actions += 1;
      return `archivar el proyecto «${project.title}»`;
    }
    case "cerrarAviso": {
      await audit(ACCIONES.cerrarAviso, { status: "open", state: alert.state }, { status: step.status, state: "cerrado" });
      if (apply) {
        await db.query(
          `UPDATE alert SET status = $2, state = 'cerrado', resolved_at = now(), resolved_by_type = 'centinela', resolved_by_id = $3, cause = $4
            WHERE id = $1 AND status = 'open'`,
          [alert.id, step.status, actor.principal.id, ctx.causa]
        );
        await db.query("UPDATE centinela_request SET status = 'resuelto', resolved_at = now() WHERE alert_id = $1 AND status = 'pendiente'", [alert.id]);
      }
      alert.state = "cerrado";
      return step.status === "resolved" ? "cerrar el aviso" : "descartar el aviso duplicado";
    }
  }
  return null;
}

async function crearPedido(db: Db, actor: Actor, inv: Inventory, alert: Inventory["alerts"][number], causa: Causa, pedido: PedidoHumano, ctx: {
  apply: boolean; runId: string; fingerprint: string | null;
}): Promise<string | null> {
  const room = inv.roomById.get(alert.roomId);
  const owner = room?.humans.find((human) => human.roomRole === "owner") ?? room?.humans[0] ?? null;
  const target = owner?.id ?? null;
  const request = {
    question: sanitizar(pedido.question).slice(0, 500),
    fields: pedido.fields.slice(0, 3).map((field) => ({ name: field.name, label: sanitizar(field.label), secreto: Boolean(field.secreto) })),
    decisionSiNo: Boolean(pedido.decisionSiNo),
    assignedTo: owner ? { id: owner.id, name: owner.name } : null,
    createdAt: new Date().toISOString()
  };
  await auditar(db, { runId: ctx.runId, orgId: actor.orgId, roomId: alert.roomId, alertId: alert.id, cause: causa, fingerprint: ctx.fingerprint, decision: "pedido", action: ACCIONES.pedidoHumano, applied: ctx.apply, before: { state: alert.state }, after: request, actor });
  if (ctx.apply) {
    const [existing] = await db.query<{ id: string }>("SELECT id FROM centinela_request WHERE alert_id = $1 AND status = 'pendiente'", [alert.id]);
    if (!existing) {
      await db.query(
        `INSERT INTO centinela_request (id, org_id, alert_id, room_id, target_type, target_id, question, fields)
         VALUES ($1, $2, $3, $4, 'human', $5, $6, $7::jsonb)`,
        [newId(), actor.orgId, alert.id, alert.roomId, target, request.question, json(request.fields)]
      );
    }
    await db.query(
      `UPDATE alert SET state = 'esperando_persona', cause = $2, human_request = $3::jsonb, assigned_to = $4,
              reminded_at = coalesce(reminded_at, now()), last_seen_at = now()
        WHERE id = $1 AND status = 'open'`,
      [alert.id, causa, json(request), owner?.name ?? null]
    );
    alert.state = "esperando_persona";
  }
  return request.question;
}

/** Lee el estado del aviso junto a la configuración efectiva. */
export async function runPass(runtime: Runtime, actor: Actor, options: RunOptions = {}): Promise<PassReport> {
  const db = runtime.db;
  await requireAdmin(db, actor);
  const orgId = actor.orgId;
  const config = await getConfig(db, orgId);
  const mode: ModoCentinela = options.mode ?? config.mode;
  const apply = mode === "real";
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? "manual";
  const runId = newId();
  const startedAt = now.toISOString();

  await db.query(
    "INSERT INTO centinela_run (id, org_id, mode, trigger, started_at) VALUES ($1, $2, $3, $4, $5)",
    [runId, orgId, mode, trigger, now]
  );

  // Topes diarios de costo: el centinela es determinista (sin modelo), el costo es 0.
  const daily = await db.query<{ n: number }>(
    "SELECT coalesce(sum(cost_usd), 0)::float AS n FROM centinela_run WHERE org_id = $1 AND started_at >= now() - interval '24 hours'", [orgId]);
  const dailyCost = Number(daily[0]?.n ?? 0);
  if (dailyCost > config.dailyCostLimitUsd) {
    await db.query("UPDATE centinela_run SET finished_at = now(), error = 'daily_cost_limit' WHERE id = $1", [runId]);
    throw forbidden("El centinela alcanzó su tope diario de costo.");
  }

  const inv = await buildInventory(db, orgId);
  const counters: Counters = { actions: 0, wakes: 0, skipped: 0 };
  const items: AccionReporte[] = [];
  const alerts = inv.alerts;
  const fingerprints = new Map<string, string>();
  for (const alert of alerts) {
    const project = alert.projectId ? inv.projectById.get(alert.projectId) : undefined;
    const example = alert.kind === "project_done" && (esProyectoEjemplo(alert.title) || Boolean(project?.ejemplo));
    fingerprints.set(alert.id, example ? FINGERPRINT_PROYECTO_EJEMPLO
      : alert.fingerprint ?? alertFingerprint(alert.kind, alert.dedupeKey, alert.title));
  }

  // 1. Agrupar avisos repetidos con la misma huella en uno solo.
  const groups = new Map<string, typeof alerts>();
  for (const alert of alerts) {
    if (alert.state === "esperando_persona") continue;
    const fp = fingerprints.get(alert.id)!;
    (groups.get(fp) ?? groups.set(fp, []).get(fp)!).push(alert);
  }
  let grouped = 0;
  for (const [fp, list] of groups) {
    if (list.length < 2) continue;
    const [primary, ...rest] = list as [typeof list[number], ...typeof list[number][]];
    const total = list.reduce((sum, item) => sum + (item.occurrences ?? 1), 0);
    await auditar(db, {
      runId, orgId, roomId: primary.roomId, alertId: primary.id, cause: (primary.cause as Causa | null) ?? null, fingerprint: fp,
      decision: apply ? "aplicado" : "simulado", action: ACCIONES.agruparAvisos, applied: apply,
      before: { primary: primary.id, others: rest.map((item) => item.id), occurrences: total },
      after: { primary: primary.id, occurrences: total, closed: rest.map((item) => item.id) }, actor
    });
    if (apply) {
      await db.query("UPDATE alert SET occurrences = $2, last_seen_at = now(), fingerprint = $3 WHERE id = $1", [primary.id, total, fp]);
      for (const dup of rest) {
        await db.query(
          `UPDATE alert SET status = 'resolved', state = 'cerrado', resolved_at = now(), resolved_by_type = 'centinela',
                  resolved_by_id = $2, fingerprint = $3, cause = coalesce(cause, 'duplicado_obsoleto')
            WHERE id = $1 AND status = 'open'`, [dup.id, actor.principal.id, fp]);
      }
      primary.occurrences = total;
    }
    for (const dup of rest) dup.state = "cerrado";
    if (!apply) primary.occurrences = total;
    grouped += rest.length;
    counters.actions += 1;
    items.push({
      alertId: primary.id, roomId: primary.roomId, roomName: inv.roomById.get(primary.roomId)?.name ?? null,
      title: primary.title, fingerprint: fp, cause: fp === FINGERPRINT_PROYECTO_EJEMPLO ? "proyecto_ejemplo" : "duplicado_obsoleto", decision: "agrupado", applied: apply,
      actions: [`agrupar ${list.length} avisos (1 contador: ${total})`], summary: `Se agruparon ${list.length} avisos repetidos en uno (contador ${total}).`
    });
  }

  // 2. Procesar cada aviso abierto (el primario de cada huella y los que esperan persona).
  const handled = new Set<string>();
  for (const alert of alerts) {
    if (handled.has(alert.id)) continue;
    handled.add(alert.id);
    if (alert.state === "cerrado") continue;
    if (alert.state === "esperando_persona") {
      // Ya espera a una persona: no se repite el análisis ni el aviso.
      items.push({
        alertId: alert.id, roomId: alert.roomId, roomName: inv.roomById.get(alert.roomId)?.name ?? null,
        title: alert.title, fingerprint: fingerprints.get(alert.id)!, cause: (alert.cause as Causa | null) ?? "requiere_revision",
        decision: "sin_accion", applied: apply, actions: [], summary: "Espera la respuesta de una persona: no se repite ni se recuerda."
      });
      continue;
    }
    const decision = clasificar(inv, alert);
    if (!decision.steps.length && !decision.pedido) {
      if (apply) await db.query("UPDATE alert SET cause = $2, fingerprint = coalesce(fingerprint, $3), last_seen_at = now() WHERE id = $1", [alert.id, decision.causa, fingerprints.get(alert.id)]);
      items.push({
        alertId: alert.id, roomId: alert.roomId, roomName: inv.roomById.get(alert.roomId)?.name ?? null,
        title: alert.title, fingerprint: fingerprints.get(alert.id)!, cause: decision.causa,
        decision: "sin_accion", applied: apply, actions: [], summary: decision.summary
      });
      continue;
    }
    const done: string[] = [];
    if (decision.steps.length) {
      const alertSnapshot = { ...alert };
      for (const step of decision.steps) {
        // El despertar apunta a la sala de la tarea si se movió.
        const before = counters.actions;
        const label = await ejecutarStep(db, actor, inv, alertSnapshot, step, {
          apply, counters, maxActions: config.maxActions, maxWakes: config.maxWakes, runId, causa: decision.causa, fingerprint: fingerprints.get(alert.id)!
        });
        if (label) done.push(label);
        else if (counters.actions === before && counters.skipped > 0) break;
      }
    }
    let summary = decision.summary;
    if (decision.pedido) {
      const question = await crearPedido(db, actor, inv, alert, decision.causa, decision.pedido, { apply, runId, fingerprint: fingerprints.get(alert.id)! });
      if (question) done.push(`pedido a persona: ${sanitizar(decision.pedido.question).slice(0, 160)}`);
      summary = decision.summary;
    }
    const result: ResultadoAccion = decision.pedido ? "pedido_humano"
      : decision.cerrar ? (decision.steps.length > 1 ? "resuelto" : "cerrado")
      : "asignado";
    items.push({
      alertId: alert.id, roomId: alert.roomId, roomName: inv.roomById.get(alert.roomId)?.name ?? null,
      title: alert.title, fingerprint: fingerprints.get(alert.id)!, cause: decision.causa,
      decision: result, applied: apply, actions: done, summary
    });
    if (apply && !decision.pedido && decision.cerrar) {
      // ya quedó cerrado por el paso cerrarAviso
    } else if (apply) {
      await db.query("UPDATE alert SET cause = $2, fingerprint = coalesce(fingerprint, $3), last_seen_at = now() WHERE id = $1", [alert.id, decision.causa, fingerprints.get(alert.id)]);
    }
  }

  const finishedAt = new Date().toISOString();
  const report: PassReport = {
    runId, orgId, mode, applied: apply, trigger, alertsSeen: alerts.length, actions: counters.actions, skipped: counters.skipped,
    costUsd: 0,
    resolved: items.filter((item) => item.decision === "resuelto").length,
    assigned: items.filter((item) => item.decision === "asignado").length,
    humanRequests: items.filter((item) => item.decision === "pedido_humano").length,
    closed: items.filter((item) => item.decision === "cerrado").length,
    grouped, items, startedAt, finishedAt
  };
  await db.query(
    `UPDATE centinela_run SET finished_at = now(), alerts_seen = $2, actions = $3, actions_skipped = $4, cost_usd = 0, summary = $5::jsonb WHERE id = $1`,
    [runId, report.alertsSeen, report.actions, report.skipped, json(sanitizar({
      resolved: report.resolved, assigned: report.assigned, humanRequests: report.humanRequests,
      closed: report.closed, grouped: report.grouped, items: report.items.map((item) => ({
        alertId: item.alertId, cause: item.cause, decision: item.decision, actions: item.actions, summary: item.summary
      }))
    }))]
  );
  return report;
}

// --- Disparo automático -------------------------------------------------------

let running = false;
let lastTick = 0;

/** Revisión automática: al aparecer un aviso (con espera corta) y cada N horas. */
export async function centinelaPulse(runtime: Runtime, now = new Date()): Promise<void> {
  if (running || now.getTime() - lastTick < 10_000) return;
  lastTick = now.getTime();
  running = true;
  try {
    const orgs = await runtime.db.query<{ id: string; admin_id: string | null }>(
      `SELECT o.id, (SELECT u.id FROM app_user u WHERE u.org_id = o.id AND u.org_role = 'admin' AND u.disabled_at IS NULL ORDER BY u.created_at LIMIT 1) AS admin_id
         FROM organization o`);
    for (const org of orgs) {
      if (!org.admin_id) continue;
      const config = await getConfig(runtime.db, org.id);
      const [recentRun] = await runtime.db.query<{ started_at: Date }>(
        "SELECT started_at FROM centinela_run WHERE org_id = $1 ORDER BY started_at DESC LIMIT 1", [org.id]);
      const recentMs = recentRun ? now.getTime() - new Date(recentRun.started_at).getTime() : Infinity;
      const [dueAlert] = await runtime.db.query<{ id: string }>(
        `SELECT id FROM alert WHERE org_id = $1 AND status = 'open' AND state = 'abierto' AND cause IS NULL ORDER BY created_at ASC LIMIT 1`, [org.id]);
      const periodic = recentMs >= config.intervalHours * 3_600_000;
      const byAlert = Boolean(dueAlert) && recentMs >= 60_000;
      if (!periodic && !byAlert) continue;
      const actor: Actor = { orgId: org.id, principal: { type: "human", id: org.admin_id } };
      try {
        await runPass(runtime, actor, { trigger: periodic ? "programada" : "aviso", now });
      } catch (error) {
        runtime.log.warn?.({ err: error, orgId: org.id }, "El centinela no pudo completar la pasada");
      }
    }
  } catch (error) {
    runtime.log.warn?.({ err: error }, "Falló el pulso del centinela");
  } finally {
    running = false;
  }
}

// --- Consultas ----------------------------------------------------------------

export async function listAvisosCentinela(q: Queryable, actor: Actor) {
  await requireAdmin(q, actor);
  const rows = await q.query<{
    id: string; room_id: string; room_name: string; kind: string; severity: string; title: string; reason: string;
    needed: string; means: string | null; fingerprint: string | null; occurrences: number; cause: string | null;
    state: string; assigned_to: string | null; human_request: unknown; created_at: Date; last_seen_at: Date | null;
  }>(
    `SELECT a.id, a.room_id, r.name AS room_name, a.kind, a.severity, a.title, a.reason, a.needed, a.means,
            a.fingerprint, a.occurrences, a.cause, a.state, a.assigned_to, a.human_request, a.created_at, a.last_seen_at
       FROM alert a JOIN room r ON r.id = a.room_id
      WHERE a.org_id = $1 AND a.status = 'open' ORDER BY a.created_at ASC LIMIT 200`, [actor.orgId]);
  const requests = await q.query<{ alert_id: string; id: string; question: string; fields: unknown; status: string; target_id: string | null; created_at: Date }>(
    "SELECT id, alert_id, question, fields, status, target_id, created_at FROM centinela_request WHERE org_id = $1 AND status = 'pendiente'", [actor.orgId]);
  const byAlert = new Map(requests.map((request) => [request.alert_id, request]));
  return rows.map((row) => ({
    id: row.id, roomId: row.room_id, roomName: row.room_name, kind: row.kind, severity: row.severity,
    title: sanitizar(row.title), reason: sanitizar(row.reason), needed: sanitizar(row.needed), means: row.means,
    fingerprint: row.fingerprint, occurrences: row.occurrences,
    cause: row.cause, causeLabel: row.cause ? CATALOGO_CAUSAS[row.cause as Causa]?.label ?? row.cause : null,
    state: row.state, assignedTo: row.assigned_to,
    humanRequest: row.human_request ? sanitizar(row.human_request) : null,
    request: byAlert.get(row.id) ? { id: byAlert.get(row.id)!.id, question: sanitizar(byAlert.get(row.id)!.question), fields: byAlert.get(row.id)!.fields, createdAt: new Date(byAlert.get(row.id)!.created_at).toISOString() } : null,
    createdAt: new Date(row.created_at).toISOString(), lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null
  }));
}

export async function listAuditoria(q: Queryable, actor: Actor, limit = 100) {
  await requireAdmin(q, actor);
  const rows = await q.query<{
    id: string; run_id: string | null; room_id: string | null; alert_id: string | null; cause: string | null;
    fingerprint: string | null; decision: string; action: string; applied: boolean; before: unknown; after: unknown;
    actor_type: string; actor_id: string | null; created_at: Date;
  }>(
    `SELECT id, run_id, room_id, alert_id, cause, fingerprint, decision, action, applied, before, after, actor_type, actor_id, created_at
       FROM centinela_action WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`, [actor.orgId, Math.min(Math.max(limit, 1), 500)]);
  return rows.map((row) => ({
    id: row.id, runId: row.run_id, roomId: row.room_id, alertId: row.alert_id, cause: row.cause,
    causeLabel: row.cause ? CATALOGO_CAUSAS[row.cause as Causa]?.label ?? row.cause : null,
    fingerprint: row.fingerprint, decision: row.decision, action: row.action, applied: row.applied,
    before: row.before, after: row.after, actor: { type: row.actor_type, id: row.actor_id },
    createdAt: new Date(row.created_at).toISOString()
  }));
}

export async function listRuns(q: Queryable, actor: Actor, limit = 20) {
  await requireAdmin(q, actor);
  const rows = await q.query<{
    id: string; mode: string; trigger: string; started_at: Date; finished_at: Date | null; alerts_seen: number;
    actions: number; actions_skipped: number; cost_usd: string | number; summary: unknown; error: string | null;
  }>(
    `SELECT id, mode, trigger, started_at, finished_at, alerts_seen, actions, actions_skipped, cost_usd, summary, error
       FROM centinela_run WHERE org_id = $1 ORDER BY started_at DESC LIMIT $2`, [actor.orgId, Math.min(Math.max(limit, 1), 100)]);
  return rows.map((row) => ({
    id: row.id, mode: row.mode, trigger: row.trigger, startedAt: new Date(row.started_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    alertsSeen: row.alerts_seen, actions: row.actions, actionsSkipped: row.actions_skipped,
    costUsd: Number(row.cost_usd), summary: row.summary, error: row.error
  }));
}

export async function getInventory(q: Queryable, actor: Actor): Promise<Inventory> {
  await requireAdmin(q, actor);
  return buildInventory(q, actor.orgId);
}

/** Pedidos pendientes visibles para la persona: administración ve todos; el owner o editor, los de su sala. */
export async function listPedidos(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden("Los pedidos los responde una persona.");
  const admin = await isOrgAdmin(q, actor);
  const rows = await q.query<{
    id: string; alert_id: string | null; room_id: string; room_name: string; question: string; fields: unknown;
    decision: boolean | null; created_at: Date; target_name: string | null; alert_title: string | null; alert_reason: string | null;
  }>(
    `SELECT cr.id, cr.alert_id, cr.room_id, r.name AS room_name, cr.question, cr.fields, cr.decision, cr.created_at,
            u.name AS target_name, a.title AS alert_title, a.reason AS alert_reason
       FROM centinela_request cr
       JOIN room r ON r.id = cr.room_id
       LEFT JOIN app_user u ON u.id = cr.target_id
       LEFT JOIN alert a ON a.id = cr.alert_id
      WHERE cr.org_id = $1 AND cr.status = 'pendiente'
        AND ($2::boolean OR EXISTS (
          SELECT 1 FROM room_membership m
           WHERE m.room_id = cr.room_id AND m.principal_type = 'human' AND m.principal_id = $3
             AND m.role IN ('owner', 'editor')
        ))
      ORDER BY cr.created_at ASC LIMIT 100`,
    [actor.orgId, admin, actor.principal.id]
  );
  return rows.map((row) => {
    const fields = Array.isArray(row.fields) ? row.fields : [];
    return {
      id: row.id, alertId: row.alert_id, roomId: row.room_id, roomName: row.room_name,
      title: row.alert_title ? sanitizar(row.alert_title) : null,
      reason: row.alert_reason ? sanitizar(row.alert_reason) : null,
      question: sanitizar(row.question), fields,
      decisionSiNo: fields.length === 0, decision: row.decision,
      assignedTo: row.target_name ?? null,
      createdAt: new Date(row.created_at).toISOString()
    };
  });
}

/**
 * Responde un pedido: la administración o el owner/editor de la sala lo marca como
 * atendido y el aviso asociado se cierra (resuelto si acepta, descartado si rechaza).
 */
export async function resolveRequest(db: Db, actor: Actor, requestId: string, decision: boolean) {
  if (actor.principal.type !== "human") throw forbidden("Los pedidos los responde una persona.");
  if (!isUuid(requestId)) throw notFound("No encontramos ese pedido.");
  const [row] = await db.query<{ id: string; alert_id: string | null; room_id: string; status: string }>(
    "SELECT id, alert_id, room_id, status FROM centinela_request WHERE id = $1 AND org_id = $2", [requestId, actor.orgId]);
  if (!row) throw notFound("No encontramos ese pedido.");
  if (!(await isOrgAdmin(db, actor))) await requireRoomAccess(db, actor, row.room_id, "write");
  if (row.status !== "pendiente") return { id: row.id, status: row.status };
  await db.query("UPDATE centinela_request SET status = 'resuelto', decision = $2, resolved_at = now() WHERE id = $1", [row.id, decision]);
  if (row.alert_id) {
    await db.query(
      `UPDATE alert SET status = $2, state = 'cerrado', human_request = NULL, assigned_to = NULL, resolved_at = now(),
              resolved_by_type = 'human', resolved_by_id = $3
        WHERE id = $1 AND status = 'open'`,
      [row.alert_id, decision ? "resolved" : "dismissed", actor.principal.id]
    );
  }
  return { id: row.id, status: "resuelto", alertId: row.alert_id };
}

export { buildInventory };
