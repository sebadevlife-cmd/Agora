import { z } from "zod";
import "./restart.ts";
import { AppError, badRequest, forbidden } from "../../../lib/errors.ts";
import * as artifacts from "../../../modules/artifacts/service.ts";
import { registerTool, type ToolContext } from "../../../modules/packs/index.ts";
import { flowEdgeSchema, flowNodeSchema } from "../artifacts.ts";
import { triggerLive, triggerMock } from "../connectors/deploy.ts";
import { LiveN8n, MockN8n, simulateFlow, type Flow, type N8nApi } from "../connectors/n8n.ts";
import { hostName, LiveOps, MockOps, SERVER_COMMANDS, SERVER_READS, serviceName, type OpsApi, type ServerCommand, type ServerRead } from "../connectors/ops.ts";
import { requireHumanApproval, resolveMode, SECRETS, setting } from "../mode.ts";

// --- n8n -------------------------------------------------------------------------------

const MOCK_N8N_URL = "https://n8n.mock.agora.local";

async function n8nFor(ctx: ToolContext): Promise<N8nApi> {
  const { mode, secret } = await resolveMode(ctx, SECRETS.n8n);
  return mode === "live"
    ? new LiveN8n(secret!, setting(ctx, "baseUrl", "N8N_BASE_URL", ""))
    : new MockN8n(ctx.db, ctx.actor.orgId, MOCK_N8N_URL);
}

const flowInput = z.object({
  name: z.string().min(1).max(200),
  trigger: z.object({ type: z.string().max(40).optional(), config: z.record(z.string(), z.unknown()).optional() }).optional(),
  nodes: z.array(flowNodeSchema).min(1).max(200),
  edges: z.array(flowEdgeSchema).max(400).default([])
});

async function loadFlow(ctx: ToolContext, input: { artifactId?: string; flow?: Flow }) {
  if (input.flow) return { flow: input.flow, content: null as Record<string, unknown> | null };
  if (!input.artifactId) throw badRequest("missing_flow", "Enviá artifactId (automation_flow) o flow.");
  const artifact = await artifacts.getArtifact(ctx.db, ctx.actor, ctx.roomId, input.artifactId);
  if (artifact.type !== "automation_flow") throw badRequest("artifact_type_mismatch", "La pieza indicada no es un flujo de automatización.");
  const content = artifact.currentRevision?.content ?? {};
  return { flow: flowInput.parse(content), content };
}

registerTool({
  id: "n8n.test_workflow",
  name: "n8n: probar flujo con un payload",
  description: "Recorre el flujo con un payload de ejemplo (set, if y nodos externos simulados) y devuelve el camino y la salida. No toca n8n ni servicios externos.",
  category: "n8n",
  risk: "read",
  input: z.object({ artifactId: z.string().uuid().optional(), flow: flowInput.optional(), samplePayload: z.unknown().optional() }),
  async handler(input, ctx) {
    const { flow, content } = await loadFlow(ctx, input);
    const test = simulateFlow(flow, input.samplePayload ?? content?.samplePayload ?? {});
    return {
      data: { test, ok: test.ok },
      summary: test.ok ? `Prueba OK: ${test.path.join(" → ")}${test.warnings.length ? ` (${test.warnings.length} advertencias)` : ""}.` : `La prueba falló: ${test.error}`
    };
  }
});

registerTool({
  id: "n8n.save_workflow",
  name: "n8n: guardar flujo (inactivo)",
  description: "Crea o actualiza el workflow en n8n a partir del flujo de la pieza. Queda inactivo hasta que se apruebe activarlo.",
  category: "n8n",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: false,
  secrets: [SECRETS.n8n],
  input: z.object({ artifactId: z.string().uuid().optional(), flow: flowInput.optional(), workflowId: z.string().max(80).optional() }),
  async handler(input, ctx) {
    const { flow, content } = await loadFlow(ctx, input);
    const existing = (content?.n8n as { workflowId?: string } | undefined)?.workflowId;
    const api = await n8nFor(ctx);
    const saved = await api.save(flow, input.workflowId ?? existing);
    return { data: { ...saved, active: false, mode: api.mode, n8n: { workflowId: saved.workflowId, active: false, url: saved.url } }, summary: `${saved.created ? "Creé" : "Actualicé"} el workflow ${saved.workflowId} en n8n (inactivo).` };
  }
});

registerTool({
  id: "n8n.activate_workflow",
  name: "n8n: activar flujo",
  description: "Activa (o desactiva) un workflow en n8n. Siempre requiere la aprobación de una persona.",
  category: "n8n",
  risk: "publish",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  secrets: [SECRETS.n8n],
  input: z.object({ workflowId: z.string().min(1).max(80), active: z.boolean().default(true) }),
  async handler(input, ctx) {
    const { approvedBy } = await requireHumanApproval(ctx, "Activar una automatización");
    const api = await n8nFor(ctx);
    const result = await api.activate(input.workflowId, input.active);
    return { data: { ...result, approvedBy, mode: api.mode }, summary: `Workflow ${input.workflowId} ${input.active ? "activado" : "desactivado"}.` };
  }
});

registerTool({
  id: "n8n.list_executions",
  name: "n8n: ver ejecuciones",
  description: "Lista las últimas ejecuciones de un workflow de n8n.",
  category: "n8n",
  risk: "read",
  secrets: [SECRETS.n8n],
  input: z.object({ workflowId: z.string().min(1).max(80), limit: z.number().int().min(1).max(100).default(20) }),
  async handler(input, ctx) {
    const api = await n8nFor(ctx);
    const executions = await api.executions(input.workflowId, input.limit);
    return { data: { executions, mode: api.mode }, summary: `${executions.length} ejecución(es) de ${input.workflowId}.` };
  }
});

// --- Servidores (SSH) ----------------------------------------------------------------------

const AGORA_READ_KEY = "ssh.agora_read";

async function opsFor(ctx: ToolContext, secretName = SECRETS.ssh as string): Promise<OpsApi> {
  const { mode, secret } = await resolveMode(ctx, secretName);
  if (mode === "mock") return new MockOps(ctx.db, ctx.actor.orgId);
  return new LiveOps(secret!, {
    user: setting(ctx, "user", "AIFACTORY_SSH_USER", "agora"),
    port: Number(setting(ctx, "port", "AIFACTORY_SSH_PORT", "22")),
    knownHosts: typeof ctx.config.knownHosts === "string" ? ctx.config.knownHosts : "",
    allowedHosts: Array.isArray(ctx.config.allowedHosts) ? (ctx.config.allowedHosts as string[]) : []
  });
}

const host = z.string().regex(hostName, "Host inválido.");

registerTool({
  id: "ops.server_health",
  name: "Servidor: salud y disco",
  description: "Consulta por SSH el uso de disco (df), carga, memoria y uptime de un servidor. Sólo lectura.",
  category: "ops",
  risk: "read",
  secrets: [SECRETS.ssh],
  input: z.object({ host }),
  async handler(input, ctx) {
    const api = await opsFor(ctx);
    const health = await api.health(input.host);
    return { data: { ...health, mode: api.mode }, summary: `${input.host}: disco más lleno ${health.fullestMount ?? "—"} al ${health.maxUsePercent} %.` };
  }
});

registerTool({
  id: "ops.server_read",
  name: "Servidor: lectura",
  description: `Lee por SSH un dato de una lista cerrada (${Object.keys(SERVER_READS).join(", ")}). No escribe ni acepta un comando libre. Devuelve la salida y el código. survey reúne sistema, PHP, servicios y versión de Moodle.`,
  category: "ops",
  risk: "read",
  defaultEnabled: true,
  secrets: [SECRETS.ssh, AGORA_READ_KEY],
  input: z.object({
    host,
    probe: z.enum(Object.keys(SERVER_READS) as [ServerRead, ...ServerRead[]]).default("survey")
  }),
  async handler(input, ctx) {
    const dedicated = ctx.config.identity === "agora-read";
    if (dedicated && ctx.actor.principal.type === "agent" &&
        (!Array.isArray(ctx.config.allowedAgentIds) || !ctx.config.allowedAgentIds.includes(ctx.actor.principal.id))) {
      throw forbidden("Este acceso SSH está asignado a Fede y Dani en AI Factory.");
    }
    if (dedicated && (ctx.config.mode !== "live" || !["system", "agora"].includes(input.probe))) {
      throw badRequest("ssh_probe_not_enabled", "Usá el modo live y la lectura system o agora para este acceso.");
    }
    const api = await opsFor(ctx, dedicated ? AGORA_READ_KEY : SECRETS.ssh);
    const result = await api.read(input.host, input.probe);
    if (dedicated && result.exitCode !== 0) throw badRequest("ssh_read_failed", `La lectura SSH devolvió el código ${result.exitCode}.`);
    return {
      data: { ...result, mode: api.mode },
      summary: `${input.host} ${input.probe}: código ${result.exitCode}. ${result.output.slice(0, 500)}`
    };
  }
});

registerTool({
  id: "ops.server_command",
  name: "Servidor: comando de mantenimiento",
  description: `Ejecuta por SSH un comando de mantenimiento de una lista cerrada (${Object.keys(SERVER_COMMANDS).join(", ")}). Siempre requiere aprobación.`,
  category: "ops",
  risk: "external",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  secrets: [SECRETS.ssh],
  input: z.object({
    host,
    command: z.enum(Object.keys(SERVER_COMMANDS) as [ServerCommand, ...ServerCommand[]]),
    service: z.string().regex(serviceName).optional()
  }).refine((value) => value.command !== "restart_service" || value.service, { message: "Indicá el servicio a reiniciar." }),
  async handler(input, ctx) {
    const { approvedBy } = await requireHumanApproval(ctx, "Un comando de escritura en un servidor");
    const api = await opsFor(ctx);
    const result = await api.command(input.host, input.command, input.service);
    if (result.exitCode !== 0) throw new AppError(400, "command_failed", `El comando terminó con código ${result.exitCode}: ${result.output.slice(-300)}`);
    return { data: { ...result, approvedBy, mode: api.mode }, summary: `${SERVER_COMMANDS[input.command].label} en ${input.host}: OK.` };
  }
});

// --- Deploy --------------------------------------------------------------------------------

registerTool({
  id: "deploy.trigger",
  name: "Deploy: disparar despliegue",
  description: "Dispara un despliegue por hook (Coolify, Vercel Deploy Hooks o webhook propio; secreto deploy.hook_url). Siempre requiere aprobación.",
  category: "deploy",
  risk: "publish",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  secrets: [SECRETS.deployHook, SECRETS.deployToken],
  input: z.object({
    provider: z.enum(["coolify", "vercel", "webhook"]).optional(),
    environment: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i).default("produccion"),
    repo: z.string().max(200).optional(),
    ref: z.string().max(200).optional()
  }),
  async handler(input, ctx) {
    const { approvedBy } = await requireHumanApproval(ctx, "Un despliegue");
    const provider = input.provider ?? (setting(ctx, "provider", "AIFACTORY_DEPLOY_PROVIDER", "webhook") as "coolify" | "vercel" | "webhook");
    const request = { provider, environment: input.environment, repo: input.repo, ref: input.ref };
    const { mode, secret } = await resolveMode(ctx, SECRETS.deployHook);
    let deployment;
    if (mode === "live") {
      const token = await ctx.secret(SECRETS.deployToken).catch(() => null);
      deployment = await triggerLive(secret!, token, request);
    } else {
      deployment = await triggerMock(ctx.db, ctx.actor.orgId, ctx.idempotencyKey, request);
    }
    return { data: { ...deployment, approvedBy }, summary: `Despliegue ${deployment.deploymentId} a ${input.environment} (${deployment.status}).` };
  }
});
