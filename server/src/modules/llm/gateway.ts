import { getModelProvider, rulesProvider, type ModelProvider } from "../agents/models/index.ts";
import type { ModelRequest, RulesHints } from "../agents/models/types.ts";
import { Pseudonymizer } from "../agents/pii.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { adapterFor, streamChat } from "./adapters/index.ts";
import { connectionInventory } from "./availability.ts";
import { costUsd, guessModel } from "./catalog.ts";
import { connectionReady, listProviderRows, orgConnections } from "./connections.ts";
import { LlmError } from "./errors.ts";
import { askPybot } from "./pybot.ts";
import { acceptOfflineReply, latestUserText, offlineReplyAllowed, pybotBrief } from "../agents/turn-input.ts";
import { getKind } from "./kinds.ts";
import { findModel, orgCatalog, type OrgModel } from "./registry.ts";
import { loadRouting, type RoutingConfig, type TaskType } from "./routing.ts";
import { budgetState, recordUsage, type BudgetState } from "./usage.ts";
import {
  emptyUsage, hasImages, textOf,
  type ChatMessage, type ChatRequest, type ChatResponse, type Connection, type DiscoveredModel, type EmbedResponse, type Locality
} from "./types.ts";

export type Candidate =
  | { type: "conn"; ref: string; conn: Connection; model: string; info: OrgModel; free: boolean }
  | { type: "legacy"; ref: string; provider: ModelProvider; model: string; free: boolean };

type ConnectedCandidate = Extract<Candidate, { type: "conn" }>;
type ModelNeeds = { tools: boolean; vision: boolean; json: boolean; localOnly: boolean; budget: BudgetState | null };

export interface Skipped {
  ref: string;
  reason: "unknown" | "unavailable" | "disabled" | "no_credentials" | "residency" | "capability" | "budget";
}

export interface Attempt {
  ref: string;
  providerId: string;
  model: string;
  ok: boolean;
  errorKind?: string;
  latencyMs: number;
}

export interface ProviderInfo {
  id: string;
  kind: string;
  name: string;
  locality: Locality | "in_process";
}

export interface CompleteResult {
  response: ChatResponse;
  provider: ProviderInfo;
  model: string;
  ref: string;
  /** Pedido original cuando no se usó la primera opción de la cadena. */
  fallbackFrom: string | null;
  fallbackIndex: number;
  pseudonymized: boolean;
  attempts: Attempt[];
  skipped: Skipped[];
  budget: { soft: number; hard: boolean };
}

export interface CallScope {
  orgId: string;
  roomId?: string | null;
  agentId?: string | null;
  jobId?: string | null;
  taskType?: TaskType | null;
  /** Atribución opcional de Roomy. Cada llamada sigue siendo una sola fila de uso. */
  roomyOwnerUserId?: string | null;
  roomyTurnId?: string | null;
  roomyActionId?: string | null;
  roomyPurpose?: string | null;
}

export interface CompleteInput extends CallScope {
  /** Cadena ya expandida (primaria + fallbacks); ver routing.selectChain. */
  refs: string[];
  /** Conserva el modelo que respondió en el turno previo del mismo trabajo. */
  preferredRef?: string;
  request: Omit<ChatRequest, "model">;
  /** Datos estructurados para el proveedor "rules". */
  hints?: RulesHints;
  /** Compartido entre turnos para que los tokens ⟦...⟧ sean estables. */
  pseudonymizer?: Pseudonymizer;
  /** Fuerza seudonimizar también en local/self_hosted (p. ej. salas con residencia estricta). */
  forcePseudonymization?: boolean;
  /** Recibe el texto visible acumulado (con la PII restaurada) mientras el modelo escribe. */
  onDelta?: (update: { text: string; delta: string }) => void | Promise<void>;
  /** Respuesta provisional (p. ej. Pybot) si el primer modelo tarda más de 10 s sin emitir tokens. */
  onProvisional?: (update: { text: string; provider: string }) => void | Promise<void>;
  onFallback?: () => Promise<void>;
  streamThrottleMs?: number;
  routing?: RoutingConfig;
}

interface Resolution {
  env: Runtime["env"];
  conns: Connection[];
  catalog: OrgModel[];
  routing: RoutingConfig;
}

async function resolution(runtime: Runtime, orgId: string, routing?: RoutingConfig): Promise<Resolution> {
  const [conns, rows, loaded] = [await orgConnections(runtime, orgId), await listProviderRows(runtime.db, orgId), routing ?? (await loadRouting(runtime.db, orgId)).config];
  const discovered = rows.filter((row) => row.discovered_models?.length).map((row) => ({ kind: row.kind, models: row.discovered_models as DiscoveredModel[] }));
  return { env: runtime.env, conns, catalog: await orgCatalog(runtime.db, orgId, discovered), routing: loaded };
}

function findConnection(conns: Connection[], key: string): Connection | undefined {
  const lower = key.toLowerCase();
  return conns.find((conn) => conn.id === key) ?? conns.find((conn) => conn.name.toLowerCase() === lower);
}

/** Primera conexión utilizable de un tipo: propias primero, luego la de entorno. */
const byKind = (conns: Connection[], kind: string) =>
  conns.find((conn) => conn.kind === kind && conn.source === "db" && connectionReady(conn)) ?? conns.find((conn) => conn.kind === kind);

/**
 * "rules" | "<proveedor en proceso>[:modelo]" | "<conexión>/<modelo>" | "<tipo>/<modelo>" | "<tipo>[:modelo]".
 * La conexión puede ser el id, el nombre o env:<tipo>.
 */
export function resolveRef(ref: string, res: Resolution): Candidate | Skipped {
  const trimmed = ref.trim();
  const [head, ...tail] = trimmed.split(":");
  const legacy = getModelProvider(head!);
  if (legacy && !trimmed.includes("/")) {
    return { type: "legacy", ref: trimmed, provider: legacy, model: tail.join(":") || legacy.defaultModel(res.env) || legacy.id, free: !legacy.external };
  }
  let conn: Connection | undefined;
  let model = "";
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const key = trimmed.slice(0, slash);
    model = trimmed.slice(slash + 1);
    conn = findConnection(res.conns, key) ?? (getKind(key) ? byKind(res.conns, key) : undefined);
    if (!conn && getKind(key)) return { ref: trimmed, reason: "unavailable" };
  } else {
    conn = findConnection(res.conns, trimmed);
    if (!conn && getKind(head!)) {
      conn = byKind(res.conns, head!);
      model = tail.join(":");
      if (!conn) return { ref: trimmed, reason: "unavailable" };
    }
  }
  if (!conn) return { ref: trimmed, reason: "unknown" };
  model ||= conn.defaults.model ?? getKind(conn.kind)?.defaultModel ?? "";
  if (!model) return { ref: trimmed, reason: "unknown" };
  const info = findModel(res.catalog, conn.kind, model);
  const free = conn.locality !== "cloud" || (info.pricing.input === 0 && info.pricing.output === 0);
  return { type: "conn", ref: trimmed, conn, model, info, free };
}

const isSkipped = (value: Candidate | Skipped): value is Skipped => "reason" in value;

function connectionRestriction(conn: Connection, needs: ModelNeeds): Skipped["reason"] | undefined {
  if (!conn.enabled) return "disabled";
  if (!connectionReady(conn)) return "no_credentials";
  if (needs.localOnly && conn.locality === "cloud") return "residency";
}

export function filterCandidates(
  refs: string[], res: Resolution, needs: ModelNeeds
): { candidates: Candidate[]; skipped: Skipped[] } {
  const candidates: Candidate[] = [];
  const skipped: Skipped[] = [];
  for (const ref of refs) {
    const resolved = resolveRef(ref, res);
    if (isSkipped(resolved)) {
      skipped.push(resolved);
      continue;
    }
    const skip = (reason: Skipped["reason"]) => skipped.push({ ref, reason });
    if (resolved.type === "conn") {
      const { conn, info } = resolved;
      const restriction = connectionRestriction(conn, needs);
      if (restriction) { skip(restriction); continue; }
      if (!info.enabled) { skip("disabled"); continue; }
      if ((needs.tools && !info.capabilities.tools) || (needs.vision && !info.capabilities.vision) || info.type === "embedding") { skip("capability"); continue; }
    } else {
      if (!resolved.provider.available(res.env)) { skip("unavailable"); continue; }
      if (needs.localOnly && resolved.provider.external) { skip("residency"); continue; }
    }
    if (needs.budget?.hard && !resolved.free) { skip("budget"); continue; }
    candidates.push(resolved);
  }
  return { candidates, skipped };
}

function modelFit(info: OrgModel, task: TaskType, preferred: boolean): number {
  const context = Math.log2(Math.max(4_096, info.contextWindow ?? 4_096) / 4_096);
  const reasoning = info.capabilities.reasoning ? 4 : 0;
  const fast = /(^|[ /.-])(flash|mini|lite|turbo|haiku|instant|nano)([ /.-]|$)/i.test(info.id) ? 4 : 0;
  const base = (preferred ? 2 : 0) + (info.verified || info.source === "override" ? 2 : 0);
  switch (task) {
    case "technical": return base + reasoning + context / 2 + (/codex|coder|codestral|(^|[-/])code([-.]|$)/i.test(info.id) ? 8 : 0);
    case "analysis": return base + reasoning * 2 + context;
    case "summarization": return base + context * 2 + fast / 2;
    case "creative": return base + (info.capabilities.vision ? 4 : 0) + context / 2;
    case "voice": return base + fast + (info.capabilities.streaming ? 2 : 0);
    default: return base + fast / 2 + context / 2;
  }
}

async function automaticCandidates(runtime: Runtime, res: Resolution, needs: ModelNeeds, task: TaskType) {
  const groups = await Promise.all(res.conns.filter(conn => !connectionRestriction(conn, needs)).map(async conn => {
    const inventory = await connectionInventory(runtime, conn);
    const ranked = inventory.models.flatMap(found => {
      const known = findModel(res.catalog, conn.kind, found.id);
      const isCustom = known.source === "override" || known.source === "custom" && res.catalog.includes(known);
      const embedding = found.capabilities?.embeddings || guessModel(conn.kind, found.id).type === "embedding";
      const info = {
        ...known,
        type: !isCustom && embedding ? "embedding" as const : known.type,
        contextWindow: isCustom ? known.contextWindow : found.contextWindow ?? known.contextWindow,
        capabilities: isCustom ? known.capabilities : { ...known.capabilities, ...found.capabilities }
      };
      const free = conn.locality !== "cloud" || (info.pricing.input === 0 && info.pricing.output === 0);
      if (!info.enabled || info.deprecated || info.type !== "chat" ||
          /(^|[ /._-])(rerank|tts|whisper|moderation|transcribe|image-generation)([ /._-]|$)/i.test(found.id) ||
          (needs.tools && !info.capabilities.tools) || (needs.vision && !info.capabilities.vision) ||
          (needs.json && !info.capabilities.json) || (needs.budget?.hard && !free)) return [];
      const candidate: ConnectedCandidate = { type: "conn", ref: `${conn.id}/${found.id}`, conn, model: found.id, info, free };
      return [{ candidate, score: modelFit(info, task, found.id === (conn.defaults.model ?? getKind(conn.kind)?.defaultModel)) }];
    }).sort((a, b) => b.score - a.score || a.candidate.model.localeCompare(b.candidate.model));
    return ranked.slice(0, 3);
  }));
  return cascadeOrder(groups.filter((group) => group.length).sort((a, b) => b[0]!.score - a[0]!.score || a[0]!.candidate.model.localeCompare(b[0]!.candidate.model)));
}

/** Primero el mejor modelo de cada API de la bóveda, después un par más por API. */
export function cascadeOrder(groups: Array<Array<{ candidate: ConnectedCandidate; score: number }>>): ConnectedCandidate[] {
  const seen = new Set<string>();
  const ordered: ConnectedCandidate[] = [];
  const push = (item: { candidate: ConnectedCandidate } | undefined) => {
    if (!item || seen.has(item.candidate.ref)) return;
    seen.add(item.candidate.ref);
    ordered.push(item.candidate);
  };
  for (const group of groups) push(group[0]);
  for (const group of groups) for (const extra of group.slice(1)) push(extra);
  return ordered;
}

/**
 * Una clave inválida descarta el resto de esa conexión. La cuota o el rate limit
 * de un modelo no: otro modelo de la misma cuenta puede seguir en la cascada.
 */
export function blacklistsConnection(kind: string): boolean {
  return kind === "auth";
}

/** Fallas transitorias o de cuenta tras las que cualquier agente prueba Gemini antes de rendirse. */
const GEMINI_FALLBACK_KINDS = new Set(["provider_quota", "rate_limit", "unavailable", "timeout"]);
export const fallsBackToGemini = (kind: string | undefined): boolean => Boolean(kind && GEMINI_FALLBACK_KINDS.has(kind));

/** Un 429 de Gemini con espera corta se reintenta una vez en vez de dejar al agente callado. */
export const GEMINI_RETRY_MAX_MS = 10_000;
export function geminiRetryDelay(error: LlmError, isGemini: boolean, alreadyRetried: boolean): number | null {
  if (!isGemini || alreadyRetried || error.kind !== "rate_limit") return null;
  const wait = error.retryAfterMs ?? 2_000;
  return wait <= GEMINI_RETRY_MAX_MS ? wait : null;
}

function pybotPrompt(request: Omit<ChatRequest, "model">): string {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  return pybotBrief(request.system ?? "", last ? textOf(last.content) : "");
}

// --- Seudonimización selectiva -----------------------------------------------------

function maskMessages(pii: Pseudonymizer, messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message): ChatMessage => {
    switch (message.role) {
      case "system":
        return { ...message, content: pii.pseudonymize(message.content) };
      case "user":
        return {
          ...message,
          content: typeof message.content === "string"
            ? pii.pseudonymize(message.content)
            : message.content.map((part) => (part.type === "text" ? { ...part, text: pii.pseudonymize(part.text) } : part))
        };
      case "assistant":
        return {
          ...message,
          content: pii.pseudonymize(message.content),
          ...(message.reasoning ? { reasoning: pii.pseudonymize(message.reasoning) } : {}),
          ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => ({ ...call, args: pii.pseudonymizeDeep(call.args) })) } : {})
        };
      case "tool":
        return { ...message, content: pii.pseudonymize(message.content) };
    }
  });
}

export const maskRequest = (pii: Pseudonymizer, request: ChatRequest): ChatRequest => ({
  ...request,
  ...(request.system ? { system: pii.pseudonymize(request.system) } : {}),
  messages: maskMessages(pii, request.messages)
});

/**
 * Quita un bloque de marcado DSML que algunos modelos dejan al final del texto.
 * Es un resto de tool-call, no contenido: nunca debe llegar a la sala.
 */
export const stripDsml = (text: string) => text.replace(/<[|｜]DSML[|｜][\s\S]*$/g, "").trim();

export const restoreResponse = (pii: Pseudonymizer, response: ChatResponse): ChatResponse => ({
  ...response,
  text: stripDsml(pii.restore(response.text)),
  ...(response.reasoning ? { reasoning: pii.restore(response.reasoning) } : {}),
  toolCalls: response.toolCalls.map((call) => ({ ...call, args: pii.restoreDeep(call.args) }))
});

/** Texto visible: sin el bloque <think> de algunos modelos locales ni un token ⟦...⟧ a medio escribir. */
const stable = (raw: string) => {
  let text = raw;
  if (/^\s*<think>/.test(text)) {
    const close = text.indexOf("</think>");
    text = close < 0 ? "" : text.slice(close + "</think>".length).trimStart();
  }
  text = stripDsml(text);
  const open = text.lastIndexOf("⟦");
  return open >= 0 && text.indexOf("⟧", open) < 0 ? text.slice(0, open) : text;
};

export function needsPseudonymization(candidate: Candidate, routing: RoutingConfig, force: boolean, env: { pseudonymize: boolean }): boolean {
  if (candidate.type === "legacy") return candidate.provider.external && (env.pseudonymize || force);
  if (candidate.conn.locality === "cloud") return true;
  return force || routing.policy.localPii !== "bypass";
}

// --- Llamadas ----------------------------------------------------------------------

/** Savant primero: se esperan hasta 300 s de respuesta útil antes de pasar a Gemini. */
export const SUBQ_PILOT_TIMEOUT_MS = 300_000;
export function pilotTimeout(conn: { kind: string }): number | undefined {
  return conn.kind === "subq" ? SUBQ_PILOT_TIMEOUT_MS : undefined;
}

const providerInfo = (candidate: Candidate): ProviderInfo =>
  candidate.type === "conn"
    ? { id: candidate.conn.id, kind: candidate.conn.kind, name: candidate.conn.name, locality: candidate.conn.locality }
    : { id: candidate.provider.id, kind: candidate.provider.id, name: candidate.provider.id, locality: candidate.provider.external ? "cloud" : "in_process" };

function legacyMessages(messages: ChatMessage[]): ModelRequest["messages"] {
  return messages.flatMap((message): ModelRequest["messages"] => {
    if (message.role === "system") return [];
    if (message.role === "user") return [{ role: "user", content: textOf(message.content) }];
    if (message.role === "assistant") return [{ role: "assistant", content: message.content, ...(message.toolCalls ? { toolCalls: message.toolCalls.map(({ meta: _meta, ...call }) => call) } : {}) }];
    return [message];
  });
}

async function callLegacy(runtime: Runtime, candidate: Extract<Candidate, { type: "legacy" }>, request: ChatRequest, hints: RulesHints | undefined, pii: Pseudonymizer | null): Promise<ChatResponse> {
  const legacy: ModelRequest = {
    model: candidate.model, temperature: request.temperature ?? 0.4, system: request.system ?? "",
    messages: legacyMessages(request.messages), tools: request.tools ?? [],
    hints: hints ?? { agentName: "Ágora", instruction: textOf(request.messages.findLast((m) => m.role === "user")?.content ?? ""), attachments: [], artifact: null }
  };
  const reply = await candidate.provider.generate(pii ? pii.pseudonymizeDeep(legacy) : legacy, runtime.env);
  const restored = pii ? pii.restoreDeep(reply) : reply;
  return {
    text: restored.text, toolCalls: restored.toolCalls,
    usage: { inputTokens: restored.usage?.inputTokens ?? 0, outputTokens: restored.usage?.outputTokens ?? 0 },
    finishReason: restored.toolCalls.length ? "tool_calls" : "stop", model: restored.model || candidate.model
  };
}

async function callConn(
  candidate: Extract<Candidate, { type: "conn" }>, request: ChatRequest, pii: Pseudonymizer | null,
  onDelta: CompleteInput["onDelta"], throttleMs: number
): Promise<ChatResponse> {
  const { conn } = candidate;
  const outgoing = pii ? maskRequest(pii, request) : request;
  const adapter = adapterFor(conn.protocol);
  if (conn.kind === "subq" || !onDelta || !adapter.stream || candidate.info.capabilities.streaming === false) {
    const reply = await adapter.chat(conn, outgoing);
    return pii ? restoreResponse(pii, reply) : reply;
  }
  let raw = "";
  let sent = "";
  let last = 0;
  let final: ChatResponse | null = null;
  const flush = async (force: boolean) => {
    const visible = pii ? pii.restore(stable(raw)) : stable(raw);
    if (visible.length <= sent.length || (!force && Date.now() - last < throttleMs)) return;
    const delta = visible.slice(sent.length);
    sent = visible;
    last = Date.now();
    await onDelta({ text: visible, delta });
  };
  for await (const event of streamChat(conn, outgoing)) {
    if (event.type === "text") {
      raw += event.delta;
      await flush(false);
    } else if (event.type === "done") final = event.response;
  }
  if (!final) throw new LlmError("unavailable", "El proveedor cortó la respuesta antes de terminar.", { provider: conn.kind });
  const restored = pii ? restoreResponse(pii, final) : final;
  raw = final.text;
  await flush(true);
  return restored;
}

/**
 * Llama a la cadena de modelos: filtra por credenciales, residencia, capacidades y
 * presupuesto; prueba en orden y pasa al siguiente ante cualquier error del proveedor
 * (auth, 429, timeouts, contexto...). Registra una fila de uso por intento.
 */
export async function complete(runtime: Runtime, input: CompleteInput): Promise<CompleteResult> {
  const res = await resolution(runtime, input.orgId, input.routing);
  const budget = await budgetState(runtime.db, input);
  const localOnly = Boolean(input.roomId && res.routing.rooms[input.roomId]?.localOnly);
  const needs = {
    tools: Boolean(input.request.tools?.length),
    vision: hasImages(input.request.messages),
    json: Boolean(input.request.responseFormat),
    localOnly,
    budget
  };
  const pilot = !localOnly && res.conns.some(conn => conn.kind === "subq");
  const refs = pilot ? ["subq/subq-savant-1.4", "gemini/gemini-flash-latest", "gemini/gemini-flash-lite-latest"] : input.refs.map(ref => ref.trim());
  const allowed = res.conns.filter(conn => pilot ? (conn.kind === "subq" && conn.protocol === "openai" && conn.baseUrl === "https://api.subq.ai/v1") || (conn.kind === "gemini" && conn.protocol === "gemini" && conn.baseUrl === "https://generativelanguage.googleapis.com") : conn.kind !== "subq");
  res.conns = allowed;
  const cascade = pilot ? [] : await automaticCandidates(runtime, res, needs, input.taskType ?? "general");
  const automatic = refs.includes("auto") ? cascade : [];
  const { candidates, skipped } = filterCandidates(refs.filter(ref => ref !== "auto"), res, needs);
  const byRef = new Map(candidates.map(candidate => [candidate.ref, candidate]));
  const ordered = refs.flatMap(ref => ref === "auto" ? automatic : byRef.has(ref) ? [byRef.get(ref)!] : []);
  const seen = new Set<string>();
  const unique = ordered.filter(candidate => {
    const key = candidate.type === "conn" ? `${candidate.conn.id}/${candidate.model}` : candidate.ref;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (refs.includes("auto")) {
    for (const candidate of cascade) {
      const key = `${candidate.conn.id}/${candidate.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(candidate);
    }
  }
  const requested = refs[0] === "auto" ? automatic[0]?.ref ?? "auto" : refs[0] ?? "rules";
  // Red de seguridad: si la cadena no incluye Gemini, se agrega al final y solo se usa
  // cuando lo anterior falló por cuota, rate limit, 5xx o timeout.
  const lastResort = new Set<Candidate>();
  if (!unique.some(candidate => candidate.type === "conn" && candidate.conn.kind === "gemini")) {
    for (const extra of filterCandidates(["gemini"], res, needs).candidates) {
      lastResort.add(extra);
      unique.push(extra);
    }
  }
  // Si ningún modelo de la cadena acepta herramientas (SubQ no las soporta y Gemini no está),
  // el turno sigue sin herramientas en lugar de quedarse sin respuesta.
  if (needs.tools && !unique.length && skipped.some(item => item.reason === "capability")) {
    const { tools: _tools, toolChoice: _toolChoice, ...plain } = input.request;
    return complete(runtime, { ...input, request: plain });
  }
  if (!pilot && unique.length === lastResort.size && !budget.block && !refs.includes("auto")) {
    unique.push({ type: "legacy", ref: "rules", provider: rulesProvider, model: "rules", free: true });
  }
  const preferredIndex = unique.findIndex(candidate => candidate.ref === input.preferredRef);
  if (preferredIndex > 0) unique.unshift(unique.splice(preferredIndex, 1)[0]!);
  const pseudonymizer = input.pseudonymizer ?? new Pseudonymizer();
  const attempts: Attempt[] = [];
  let lastError: LlmError | null = null;

  const failedConnections = new Set<string>();
  const retriedRefs = new Set<string>();
  let pybotTask: Promise<string | null> | null = null;
  let modelStarted = false;
  let done = false;
  const userText = latestUserText(input.request.messages);
  const attached = hasImages(input.request.messages) || Boolean(input.hints?.attachments?.length);
  const earlyPybot = offlineReplyAllowed(userText, attached);
  const canAskPybot = !pilot && !attached;
  const warmPybot = () => {
    if (!canAskPybot || pybotTask) return;
    pybotTask = askPybot(pybotPrompt(input.request)).then(async (reply) => {
      if (reply && acceptOfflineReply(userText, reply, attached) && !modelStarted && !done && input.onProvisional) {
        try { await input.onProvisional({ text: reply, provider: "pybot" }); } catch {}
      }
      return reply;
    });
  };
  const warmTimer = earlyPybot && unique.length ? setTimeout(warmPybot, 10_000) : undefined;
  const onModelDelta: CompleteInput["onDelta"] = input.onDelta
    ? async (update) => {
        if (!modelStarted) {
          modelStarted = true;
          clearTimeout(warmTimer);
        }
        await input.onDelta!(update);
      }
    : undefined;
  try {
    for (const [index, candidate] of unique.entries()) {
      const info = providerInfo(candidate);
      if (lastResort.has(candidate) && !fallsBackToGemini(lastError?.kind)) continue;
      if (pilot && candidate.ref === "gemini/gemini-flash-lite-latest" && lastError && !fallsBackToGemini(lastError.kind)) continue;
      if (failedConnections.has(info.id)) {
        skipped.push({ ref: candidate.ref, reason: "unavailable" });
        continue;
      }
      if (lastError && attempts.at(-1)?.ref !== candidate.ref) await input.onFallback?.();
      const usePii = needsPseudonymization(candidate, res.routing, Boolean(input.forcePseudonymization), runtime.env);
      const pii = usePii ? pseudonymizer : null;
      const request: ChatRequest = { ...input.request, model: candidate.model };
      if (candidate.type === "conn") {
        request.temperature ??= candidate.conn.defaults.temperature;
        request.maxTokens ??= candidate.conn.defaults.maxTokens;
        request.timeoutMs ??= candidate.conn.timeoutMs;
        if (pilot) request.timeoutMs = pilotTimeout(candidate.conn) ?? request.timeoutMs;
      }
      const started = Date.now();
      try {
        const response = candidate.type === "conn"
          ? await callConn(candidate, request, pii, onModelDelta, input.streamThrottleMs ?? runtime.env.streamThrottleMs)
          : await callLegacy(runtime, candidate, request, input.hints, pii);
        modelStarted = true;
        clearTimeout(warmTimer);
        const latencyMs = Date.now() - started;
        attempts.push({ ref: candidate.ref, providerId: info.id, model: candidate.model, ok: true, latencyMs });
        await recordUsage(runtime.db, {
          ...scopeOf(input), providerId: info.id, providerKind: info.kind, providerName: info.name, locality: info.locality,
          model: candidate.model, status: "ok", inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, latencyMs,
          costUsd: candidate.type === "conn" ? costUsd(candidate.info, response.usage) : 0, fallbackIndex: index, pseudonymized: usePii
        });
        const usedFirst = candidate.ref === requested && index === 0;
        return {
          response, provider: info, model: candidate.model, ref: candidate.ref,
          fallbackFrom: usedFirst ? null : requested, fallbackIndex: index, pseudonymized: usePii, attempts, skipped,
          budget: { soft: budget.soft.length, hard: Boolean(budget.hard) }
        };
      } catch (error) {
        if (!(error instanceof LlmError)) throw error;
        const latencyMs = Date.now() - started;
        attempts.push({ ref: candidate.ref, providerId: info.id, model: candidate.model, ok: false, errorKind: error.kind, latencyMs });
        await recordUsage(runtime.db, {
          ...scopeOf(input), providerId: info.id, providerKind: info.kind, providerName: info.name, locality: info.locality,
          model: candidate.model, status: "error", errorKind: error.kind, inputTokens: 0, outputTokens: 0, latencyMs, costUsd: 0,
          fallbackIndex: index, pseudonymized: usePii
        });
        runtime.log.warn({ provider: info.id, model: candidate.model, kind: error.kind, detail: error.detail.slice(0, 180) }, "El proveedor de modelos falló; probamos el siguiente.");
        lastError = error;
        if (candidate.type === "conn" && blacklistsConnection(error.kind)) failedConnections.add(info.id);
        const isSubqTransient = candidate.type === "conn" && candidate.conn.kind === "subq" && (error.kind === "unavailable" || error.kind === "timeout") && !retriedRefs.has(candidate.ref);
        const wait = isSubqTransient ? 2_500 : geminiRetryDelay(error, candidate.type === "conn" && candidate.conn.kind === "gemini", retriedRefs.has(candidate.ref));
        if (wait !== null) {
          retriedRefs.add(candidate.ref);
          await new Promise(resolve => setTimeout(resolve, wait));
          unique.splice(index + 1, 0, candidate);
        }
      }
    }
    if (!lastError && (budget.block || budget.hard)) throw new LlmError("budget");
    if (pilot) throw lastError ?? new LlmError("unavailable", "No hay una conexión disponible para SubQ o Gemini AI Studio.");
    // Si había conexiones y todas fallaron por algo pasajero, la cola reintenta con retry-after.
    // Contestar con pybot o rules taparía el 429 y el trabajo quedaría cerrado sin el modelo pedido.
    if (lastError && unique.some((candidate) => candidate.type === "conn") &&
        (lastError.kind === "rate_limit" || lastError.kind === "unavailable" || lastError.kind === "timeout") &&
        lastError.retryAfterMs !== undefined) throw lastError;
    if (canAskPybot) warmPybot();
    const pybotText = canAskPybot ? await pybotTask : null;
    if (canAskPybot && !pybotText) runtime.log.warn({ detail: lastError?.detail?.slice(0, 180) }, "Pybot no contestó después de la cascada.");
    if (pybotText && acceptOfflineReply(userText, pybotText, attached)) {
      const response: ChatResponse = { text: pybotText, toolCalls: [], usage: emptyUsage(), finishReason: "stop", model: "pybot" };
      attempts.push({ ref: "pybot", providerId: "pybot", model: "pybot", ok: true, latencyMs: 0 });
      await recordUsage(runtime.db, {
        ...scopeOf(input), providerId: "pybot", providerKind: "pybot", providerName: "Pybot", locality: "in_process",
        model: "pybot", status: "ok", inputTokens: 0, outputTokens: 0, latencyMs: 0, costUsd: 0,
        fallbackIndex: unique.length, pseudonymized: false
      });
      if (input.onDelta) await input.onDelta({ text: pybotText, delta: pybotText });
      return {
        response, provider: { id: "pybot", kind: "pybot", name: "Pybot", locality: "in_process" }, model: "pybot", ref: "pybot",
        fallbackFrom: requested, fallbackIndex: unique.length, pseudonymized: false, attempts, skipped,
        budget: { soft: budget.soft.length, hard: Boolean(budget.hard) }
      };
    }
    const response = await callLegacy(runtime, { type: "legacy", ref: "rules", provider: rulesProvider, model: "rules", free: true }, { ...input.request, model: "rules" }, input.hints, null);
    attempts.push({ ref: "rules", providerId: "rules", model: "rules", ok: true, latencyMs: 0 });
    if (input.onDelta && response.text) await input.onDelta({ text: response.text, delta: response.text });
    return {
      response, provider: { id: "rules", kind: "rules", name: "rules", locality: "in_process" }, model: "rules", ref: "rules",
      fallbackFrom: requested, fallbackIndex: unique.length, pseudonymized: false, attempts, skipped,
      budget: { soft: budget.soft.length, hard: Boolean(budget.hard) }
    };
  } finally {
    done = true;
    clearTimeout(warmTimer);
  }
}

const scopeOf = (scope: CallScope) => ({
  orgId: scope.orgId, roomId: scope.roomId ?? null, agentId: scope.agentId ?? null, jobId: scope.jobId ?? null, taskType: scope.taskType ?? null,
  roomyOwnerUserId: scope.roomyOwnerUserId ?? null, roomyTurnId: scope.roomyTurnId ?? null,
  roomyActionId: scope.roomyActionId ?? null, roomyPurpose: scope.roomyPurpose ?? null
});

// --- Embeddings --------------------------------------------------------------------

export interface EmbedInput extends CallScope {
  input: string[];
  /** "<conexión>/<modelo>" o "<tipo>[:modelo]"; si no, la primera conexión con modelo de embeddings. */
  ref?: string;
}

export async function embed(runtime: Runtime, input: EmbedInput): Promise<EmbedResponse & { provider: ProviderInfo; pseudonymized: boolean }> {
  const res = await resolution(runtime, input.orgId);
  const localOnly = Boolean(input.roomId && res.routing.rooms[input.roomId]?.localOnly);
  let conn: Connection | undefined;
  let model = "";
  if (input.ref) {
    const resolved = resolveRef(input.ref, res);
    if (!isSkipped(resolved) && resolved.type === "conn") {
      conn = resolved.conn;
      model = input.ref.includes("/") || input.ref.includes(":") ? resolved.model : resolved.conn.defaults.embeddingModel ?? resolved.model;
    }
  } else {
    conn = res.conns.find((item) => connectionReady(item) && item.defaults.embeddingModel && adapterFor(item.protocol).embed && (!localOnly || item.locality !== "cloud"));
    model = conn?.defaults.embeddingModel ?? "";
  }
  if (!conn || !model || !connectionReady(conn)) throw new LlmError("unavailable", "No hay un proveedor de embeddings configurado.");
  if (localOnly && conn.locality === "cloud") throw new LlmError("bad_request", "Esta sala no permite proveedores en la nube.", { provider: conn.kind });
  const adapter = adapterFor(conn.protocol);
  if (!adapter.embed) throw new LlmError("bad_request", "Ese proveedor no ofrece embeddings.", { provider: conn.kind });
  const usePii = conn.locality === "cloud" || res.routing.policy.localPii !== "bypass";
  const pii = usePii ? new Pseudonymizer() : null;
  const started = Date.now();
  const info: ProviderInfo = { id: conn.id, kind: conn.kind, name: conn.name, locality: conn.locality };
  try {
    const result = await adapter.embed(conn, { model, input: pii ? input.input.map((text) => pii.pseudonymize(text)) : input.input, timeoutMs: conn.timeoutMs });
    await recordUsage(runtime.db, {
      ...scopeOf(input), providerId: conn.id, providerKind: conn.kind, providerName: conn.name, locality: conn.locality, model,
      operation: "embed", status: "ok", inputTokens: result.usage.inputTokens, outputTokens: 0, latencyMs: Date.now() - started,
      costUsd: costUsd(findModel(res.catalog, conn.kind, model), result.usage), fallbackIndex: 0, pseudonymized: usePii
    });
    return { ...result, provider: info, pseudonymized: usePii };
  } catch (error) {
    if (error instanceof LlmError) {
      await recordUsage(runtime.db, {
        ...scopeOf(input), providerId: conn.id, providerKind: conn.kind, providerName: conn.name, locality: conn.locality, model,
        operation: "embed", status: "error", errorKind: error.kind, inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - started,
        costUsd: 0, fallbackIndex: 0, pseudonymized: usePii
      });
    }
    throw error;
  }
}

/** Una frase corta. Sirve para saber si esa cuenta y ese modelo contestan de verdad. */
export async function pingModel(conn: Connection, model: string): Promise<{ ok: boolean; latencyMs: number; models: null; sample?: string; error?: { kind: string; message: string } }> {
  const started = Date.now();
  try {
    const reply = await adapterFor(conn.protocol).chat(conn, {
      model,
      messages: [{ role: "user", content: "Respondé solo con la palabra pong." }],
      maxTokens: 24,
      timeoutMs: Math.min(conn.timeoutMs, 25_000)
    });
    return { ok: true, latencyMs: Date.now() - started, models: null, sample: reply.text.replace(/\s+/g, " ").trim().slice(0, 120) };
  } catch (error) {
    const llm = error instanceof LlmError ? error : null;
    const detail = String(llm?.detail ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
    return {
      ok: false, latencyMs: Date.now() - started, models: null,
      error: { kind: llm?.kind ?? "unknown", message: detail || llm?.message || "No pudimos consultar el modelo." }
    };
  }
}

/** Prueba de conectividad: lista modelos (o, si no se puede, un chat mínimo). */
export async function testConnection(conn: Connection): Promise<{ ok: boolean; latencyMs: number; models: DiscoveredModel[] | null; error?: { kind: string; message: string } }> {
  const started = Date.now();
  const adapter = adapterFor(conn.protocol);
  try {
    if (adapter.listModels && getKind(conn.kind)?.openai?.modelsPath !== null) {
      try {
        const models = await adapter.listModels(conn);
        return { ok: true, latencyMs: Date.now() - started, models };
      } catch (error) {
        // La suscripción de Codex no tiene api.model.read. El chat por /v1/responses sí vale.
        if (!(error instanceof LlmError) || (error.kind !== "auth" && error.kind !== "bad_request")) throw error;
        const model = conn.defaults.model ?? (conn.kind === "openai" ? "gpt-6-luna" : getKind(conn.kind)?.defaultModel);
        if (!model) throw error;
        const ping = await pingModel(conn, model);
        if (ping.ok) return { ok: true, latencyMs: Date.now() - started, models: null };
        return { ok: false, latencyMs: ping.latencyMs, models: null, error: ping.error ?? { kind: error.kind, message: error.message } };
      }
    }
    const model = conn.defaults.model ?? getKind(conn.kind)?.defaultModel;
    if (!model) return { ok: false, latencyMs: 0, models: null, error: { kind: "bad_request", message: "Configurá un modelo por defecto para probar la conexión." } };
    await adapter.chat(conn, { model, messages: [{ role: "user", content: "ping" }], maxTokens: 8, timeoutMs: Math.min(conn.timeoutMs, 20_000) });
    return { ok: true, latencyMs: Date.now() - started, models: null };
  } catch (error) {
    if (error instanceof LlmError) return { ok: false, latencyMs: Date.now() - started, models: null, error: { kind: error.kind, message: error.message } };
    throw error;
  }
}

export { emptyUsage, resolution };
