import type { z } from "zod";
import type { Queryable } from "../../../lib/db.ts";
import { badRequest, notFound } from "../../../lib/errors.ts";
import type { flowEdgeSchema, flowNodeSchema } from "../artifacts.ts";
import { httpJson, listMock, loadMock, saveMock, shortSha, type ConnectorMode } from "../mode.ts";

export type FlowNode = z.input<typeof flowNodeSchema>;
export type FlowEdge = z.input<typeof flowEdgeSchema>;

export interface Flow {
  name: string;
  trigger?: { type?: string; config?: Record<string, unknown> };
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export interface FlowTest {
  ok: boolean;
  at: string;
  path: string[];
  output?: unknown;
  error?: string;
  warnings: string[];
}

const TRIGGERS = /webhook|trigger|cron|schedule/i;
const EXTERNAL = /http|slack|email|gmail|telegram|whatsapp|sheets|notion|discord|postgres|mysql|openai/i;

function compare(actual: unknown, op: string, expected: unknown): boolean {
  switch (op) {
    case "eq": return JSON.stringify(actual) === JSON.stringify(expected);
    case "neq": return JSON.stringify(actual) !== JSON.stringify(expected);
    case "gt": return Number(actual) > Number(expected);
    case "gte": return Number(actual) >= Number(expected);
    case "lt": return Number(actual) < Number(expected);
    case "lte": return Number(actual) <= Number(expected);
    case "exists": return actual !== undefined && actual !== null;
    case "contains": return typeof actual === "string" ? actual.includes(String(expected)) : Array.isArray(actual) && actual.includes(expected);
    default: return false;
  }
}

const field = (item: unknown, path: string) =>
  path.split(".").reduce<unknown>((value, key) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined), item);

/**
 * Prueba determinista de un flujo con un payload de ejemplo: recorre los nodos desde el
 * disparador, aplica `set` e `if`, y simula los nodos que tocan servicios externos.
 * Los nodos de código no se ejecutan (quedan como advertencia).
 */
export function simulateFlow(flow: Flow, payload: unknown): FlowTest {
  const at = new Date().toISOString();
  const warnings: string[] = [];
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  for (const edge of flow.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) return { ok: false, at, path: [], error: `La conexión ${edge.from} → ${edge.to} apunta a un nodo inexistente.`, warnings };
  }
  const incoming = new Set(flow.edges.map((edge) => edge.to));
  const start = flow.nodes.find((node) => TRIGGERS.test(node.type)) ?? flow.nodes.find((node) => !incoming.has(node.id));
  if (!start) return { ok: false, at, path: [], error: "El flujo no tiene un nodo de inicio.", warnings };
  const path: string[] = [];
  let item: unknown = payload ?? {};
  let current: FlowNode | undefined = start;
  for (let guard = 0; current; guard += 1) {
    if (guard > 200) return { ok: false, at, path, error: "El flujo parece tener un ciclo.", warnings };
    path.push(current.id);
    const params = (current.parameters ?? {}) as Record<string, unknown>;
    let output = 0;
    const type = current.type.replace(/^n8n-nodes-base\./, "");
    if (/^set$/i.test(type)) {
      const values = params.values && typeof params.values === "object" ? params.values : {};
      item = { ...(item && typeof item === "object" ? item : { value: item }), ...(values as object) };
    } else if (/^if$/i.test(type)) {
      const passed = compare(field(item, String(params.field ?? "")), String(params.op ?? "exists"), params.value);
      output = passed ? 0 : 1;
    } else if (/^(code|function|functionItem)$/i.test(type)) {
      warnings.push(`El nodo «${current.name || current.id}» es de código: en la prueba simulada no se ejecuta.`);
    } else if (EXTERNAL.test(type)) {
      item = { ...(item && typeof item === "object" ? item : { value: item }), [`_${current.id}`]: { simulated: true, type } };
    }
    const from: string = current.id;
    const next: FlowEdge[] = flow.edges.filter((edge) => edge.from === from &&
      (edge.output === undefined || edge.output === output || edge.output === (output === 0 ? "true" : "false")));
    if (next.length > 1) warnings.push(`El nodo «${from}» tiene varias salidas: la prueba sigue la primera.`);
    current = next[0] ? byId.get(next[0].to) : undefined;
  }
  return { ok: true, at, path, output: item, warnings };
}

/** Convierte el flujo de Ágora al JSON de workflow de n8n. */
export function toN8nWorkflow(flow: Flow) {
  const names = new Map(flow.nodes.map((node) => [node.id, node.name || node.id]));
  const connections: Record<string, { main: Array<Array<{ node: string; type: "main"; index: number }>> }> = {};
  for (const edge of flow.edges) {
    const from = names.get(edge.from)!;
    const outputIndex = typeof edge.output === "number" ? edge.output : edge.output === "false" ? 1 : 0;
    const entry = (connections[from] ??= { main: [] });
    while (entry.main.length <= outputIndex) entry.main.push([]);
    entry.main[outputIndex]!.push({ node: names.get(edge.to)!, type: "main", index: 0 });
  }
  return {
    name: flow.name,
    nodes: flow.nodes.map((node, index) => ({
      id: node.id,
      name: names.get(node.id)!,
      type: node.type.includes(".") ? node.type : `n8n-nodes-base.${node.type}`,
      typeVersion: 1,
      position: node.position ?? [index * 220, 0],
      parameters: node.parameters ?? {}
    })),
    connections,
    settings: { executionOrder: "v1" }
  };
}

export interface N8nApi {
  readonly mode: ConnectorMode;
  save(flow: Flow, workflowId?: string): Promise<{ workflowId: string; created: boolean; url: string }>;
  activate(workflowId: string, active: boolean): Promise<{ workflowId: string; active: boolean }>;
  executions(workflowId: string, limit: number): Promise<Array<{ id: string; status: string; startedAt: string | null }>>;
}

interface MockN8nWorkflow {
  id: string;
  workflow: ReturnType<typeof toN8nWorkflow>;
  active: boolean;
  executions: Array<{ id: string; status: string; startedAt: string }>;
}

export class MockN8n implements N8nApi {
  readonly mode = "mock" as const;
  constructor(private readonly db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }, private readonly orgId: string, private readonly baseUrl: string) {}

  save(flow: Flow, workflowId?: string) {
    return this.db.tx(async (q) => {
      const id = workflowId ?? `wf_${(await shortSha(this.orgId, flow.name)).slice(0, 12)}`;
      const existing = await loadMock<MockN8nWorkflow>(q, this.orgId, "n8n", id, true);
      if (workflowId && !existing) throw notFound(`No existe el workflow ${workflowId} en n8n.`);
      await saveMock(q, this.orgId, "n8n", id, { id, workflow: toN8nWorkflow(flow), active: existing?.active ?? false, executions: existing?.executions ?? [] });
      return { workflowId: id, created: !existing, url: `${this.baseUrl}/workflow/${id}` };
    });
  }

  activate(workflowId: string, active: boolean) {
    return this.db.tx(async (q) => {
      const existing = await loadMock<MockN8nWorkflow>(q, this.orgId, "n8n", workflowId, true);
      if (!existing) throw notFound(`No existe el workflow ${workflowId} en n8n.`);
      await saveMock(q, this.orgId, "n8n", workflowId, { ...existing, active });
      return { workflowId, active };
    });
  }

  async executions(workflowId: string, limit: number) {
    const rows = await this.db.tx((q) => listMock<MockN8nWorkflow>(q, this.orgId, "n8n", workflowId));
    const found = rows.find((row) => row.key === workflowId);
    if (!found) throw notFound(`No existe el workflow ${workflowId} en n8n.`);
    return found.data.executions.slice(-limit).reverse();
  }
}

export class LiveN8n implements N8nApi {
  readonly mode = "live" as const;
  constructor(private readonly apiKey: string, private readonly baseUrl: string) {
    if (!/^https?:\/\//.test(baseUrl)) throw badRequest("n8n_unconfigured", "Configurá la URL de n8n (N8N_BASE_URL o config.baseUrl de la tool).");
  }

  private call(method: string, path: string, body?: unknown) {
    return httpJson(`${this.baseUrl.replace(/\/$/, "")}/api/v1${path}`, {
      method,
      headers: { "x-n8n-api-key": this.apiKey, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }

  async save(flow: Flow, workflowId?: string) {
    const workflow = toN8nWorkflow(flow);
    const { body } = workflowId ? await this.call("PUT", `/workflows/${encodeURIComponent(workflowId)}`, workflow) : await this.call("POST", "/workflows", workflow);
    const id = String(body.id ?? workflowId);
    return { workflowId: id, created: !workflowId, url: `${this.baseUrl.replace(/\/$/, "")}/workflow/${id}` };
  }

  async activate(workflowId: string, active: boolean) {
    await this.call("POST", `/workflows/${encodeURIComponent(workflowId)}/${active ? "activate" : "deactivate"}`);
    return { workflowId, active };
  }

  async executions(workflowId: string, limit: number) {
    const { body } = await this.call("GET", `/executions?workflowId=${encodeURIComponent(workflowId)}&limit=${limit}`);
    return ((body.data ?? []) as any[]).map((execution) => ({
      id: String(execution.id), status: String(execution.status ?? (execution.finished ? "success" : "running")), startedAt: execution.startedAt ?? null
    }));
  }
}
