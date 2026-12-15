import { badRequest, conflict, notFound } from "../../lib/errors.ts";
import type { Queryable } from "../../lib/db.ts";
import { requireRoomAccess } from "../../lib/access.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { MessageEvents } from "../messages/events.ts";
import { asksToCompleteTask } from "../agents/desk-tasks.ts";

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export function taskStem(text: string): string {
  return fold(text)
    .replace(/\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b.*$/, "")
    .replace(/\s+@[\w.-]+/g, "")
    .trim();
}

/** Un relevamiento de servidor no pasa a listo porque alguien dijo «confirmado». */
export function surveyTaskTitle(title: string): boolean {
  const value = fold(title);
  return /\brelevamiento\b/.test(value)
    || /\bphp\b/.test(value)
    || /\bmoodle\b/.test(value)
    || (/\bbase de datos\b/.test(value) && /\b(servidor|moodle|entorno)\b/.test(value))
    || (/\bservicios?\b/.test(value) && /\bservidor\b/.test(value));
}

export function serverReadEvidence(text: string): boolean {
  return /ops\.server_read\b/i.test(text) || /\bc[oó]digo\s+\d+\b/i.test(text);
}

export function taskStatus(text: string): "pendiente" | "en curso" | "en revision" | "listo" | "bloqueado" {
  const hit = fold(text).match(/\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b/);
  if (!hit) return "pendiente";
  if (hit[1] === "listo" || hit[1] === "hecho") return "listo";
  if (hit[1]!.startsWith("bloquead")) return "bloqueado";
  if (hit[1] === "en revision") return "en revision";
  if (hit[1] === "pendiente") return "pendiente";
  return "en curso";
}

/** «Yo buscaré los limones» -> la tarea queda a cargo de quien habla. */
export function humanCommitment(text: string): string | null {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  if (!line || line.length > 180 || /^tarea\s*:/i.test(line)) return null;
  const wrapped = line.match(/^(?:yo\s+)?me\s+(?:encarg(?:o|ar[eé])|ocup(?:o|ar[eé]))(?:\s+de)?\s+(.+)$/i);
  const verb = line.match(/^(?:yo\s+)?(?:voy\s+a\s+)?((?:buscar[eé]|har[eé]|hago|revisar[eé]|consigo|traigo)\s+.+)$/i);
  const title = (wrapped?.[1] ?? verb?.[1] ?? "").replace(/[.。]+$/, "").trim();
  if (title.length < 3 || title.length > 160) return null;
  return title;
}

const SKILLS: Array<{ skill: string; task: RegExp; agent: RegExp }> = [
  { skill: "whatsapp", task: /whatsapp|mensaje de prueba|envio de whatsapp/, agent: /automat|whatsapp/ },
  { skill: "llamadas", task: /llamad|retell|telefono|e\.164|cola espana|cola latam|\bleads?\b/, agent: /automat|sdr|ventas|voz|llamad/ },
  { skill: "video", task: /reel|video|clip|montaje|subtitul|facial/, agent: /video|edicion|editor/ },
  { skill: "contenido", task: /copy|guion|texto|contenido|redacc/, agent: /contenido|copy|redacc/ },
  { skill: "legal", task: /contrato|legal|lopd|clausula/, agent: /legal|fiscal/ },
  { skill: "tecnico", task: /typecheck|codigo|soul\.test|deploy|\bapi\b|\bpr\b|implement|\bworker|backend|frontend|endpoint|encabezado|interfaz|refactor|pruebas (unitarias|de integracion)|\btests?\b/, agent: /tech|full ?stack|backend|frontend|\bqa\b|dev(?!ops)|arquitect/ },
  { skill: "infra", task: /servidor|infraestructura|docker|\bssh\b|github|repositorio/, agent: /devops|infra|\bsre\b/ }
];

export function skillFor(title: string): string | null {
  const text = fold(title);
  return SKILLS.find((item) => item.task.test(text))?.skill ?? null;
}

export interface DeskAgent {
  id: string;
  slug: string;
  name: string;
  role: string;
}

export function isCoordinatorRole(agent: { slug: string; role: string }): boolean {
  return /\b(?:coordin\w*|consultor\w*|chief|estrateg\w*)\b/.test(fold(`${agent.slug} ${agent.role}`));
}

function pickCoordinator(agents: DeskAgent[]): DeskAgent | undefined {
  const explicit = /\b(?:coordin\w*|consultor\w*|chief)\b/;
  return agents.find((agent) => explicit.test(fold(`${agent.slug} ${agent.role}`)))
    ?? agents.find(isCoordinatorRole);
}

export function agentForSkill(agents: DeskAgent[], skill: string | null): DeskAgent | null {
  if (!skill) return null;
  const rule = SKILLS.find((item) => item.skill === skill);
  if (!rule) return null;
  const specialists = agents.filter((agent) => !isCoordinatorRole(agent));
  return specialists.find((agent) => rule.agent.test(fold(`${agent.slug} ${agent.role} ${agent.name}`))) ?? null;
}

/**
 * Responsable de una tarea nueva: el especialista de la skill; si no hay, el agente que la escribió;
 * si la escribió una persona, el coordinador del proyecto cuando es un agente. Una tarea sin dueño
 * no la retoma nadie.
 */
export function taskOwner(
  specialist: DeskAgent | null,
  author: Principal | null,
  project: { coordinator_type: "human" | "agent"; coordinator_id: string }
): Principal | null {
  if (specialist) return { type: "agent", id: specialist.id };
  if (author?.type === "agent") return author;
  return project.coordinator_type === "agent" ? { type: "agent", id: project.coordinator_id } : null;
}

export interface DeskTaskView {
  id: string;
  title: string;
  status: string;
  skill: string | null;
  sequence: number;
  details: string;
  owner: { type: "human" | "agent"; id: string; name: string } | null;
}

export interface DeskProjectView {
  id: string;
  title: string;
  status: string;
  coordinator: { type: "human" | "agent"; id: string; name: string };
  tasks: DeskTaskView[];
}

export interface DeskView {
  project: DeskProjectView | null;
  tasks: DeskTaskView[];
  projects: DeskProjectView[];
}

interface ProjectRow {
  id: string;
  title: string;
  status: string;
  coordinator_type: "human" | "agent";
  coordinator_id: string;
}

async function nameOf(q: Queryable, principal: Principal): Promise<string> {
  if (principal.type === "agent") {
    const [row] = await q.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [principal.id]);
    return row?.name ?? "Agente";
  }
  const [row] = await q.query<{ name: string }>("SELECT name FROM app_user WHERE id = $1", [principal.id]);
  return row?.name ?? "Alguien";
}

async function roomAgents(q: Queryable, roomId: string): Promise<DeskAgent[]> {
  return q.query<DeskAgent>(
    `SELECT a.id, a.slug, a.name, a.role
       FROM room_membership m
       JOIN agent a ON a.id = m.principal_id AND a.archived_at IS NULL
      WHERE m.room_id = $1 AND m.principal_type = 'agent'
      ORDER BY a.name`,
    [roomId]
  );
}

export async function activeProject(q: Queryable, roomId: string): Promise<ProjectRow | undefined> {
  const [row] = await q.query<ProjectRow>(
    `SELECT id, title, status, coordinator_type, coordinator_id
       FROM desk_project WHERE room_id = $1 AND status = 'activo'
      ORDER BY created_at DESC LIMIT 1`,
    [roomId]
  );
  return row;
}

const PLACEHOLDER_PART = /^(?:lo que falta|que falta|titulo de tu tarea|la parte nueva|parte nueva|descripcion|detalle)$/;

/** El ejemplo del prompt no es una tarea. */
export function isPlaceholderPart(title: string): boolean {
  return PLACEHOLDER_PART.test(fold(title).replace(/[«»"'.]+/g, "").trim());
}

function partLines(text: string): Array<{ title: string; parent: string }> {
  const found: Array<{ title: string; parent: string }> = [];
  for (const line of text.split("\n")) {
    const labeled = line.match(/^\s*(?:\*\*)?parte(?:\*\*)?\s*:\s*(.+)$/i);
    if (!labeled) continue;
    const [title, parent] = labeled[1]!.split("|").map((part) => part.trim());
    if (!title || !parent || title.length < 8 || title.length > 180 || parent.length < 8) continue;
    if (isPlaceholderPart(title)) continue;
    found.push({ title, parent });
  }
  return found;
}

function sameProject(a: string, b: string): boolean {
  const x = taskStem(a);
  const y = taskStem(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const shorter = x.length <= y.length ? x : y;
  const longer = x.length <= y.length ? y : x;
  return shorter.length >= 18 && longer.includes(shorter);
}

/**
 * Un título de proyecto nombra el trabajo. No es una ruta de archivo, ni una frase
 * cortada en dos puntos, ni un pedido escrito entre paréntesis.
 */
export function validProjectTitle(title: string): boolean {
  const text = title.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  if (/^(?:~|\/)/.test(text)) return false;
  if (/^[a-z]:[\\/]/i.test(text)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false;
  if (/(?:^|\s)\.{0,2}\/[^\s/]/.test(text)) return false;
  if (/\/(?:[a-z0-9._-]+\/)+/i.test(text)) return false;
  if (/[:：]\s*$/.test(text)) return false;
  if (/\)\s*$/.test(text)) return false;
  return true;
}

/** «Proyecto: título» o una lista («el proyecto de …») abre una ficha propia en la mesa. */
export function namedProjects(text: string): string[] {
  const found: string[] = [];
  const push = (raw: string) => {
    const title = raw.replace(/\*\*/g, "").replace(/\s+/g, " ").replace(/[.。]+$/, "").trim();
    if (title.length < 12 || title.length > 140) return;
    if (!validProjectTitle(title)) return;
    const folded = fold(title);
    if (/^(la sala|este|ese|el|un|activo|activos|listado|listados|nuevo|nueva)\b/.test(folded)) return;
    if (/[?]/.test(title) || /\bo\s+nos\b/.test(folded)) return;
    const label = title.charAt(0).toUpperCase() + title.slice(1);
    if (found.some((item) => sameProject(item, label))) return;
    found.push(label);
  };
  for (const line of text.split("\n")) {
    const labeled = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?proyecto(?:\*\*)?\s*:\s*(.+)$/i);
    if (labeled) push(labeled[1]!);
  }
  if (/proyectos|por un lado|por el otro|por otro lado/i.test(text)) {
    for (const match of text.matchAll(/proyectos?\s+de\s+([^,.;\n]{12,140})/gi)) push(match[1]!);
  }
  return found;
}

function junkTitle(title: string): boolean {
  if (!validProjectTitle(title)) return true;
  return /[?]/.test(title) || /\bo\s+nos\b/.test(fold(title));
}

function titleTokens(title: string): Set<string> {
  const stop = new Set(["para", "los", "las", "del", "una", "con", "por", "que", "este", "esta"]);
  return new Set(taskStem(title).split(/\s+/).filter((word) => word.length > 2 && !stop.has(word)));
}

export function nearDuplicate(a: string, b: string): boolean {
  if (sameProject(a, b)) return true;
  const left = titleTokens(a);
  const right = titleTokens(b);
  if (left.size < 3 || right.size < 3) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared) >= 0.6;
}

/** «Borremos este proyecto» o «borremos el proyecto de videos». Solo lo dice una persona. */
export function projectRemoval(text: string): "active" | string | null {
  const line = fold(text).replace(/\s+/g, " ").trim();
  if (line.length > 180 || !/\bproyecto\b/.test(line)) return null;
  if (!/\b(borr\w*|elimin\w*|saqu\w*|sacar|sacalo|cerremos)\b/.test(line)) return null;
  if (/\beste\s+proyecto\b/.test(line)) return "active";
  const named = line.match(/\bproyecto\s+(?:de\s+)?(?!este\b|activo\b)([a-z0-9][a-z0-9 ]{2,80})/);
  if (!named) return "active";
  const query = named[1]!.split(/\bde la\b/)[0]!.trim();
  return query || "active";
}

async function applyStoredRemovals(q: Queryable, roomId: string): Promise<void> {
  const messages = await q.query<{ id: string; text: string }>(
    `SELECT m.id, m.text FROM message m
      WHERE m.room_id = $1 AND m.author_type = 'human'
        AND position('proyecto' in lower(m.text)) > 0
        AND NOT EXISTS (SELECT 1 FROM desk_message_effect e WHERE e.message_id = m.id)
      ORDER BY m.seq DESC LIMIT 30`,
    [roomId]
  );
  for (const message of messages.reverse()) {
    const removal = projectRemoval(message.text);
    if (removal) await removeByIntent(q, roomId, removal);
    await q.query(
      "INSERT INTO desk_message_effect (message_id, effect) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [message.id, removal ? "remove" : "none"]
    );
  }
}

async function promoteIfEmpty(q: Queryable, roomId: string): Promise<void> {
  const [active] = await q.query<{ id: string }>(
    "SELECT id FROM desk_project WHERE room_id = $1 AND status = 'activo' LIMIT 1",
    [roomId]
  );
  if (active) return;
  await q.query(
    `UPDATE desk_project SET status = 'activo'
      WHERE id = (
        SELECT id FROM desk_project
         WHERE room_id = $1 AND status <> 'listo' AND status <> 'archivado'
         ORDER BY created_at DESC LIMIT 1
      )`,
    [roomId]
  );
}

async function archiveIds(q: Queryable, ids: string[]): Promise<void> {
  for (const id of ids) await q.query("UPDATE desk_project SET status = 'archivado' WHERE id = $1 AND status <> 'archivado'", [id]);
}

async function repairDeskProjects(q: Queryable, roomId: string): Promise<void> {
  const rows = await q.query<ProjectRow>(
    "SELECT id, title, status, coordinator_type, coordinator_id FROM desk_project WHERE room_id = $1 ORDER BY created_at",
    [roomId]
  );
  await archiveIds(q, rows.filter((row) => junkTitle(row.title)).map((row) => row.id));
  const left = rows.filter((row) => !junkTitle(row.title));
  const drop = new Set<string>();
  for (let i = 0; i < left.length; i += 1) {
    if (drop.has(left[i]!.id)) continue;
    for (let j = i + 1; j < left.length; j += 1) {
      if (drop.has(left[j]!.id) || !nearDuplicate(left[i]!.title, left[j]!.title)) continue;
      const first = left[i]!;
      const second = left[j]!;
      const loser = first.status === "activo" && second.status !== "activo"
        ? second
        : second.status === "activo" && first.status !== "activo"
          ? first
          : first.title.length >= second.title.length ? second : first;
      drop.add(loser.id);
    }
  }
  await archiveIds(q, [...drop]);
  await promoteIfEmpty(q, roomId);
}

async function removeByIntent(q: Queryable, roomId: string, removal: "active" | string): Promise<boolean> {
  const rows = await q.query<ProjectRow>(
    "SELECT id, title, status, coordinator_type, coordinator_id FROM desk_project WHERE room_id = $1",
    [roomId]
  );
  const targets = removal === "active"
    ? rows.filter((row) => row.status === "activo")
    : rows.filter((row) => fold(row.title).includes(removal) || nearDuplicate(row.title, removal));
  if (!targets.length) return false;
  await archiveIds(q, targets.map((row) => row.id));
  await promoteIfEmpty(q, roomId);
  return true;
}

function linesOf(text: string): Array<{ task: string; projectTitle?: string }> {
  const found: Array<{ task: string; projectTitle?: string }> = [];
  let projectTitle: string | undefined;
  for (const line of text.split("\n")) {
    const project = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?proyecto(?:\*\*)?\s*:\s*(.+)$/i);
    if (project?.[1]) {
      projectTitle = project[1].replace(/\*\*/g, "").trim();
      continue;
    }
    const labeled = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?tarea(?:\*\*)?\s*:\s*(.+)$/i);
    if (!labeled) continue;
    const title = labeled[1]!.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
    if (title.length >= 8 && title.length <= 220) found.push({ task: title, projectTitle });
  }
  return found;
}

async function findSimilarTask(q: Queryable, projectId: string, title: string, excludeId?: string) {
  const rows = await q.query<{
    id: string; title: string; stem: string; owner_type: "human" | "agent" | null; owner_id: string | null; status: string;
  }>("SELECT id, title, stem, owner_type, owner_id, status FROM desk_task WHERE project_id = $1", [projectId]);
  const stem = taskStem(title);
  return rows.find((row) => row.id !== excludeId && (row.stem === stem || nearDuplicate(row.title, title))) ?? null;
}

async function ensureProject(q: Queryable, input: {
  orgId: string;
  roomId: string;
  title: string;
  author: Principal;
  agents: DeskAgent[];
  deploying: boolean;
}): Promise<ProjectRow> {
  const current = await activeProject(q, input.roomId);
  if (current) return current;
  const coordinatorAgent = pickCoordinator(input.agents);
  const coordinator: Principal = coordinatorAgent
    ? { type: "agent", id: coordinatorAgent.id }
    : input.author.type === "agent"
      ? input.author
      : input.agents[0]
        ? { type: "agent", id: input.agents[0].id }
        : input.author;
  const id = newId();
  const [row] = await q.query<ProjectRow>(
    `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, title, status, coordinator_type, coordinator_id`,
    [id, input.orgId, input.roomId, input.title.slice(0, 120), coordinator.type, coordinator.id]
  );
  return row!;
}

async function ensureNamedProject(q: Queryable, input: {
  orgId: string;
  roomId: string;
  title: string;
  agents: DeskAgent[];
}): Promise<ProjectRow | null> {
  if (!validProjectTitle(input.title)) return null;
  const title = input.title.slice(0, 120);
  const rows = await q.query<ProjectRow>(
    `SELECT id, title, status, coordinator_type, coordinator_id FROM desk_project WHERE room_id = $1`,
    [input.roomId]
  );
  const existing = rows.find((row) => sameProject(row.title, title));
  if (existing) return existing;
  const coordinator = pickCoordinator(input.agents) ?? input.agents[0];
  if (!coordinator) return null;
  const id = newId();
  const [row] = await q.query<ProjectRow>(
    `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
     VALUES ($1, $2, $3, $4, 'agent', $5, $6)
     RETURNING id, title, status, coordinator_type, coordinator_id`,
    [id, input.orgId, input.roomId, title, coordinator.id, rows.some((item) => item.status === "activo") ? "espera" : "activo"]
  );
  return row ?? null;
}

async function backfillNamedProjects(q: Queryable, orgId: string, roomId: string): Promise<void> {
  const agents = await roomAgents(q, roomId);
  if (!agents.length) return;
  const messages = await q.query<{ text: string }>(
    `SELECT text FROM message
      WHERE room_id = $1 AND position('proyecto' in lower(text)) > 0
      ORDER BY seq DESC LIMIT 30`,
    [roomId]
  );
  for (const message of messages.reverse()) {
    for (const title of namedProjects(message.text)) {
      await ensureNamedProject(q, { orgId, roomId, title, agents });
    }
  }
}

async function nextSequence(q: Queryable, projectId: string, owner: Principal | null): Promise<number> {
  if (!owner) return 0;
  const [row] = await q.query<{ n: number }>(
    `SELECT COALESCE(MAX(sequence), 0)::int AS n FROM desk_task
      WHERE project_id = $1 AND owner_type = $2 AND owner_id = $3`,
    [projectId, owner.type, owner.id]
  );
  return (row?.n ?? 0) + 1;
}

/** Sincroniza el mensaje con el proyecto. El dueño, una vez puesto, no se mueve. */
export async function syncDeskMessage(q: Queryable, input: {
  orgId: string;
  roomId: string;
  author: Principal;
  text: string;
  announce?: boolean;
  humanCanWrite?: boolean;
}): Promise<DeskView | null> {
  const agents = await roomAgents(q, input.roomId);
  if (input.author.type === "human" && projectRemoval(input.text)) return deskSnapshot(q, input.orgId, input.roomId);
  if (input.author.type === "human" && input.humanCanWrite && asksToCompleteTask(input.text)) {
    const project = await activeProject(q, input.roomId);
    if (project) {
      const inProgress = await q.query<{ id: string }>(
        "SELECT id FROM desk_task WHERE project_id = $1 AND status IN ('en curso', 'en revision') ORDER BY sequence, created_at",
        [project.id]
      );
      const targets = inProgress.length
        ? inProgress
        : await q.query<{ id: string }>(
          "SELECT id FROM desk_task WHERE project_id = $1 AND status = 'pendiente' ORDER BY sequence, created_at LIMIT 1",
          [project.id]
        );
      for (const task of targets) {
        await q.query("UPDATE desk_task SET status = 'listo' WHERE id = $1", [task.id]);
      }
      if (targets.length) return deskSnapshot(q, input.orgId, input.roomId);
    }
  }
  const named = namedProjects(input.text);
  const opened: ProjectRow[] = [];
  for (const title of named) {
    const created = await ensureNamedProject(q, { orgId: input.orgId, roomId: input.roomId, title, agents });
    if (created) opened.push(created);
  }
  const commitment = input.author.type === "human" ? humanCommitment(input.text) : null;
  const tasks = linesOf(input.text);
  const parts = partLines(input.text);
  const blockedTitle = input.author.type === "agent"
    ? input.text.match(/^\s*Avance:\s*tarea\s+«([^»\n]+)»\s*[-—–]\s*bloquead[ao]\b/im)?.[1] : undefined;
  const updated = blockedTitle ? await q.query(
    `UPDATE desk_task t SET status = 'bloqueado'
       FROM desk_project p WHERE p.id = t.project_id AND p.status = 'activo'
        AND p.org_id = $1 AND t.room_id = $2 AND t.owner_type = 'agent' AND t.owner_id = $3
        AND t.stem = $4 AND t.status IN ('pendiente', 'en curso', 'en revision') RETURNING t.id`,
    [input.orgId, input.roomId, input.author.id, taskStem(blockedTitle)]
  ) : [];
  if (!commitment && !tasks.length && !parts.length) return opened.length || updated.length ? deskSnapshot(q, input.orgId, input.roomId) : null;

  if (commitment) {
    const project = await ensureProject(q, {
      orgId: input.orgId, roomId: input.roomId, title: "Proyecto de la sala", author: input.author, agents, deploying: false
    });
    const stem = taskStem(commitment);
    const [existing] = await q.query<{ id: string }>("SELECT id FROM desk_task WHERE project_id = $1 AND stem = $2", [project.id, stem]);
    if (!existing) {
      const sequence = await nextSequence(q, project.id, input.author);
      await q.query(
        `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, skill, owner_type, owner_id, sequence)
         VALUES ($1, $2, $3, $4, $5, 'pendiente', $6, $7, $8, $9)`,
        [newId(), project.id, input.roomId, commitment, stem, skillFor(commitment), input.author.type, input.author.id, sequence]
      );
      if (input.announce !== false && !(project.coordinator_type === input.author.type && project.coordinator_id === input.author.id)) {
        const speaker = await nameOf(q, input.author);
        const note = `Anoté la tarea «${commitment}» a nombre de ${speaker}. Queda a su cargo hasta que esté en verde.`;
        const [row] = await q.query<{ id: string; seq: string; created_at: Date }>(
          `INSERT INTO message (id, room_id, author_type, author_id, text, attachments, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, $6)
           ON CONFLICT (room_id, idempotency_key) DO NOTHING
           RETURNING id, seq, created_at`,
          [newId(), input.roomId, project.coordinator_type, project.coordinator_id, note,
            `desk-claim:${project.id}:${stem}`.slice(0, 200)]
        );
        if (row) {
          await emit(q, {
            orgId: input.orgId,
            roomId: input.roomId,
            type: MessageEvents.created,
            actor: { type: project.coordinator_type, id: project.coordinator_id },
            payload: {
              message: {
                id: row.id,
                seq: String(row.seq),
                roomId: input.roomId,
                author: { type: project.coordinator_type, id: project.coordinator_id },
                text: note,
                replyTo: null,
                attachments: [],
                artifactRevisionId: null,
                createdAt: new Date(row.created_at).toISOString()
              }
            }
          });
        }
      }
    }
    return deskSnapshot(q, input.orgId, input.roomId);
  }

  const unscoped = tasks.filter(task => !task.projectTitle);
  const defaultProject = unscoped.length
    ? opened.length === 1
      ? opened[0]
      : await ensureProject(q, {
      orgId: input.orgId,
      roomId: input.roomId,
      title: unscoped[0]!.task.replace(/\s+[-—–]\s+(pendiente|en curso|listo|hecho|bloqueado|bloqueada)\b.*$/i, "").slice(0, 80),
      author: input.author,
      agents,
      deploying: unscoped.length >= 2 && input.author.type === "agent"
    })
    : undefined;

  for (const { task: raw, projectTitle } of tasks) {
    const project = projectTitle ? opened.find(row => sameProject(row.title, projectTitle)) : defaultProject;
    if (!project || project.status === "archivado") continue;
    const stem = taskStem(raw);
    const status = taskStatus(raw);
    const title = raw.replace(/\s+[-—–]\s+(pendiente|en curso|en revision|listo|hecho|bloqueado|bloqueada)\b.*$/i, "").trim();
    const existing = await findSimilarTask(q, project.id, title);
    if (!existing) {
      const skill = skillFor(title);
      const owner = taskOwner(agentForSkill(agents, skill), input.author, project);
      const sequence = await nextSequence(q, project.id, owner);
      await q.query(
        `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, skill, owner_type, owner_id, sequence)
         VALUES ($1, $2, $3, $4, $5, 'pendiente', $6, $7, $8, $9)`,
        [newId(), project.id, input.roomId, title, stem, skill, owner?.type ?? null, owner?.id ?? null, sequence]
      );
      continue;
    }
    const sameOwner = existing.owner_type === input.author.type && existing.owner_id === input.author.id;
    const isCoordinator = project.coordinator_type === input.author.type && project.coordinator_id === input.author.id;
    const humanWriter = input.author.type === "human" && input.humanCanWrite === true;
    if (!sameOwner && !isCoordinator && !humanWriter) continue;
    if (existing.status === "listo" && status !== "listo") continue;
    const kept = status === "listo" && surveyTaskTitle(title) && !serverReadEvidence(input.text) ? existing.status : status;
    if (kept === "listo") {
      const [openChild] = await q.query(
        "SELECT 1 FROM desk_task WHERE parent_id = $1 AND status <> 'listo' LIMIT 1",
        [existing.id]
      );
      if (openChild) continue;
    }
    await q.query("UPDATE desk_task SET status = $2, title = $3 WHERE id = $1", [existing.id, kept, title]);
  }

  for (const part of parts) {
    const project = await activeProject(q, input.roomId);
    if (!project) break;
    const parentStem = taskStem(part.parent);
    const [parent] = await q.query<{ id: string }>(
      "SELECT id FROM desk_task WHERE project_id = $1 AND (stem = $2 OR position($2 in stem) > 0) ORDER BY length(stem) LIMIT 1",
      [project.id, parentStem]
    );
    if (!parent) continue;
    const stem = taskStem(part.title);
    const [existing] = await q.query("SELECT 1 FROM desk_task WHERE project_id = $1 AND stem = $2", [project.id, stem]);
    if (existing) continue;
    const skill = skillFor(part.title);
    const owner = taskOwner(agentForSkill(agents, skill), input.author, project);
    const sequence = await nextSequence(q, project.id, owner);
    await q.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, skill, owner_type, owner_id, sequence, parent_id)
       VALUES ($1, $2, $3, $4, $5, 'pendiente', $6, $7, $8, $9, $10)`,
      [newId(), project.id, input.roomId, part.title, stem, skill, owner?.type ?? null, owner?.id ?? null, sequence, parent.id]
    );
  }
  return deskSnapshot(q, input.orgId, input.roomId);
}

export async function backfillDesk(q: Queryable, orgId: string, roomId: string): Promise<void> {
  if (await activeProject(q, roomId)) return;
  const messages = await q.query<{ author_type: "human" | "agent"; author_id: string; text: string }>(
    `SELECT author_type, author_id, text FROM message
      WHERE room_id = $1 AND position('Tarea:' in text) > 0
      ORDER BY seq ASC LIMIT 40`,
    [roomId]
  );
  for (const message of messages) {
    await syncDeskMessage(q, { orgId, roomId, author: { type: message.author_type, id: message.author_id }, text: message.text, announce: false });
  }
}

async function repairCoordinator(q: Queryable, roomId: string, project: ProjectRow): Promise<ProjectRow> {
  if (project.coordinator_type !== "agent") return project;
  const agents = await roomAgents(q, roomId);
  const current = agents.find((agent) => agent.id === project.coordinator_id);
  const better = pickCoordinator(agents);
  if (!better || !current || isCoordinatorRole(current) || better.id === current.id) return project;
  await q.query("UPDATE desk_project SET coordinator_type = 'agent', coordinator_id = $2 WHERE id = $1", [project.id, better.id]);
  return { ...project, coordinator_type: "agent", coordinator_id: better.id };
}

export async function deskSnapshot(q: Queryable, orgId: string, roomId: string): Promise<DeskView> {
  await backfillDesk(q, orgId, roomId);
  await backfillNamedProjects(q, orgId, roomId);
  await applyStoredRemovals(q, roomId);
  await repairDeskProjects(q, roomId);
  const stray = await q.query<{ id: string; title: string }>("SELECT id, title FROM desk_task WHERE room_id = $1", [roomId]);
  for (const task of stray) {
    if (isPlaceholderPart(task.title)) await q.query("DELETE FROM desk_task WHERE id = $1", [task.id]);
  }
  const rows = await q.query<ProjectRow>(
    `SELECT id, title, status, coordinator_type, coordinator_id
       FROM desk_project WHERE room_id = $1 AND status <> 'archivado'
      ORDER BY CASE status WHEN 'activo' THEN 0 WHEN 'espera' THEN 1 ELSE 2 END, created_at DESC`,
    [roomId]
  );
  if (!rows.length) return { project: null, tasks: [], projects: [] };
  const activeRow = rows.find((row) => row.status === "activo");
  const repaired = activeRow ? await repairCoordinator(q, roomId, activeRow) : undefined;
  const tasks = await q.query<{
    project_id: string; id: string; title: string; status: string; skill: string | null; sequence: number; details: string;
    owner_type: "human" | "agent" | null; owner_id: string | null;
  }>(
    `SELECT project_id, id, title, status, skill, sequence, details, owner_type, owner_id
       FROM desk_task WHERE room_id = $1
      ORDER BY CASE status WHEN 'bloqueado' THEN 0 WHEN 'en curso' THEN 1 WHEN 'en revision' THEN 2 WHEN 'pendiente' THEN 3 ELSE 4 END, sequence, created_at`,
    [roomId]
  );
  const names = new Map<string, string>();
  const person = async (type: "human" | "agent", id: string) => {
    const key = `${type}:${id}`;
    const cached = names.get(key);
    if (cached) return cached;
    const value = await nameOf(q, { type, id });
    names.set(key, value);
    return value;
  };
  const projects: DeskProjectView[] = [];
  for (const row of rows) {
    const source = repaired && repaired.id === row.id ? repaired : row;
    const coordinator = {
      type: source.coordinator_type,
      id: source.coordinator_id,
      name: await person(source.coordinator_type, source.coordinator_id)
    };
    const view: DeskTaskView[] = [];
    for (const task of tasks.filter((item) => item.project_id === source.id)) {
      const owner = task.owner_type && task.owner_id
        ? { type: task.owner_type, id: task.owner_id, name: await person(task.owner_type, task.owner_id) }
        : null;
      view.push({ id: task.id, title: task.title, status: task.status, skill: task.skill, sequence: task.sequence, details: task.details || "", owner });
    }
    projects.push({ id: source.id, title: source.title, status: source.status, coordinator, tasks: view });
  }
  const project = projects.find((item) => item.status === "activo") ?? null;
  return { project, tasks: project?.tasks ?? [], projects };
}

/** Deja un proyecto arriba de la mesa. Los otros activos pasan a espera, no a listo. */
export async function activateDeskProject(q: Queryable, actor: Actor, roomId: string, projectId: string): Promise<DeskView> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const [found] = await q.query<{ id: string }>("SELECT id FROM desk_project WHERE id = $1 AND room_id = $2", [projectId, room.id]);
  if (!found) throw notFound("No encontramos ese proyecto.");
  await q.query(
    "UPDATE desk_project SET status = 'espera' WHERE room_id = $1 AND status = 'activo' AND id <> $2",
    [room.id, projectId]
  );
  await q.query("UPDATE desk_project SET status = 'activo' WHERE id = $1 AND room_id = $2", [projectId, room.id]);
  return deskSnapshot(q, actor.orgId, room.id);
}

/** Saca un proyecto de la mesa. Si era el activo, sube el siguiente. */
export async function removeDeskProject(q: Queryable, actor: Actor, roomId: string, projectId: string): Promise<DeskView> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const [found] = await q.query<{ id: string }>("SELECT id FROM desk_project WHERE id = $1 AND room_id = $2", [projectId, room.id]);
  if (!found) throw notFound("No encontramos ese proyecto.");
  await q.query("UPDATE desk_project SET status = 'archivado' WHERE id = $1 AND room_id = $2", [projectId, room.id]);
  await promoteIfEmpty(q, room.id);
  return publishDesk(q, actor, room.id);
}

export async function publishDesk(q: Queryable, actor: Actor, roomId: string): Promise<DeskView> {
  const desk = await deskSnapshot(q, actor.orgId, roomId);
  await emit(q, { orgId: actor.orgId, roomId, type: "desk.updated", payload: { desk }, actor: actor.principal });
  return desk;
}

const TASK_STATUSES = new Set(["pendiente", "en curso", "en revision", "bloqueado", "listo"]);

export async function renameDeskProject(q: Queryable, actor: Actor, roomId: string, projectId: string, title: string): Promise<DeskView> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const clean = title.trim().replace(/\s+/g, " ").slice(0, 120);
  if (clean.length < 3) throw badRequest("title", "El título es demasiado corto.");
  const [found] = await q.query<{ id: string }>("UPDATE desk_project SET title = $3 WHERE id = $1 AND room_id = $2 RETURNING id", [projectId, room.id, clean]);
  if (!found) throw notFound("No encontramos ese proyecto.");
  return publishDesk(q, actor, room.id);
}

export async function addDeskTask(q: Queryable, actor: Actor, roomId: string, projectId: string, title: string): Promise<DeskView> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const clean = title.trim().replace(/\s+/g, " ").slice(0, 220);
  if (clean.length < 3) throw badRequest("title", "La tarea es demasiado corta.");
  const [project] = await q.query<ProjectRow>(
    "SELECT id, title, status, coordinator_type, coordinator_id FROM desk_project WHERE id = $1 AND room_id = $2",
    [projectId, room.id]
  );
  if (!project) throw notFound("No encontramos ese proyecto.");
  const stem = taskStem(clean);
  const dup = await findSimilarTask(q, projectId, clean);
  if (dup) throw conflict("task_exists", "Ya hay una tarea con ese nombre o equivalente.");
  const skill = skillFor(clean);
  const owner = taskOwner(agentForSkill(await roomAgents(q, room.id), skill), actor.principal, project);
  const sequence = await nextSequence(q, projectId, owner);
  await q.query(
    `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, skill, owner_type, owner_id, sequence)
     VALUES ($1, $2, $3, $4, $5, 'pendiente', $6, $7, $8, $9)`,
    [newId(), projectId, room.id, clean, stem, skill, owner?.type ?? null, owner?.id ?? null, sequence]
  );
  return publishDesk(q, actor, room.id);
}

export async function editDeskTask(q: Queryable, actor: Actor, roomId: string, taskId: string, patch: {
  title?: string;
  status?: string;
  owner?: { type: "human" | "agent"; id: string } | null;
  details?: string;
}): Promise<DeskView> {
  const { room } = await requireRoomAccess(q, actor, roomId, "write");
  const [task] = await q.query<{ id: string; project_id: string }>(
    "SELECT id, project_id FROM desk_task WHERE id = $1 AND room_id = $2",
    [taskId, room.id]
  );
  if (!task) throw notFound("No encontramos esa tarea.");
  if (patch.title != null) {
    const clean = patch.title.trim().replace(/\s+/g, " ").slice(0, 220);
    if (clean.length < 3) throw badRequest("title", "La tarea es demasiado corta.");
    const stem = taskStem(clean);
    const dup = await findSimilarTask(q, task.project_id, clean, task.id);
    if (dup) throw conflict("task_exists", "Ya hay una tarea con ese nombre o equivalente.");
    await q.query("UPDATE desk_task SET title = $2, stem = $3 WHERE id = $1", [task.id, clean, stem]);
  }
  if (patch.details != null) {
    await q.query("UPDATE desk_task SET details = $2 WHERE id = $1", [task.id, patch.details.replace(/\r\n/g, "\n").slice(0, 8000)]);
  }
  if (patch.status != null) {
    if (!TASK_STATUSES.has(patch.status)) throw badRequest("status", "Ese estado no existe.");
    await q.query("UPDATE desk_task SET status = $2 WHERE id = $1", [task.id, patch.status]);
  }
  if (patch.owner !== undefined) {
    if (patch.owner) {
      const [member] = await q.query(
        "SELECT 1 FROM room_membership WHERE room_id = $1 AND principal_type = $2 AND principal_id = $3",
        [room.id, patch.owner.type, patch.owner.id]
      );
      if (!member) throw badRequest("owner", "Esa persona no está en la sala.");
      await q.query("UPDATE desk_task SET owner_type = $2, owner_id = $3 WHERE id = $1", [task.id, patch.owner.type, patch.owner.id]);
    } else {
      await q.query("UPDATE desk_task SET owner_type = NULL, owner_id = NULL WHERE id = $1", [task.id]);
    }
  }
  return publishDesk(q, actor, room.id);
}

/** La tarea abierta más vieja de cada dueño agente, dentro del proyecto activo. */
export async function agentWakes(q: Queryable, roomId: string): Promise<Array<{ agentId: string; title: string }>> {
  // Una tarea sin dueño despierta al coordinador del proyecto si es un agente: si no, nadie la retoma.
  const rows = await q.query<{ owner_id: string; title: string }>(
    `SELECT DISTINCT ON (owner_id) owner_id, title
       FROM (
         SELECT CASE WHEN t.owner_type = 'agent' THEN t.owner_id ELSE p.coordinator_id END AS owner_id,
                t.title, t.sequence, t.created_at
           FROM desk_task t
           JOIN desk_project p ON p.id = t.project_id AND p.status = 'activo'
          WHERE t.room_id = $1 AND t.status IN ('pendiente', 'en curso')
            AND (t.owner_type = 'agent' OR (t.owner_type IS NULL AND p.coordinator_type = 'agent'))
       ) open_task
      ORDER BY owner_id, sequence, created_at
      LIMIT 4`,
    [roomId]
  );
  return rows.map((row) => ({ agentId: row.owner_id, title: row.title }));
}

export interface ActiveTask {
  id: string;
  title: string;
  status: string;
  project_id: string;
  room_id: string;
  idle_turns: number;
  updated_at: Date;
}

/**
 * La tarea que el agente tiene entre manos: la misma que lo despierta (la primera abierta que
 * es suya, o sin dueño en un proyecto que coordina). «en revision» ya no es suya: la mira una persona.
 */
export async function activeTaskOf(q: Queryable, roomId: string, agentId: string): Promise<ActiveTask | null> {
  const [row] = await q.query<ActiveTask>(
    `SELECT t.id, t.title, t.status, t.project_id, t.room_id, t.idle_turns, t.updated_at
       FROM desk_task t
       JOIN desk_project p ON p.id = t.project_id AND p.status = 'activo'
      WHERE t.room_id = $1 AND t.status IN ('pendiente', 'en curso')
        AND ((t.owner_type = 'agent' AND t.owner_id = $2)
          OR (t.owner_type IS NULL AND p.coordinator_type = 'agent' AND p.coordinator_id = $2))
      ORDER BY (t.owner_type = 'agent') DESC, t.sequence, t.created_at
      LIMIT 1`,
    [roomId, agentId]
  );
  return row ?? null;
}

/** Frena una tarea con un motivo; el aviso que la acompaña es el que la destraba. */
export async function blockTask(q: Queryable, taskId: string, kind: string, reason: string): Promise<boolean> {
  const rows = await q.query(
    `UPDATE desk_task SET status = 'bloqueado', block_kind = $2, block_reason = $3
      WHERE id = $1 AND status <> 'listo' RETURNING id`,
    [taskId, kind, reason.slice(0, 600)]
  );
  return rows.length > 0;
}
