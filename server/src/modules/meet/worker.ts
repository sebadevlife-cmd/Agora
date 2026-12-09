import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Queryable } from "../../lib/db.ts";
import { AppError, notFound } from "../../lib/errors.ts";
import { registerJobHandler, type JobContext, type JobRow } from "../jobs/queue.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { runAgent } from "../agents/runtime.ts";
import { vaultOf } from "../vault/module.ts";
import type { Meet } from "./context.ts";
import { markDispatch } from "./dispatch.ts";
import { meetRoomName } from "./service.ts";
import { loadSettings } from "./settings.ts";
import { requireServiceToken, rotateServiceToken, type ServiceTokenScope } from "./tokens.ts";
import { addSegments, loadSegments, openSession, type SessionRow } from "./transcript.ts";

export const MEET_VOICE_TURN_JOB = "meet.voice_turn";

/** Secretos del vault que el worker puede pedir para STT/TTS (si no, usa sus variables de entorno). */
export const VOICE_SECRETS = ["deepgram_api_key", "openai_api_key", "elevenlabs_api_key", "cartesia_api_key"] as const;

const segmentSchema = z.object({
  key: z.string().max(120).optional(),
  speakerIdentity: z.string().min(1).max(200),
  speakerName: z.string().max(200).optional(),
  text: z.string().min(1).max(8000),
  startMs: z.number().min(0).max(48 * 3_600_000).optional(),
  endMs: z.number().min(0).max(48 * 3_600_000).optional()
});

const transcriptBody = z.object({ segments: z.array(segmentSchema).min(1).max(100) });
const statusBody = z.object({ status: z.enum(["joined", "left", "failed"]), error: z.string().max(500).optional() });
const turnBody = z.object({
  key: z.string().min(1).max(120),
  speakerIdentity: z.string().min(1).max(200),
  speakerName: z.string().max(200).optional(),
  text: z.string().min(1).max(4000),
  /** Momento (ms desde el inicio de la reunión) en que se dijo: para ordenar la respuesta en la transcripción. */
  atMs: z.number().min(0).optional()
});

interface Scoped extends ServiceTokenScope {
  roomId: string;
  agentId: string;
  dispatchId: string;
}

async function scoped(q: Queryable, request: Parameters<typeof requireServiceToken>[1], scope: string): Promise<Scoped> {
  const token = await requireServiceToken(q, request, scope);
  if (!token.roomId || !token.agentId || !token.dispatchId) throw new AppError(403, "forbidden", "El token de servicio no está atado a una visita.");
  return token as Scoped;
}

async function sessionFor(q: Queryable, token: Scoped): Promise<SessionRow> {
  const [room] = await q.query<{ id: string; org_id: string; slug: string }>("SELECT id, org_id, slug FROM room WHERE id = $1", [token.roomId]);
  if (!room) throw notFound("No encontramos la sala.");
  return (await openSession(q, { orgId: room.org_id, roomId: room.id, livekitRoom: await meetRoomName(q, room) })).session;
}

async function agentName(q: Queryable, agentId: string): Promise<string> {
  const [row] = await q.query<{ name: string }>("SELECT name FROM agent WHERE id = $1", [agentId]);
  return row?.name ?? "Agente";
}

const terminal = new Set(["succeeded", "failed", "cancelled", "waiting"]);

function turnOutcome(job: JobRow) {
  if (job.status === "succeeded") return { status: "answered" as const, jobId: job.id, text: String((job.result as { text?: string } | null)?.text ?? "") };
  if (job.status === "waiting") {
    return { status: "waiting_approval" as const, jobId: job.id, text: "Para eso necesito una aprobación. La pedí en el chat de la sala; sigo cuando la den." };
  }
  if (job.status === "failed" || job.status === "cancelled") {
    return { status: "failed" as const, jobId: job.id, text: "Perdón, ahora no pude responder. Lo dejo anotado para retomarlo en el chat." };
  }
  return { status: "pending" as const, jobId: job.id, text: "Dame un momento, lo estoy pensando." };
}

async function waitForJob(runtime: Runtime, jobId: string, timeoutMs: number): Promise<JobRow> {
  if (!runtime.env.autorun) await runtime.queue.processNext({ jobId });
  const deadline = Date.now() + timeoutMs;
  let job = await runtime.queue.get(jobId);
  while (job && !terminal.has(job.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    job = await runtime.queue.get(jobId);
  }
  if (!job) throw notFound("No encontramos el turno.");
  return job;
}

/**
 * Turno de voz: el agente responde con las mismas herramientas, permisos y aprobaciones
 * que en el chat, pero la respuesta va a la voz (y a la transcripción), no al chat.
 */
export async function runVoiceTurn(ctx: JobContext) {
  const { runtime, job } = ctx;
  const payload = job.payload as { sessionId: string; speakerName: string; text: string; atMs?: number };
  const recent = await ctx.memo("recent", async () => {
    const segments = await loadSegments(runtime.db, payload.sessionId);
    return segments.slice(-30).map((s) => `${s.speaker.name}: ${s.text}`).join("\n");
  });
  const result = await runAgent(runtime, ctx, {
    orgId: job.org_id,
    roomId: job.room_id!,
    agentId: job.agent_id!,
    instruction: payload.text,
    postReply: false,
    allowArtifactEdit: true,
    taskContext: [
      "Estás en una reunión de voz en vivo de la sala. Tu respuesta se va a leer en voz alta:",
      "contestá en 1 a 3 frases, sin markdown, listas ni emojis. Si hiciste un cambio en la mesa, decilo en una frase.",
      `Te habló ${payload.speakerName}.`,
      recent ? `Últimas intervenciones de la reunión:\n${recent}` : ""
    ].filter(Boolean).join("\n")
  });
  await ctx.commitStep("transcript", async (txdb) => {
    const [session] = await txdb.query<SessionRow>("SELECT * FROM meet_session WHERE id = $1", [payload.sessionId]);
    if (!session || session.status !== "active") return null;
    const name = await agentName(txdb, job.agent_id!);
    const at = payload.atMs ?? 0;
    await addSegments(txdb, session, [{ key: `turn:${job.id}`, speakerIdentity: `agent:${job.agent_id}`, speakerName: name, text: result.text, startMs: at + 1, endMs: at + 1 }],
      new Map(), { type: "agent", id: job.agent_id! });
    return null;
  });
  return { text: result.text, revisionId: result.revisionId, toolCalls: result.toolCalls };
}

registerJobHandler(MEET_VOICE_TURN_JOB, { run: runVoiceTurn });

/** Endpoints del worker de voz. Se autentican con el token de servicio de la visita, no con sesión de usuario. */
export async function workerRoutes(api: FastifyInstance, runtime: Runtime, meet: Meet) {
  const { db } = runtime;
  const open = { config: { public: true } };

  api.get("/meet/worker/context", open, async (request) => {
    const token = await scoped(db, request, "meet.context");
    const [row] = await db.query<{ role: string; status: string; room_name: string; slug: string; org_id: string; agent_name: string; agent_role: string }>(
      `SELECT d.role, d.status, r.name AS room_name, r.slug, r.org_id, a.name AS agent_name, a.role AS agent_role
         FROM meet_agent_dispatch d JOIN room r ON r.id = d.room_id JOIN agent a ON a.id = d.agent_id WHERE d.id = $1`,
      [token.dispatchId]
    );
    if (!row) throw notFound("No encontramos la visita.");
    const settings = await loadSettings(db, token.roomId);
    const agents = await db.query<{ id: string; name: string }>(
      `SELECT a.id, a.name FROM room_membership m JOIN agent a ON a.id = m.principal_id
        WHERE m.room_id = $1 AND m.principal_type = 'agent' AND m.role = 'agent' ORDER BY a.name`,
      [token.roomId]
    );
    const vault = vaultOf(runtime);
    const credentials: Record<string, string> = {};
    for (const name of VOICE_SECRETS) {
      try {
        credentials[name] = await vault.reveal(db, token.orgId, name);
      } catch {
        // Sin secreto en el vault: el worker usa su entorno.
      }
    }
    return {
      dispatchId: token.dispatchId,
      role: row.role,
      status: row.status,
      room: { id: token.roomId, name: row.room_name, livekitRoom: await meetRoomName(db, row) },
      agent: { id: token.agentId, name: row.agent_name, role: row.agent_role },
      roomAgents: agents,
      settings,
      credentials,
      tokenExpiresAt: token.expiresAt
    };
  });

  api.post("/meet/worker/status", open, async (request) => {
    const token = await scoped(db, request, "meet.status");
    const body = statusBody.parse(request.body);
    await markDispatch(db, token.dispatchId, body.status, { type: "agent", id: token.agentId }, body.error);
    return { ok: true };
  });

  api.post("/meet/worker/transcript", open, async (request) => {
    const token = await scoped(db, request, "meet.transcript");
    const body = transcriptBody.parse(request.body);
    const settings = await loadSettings(db, token.roomId);
    if (!settings.transcriptionEnabled) throw new AppError(409, "transcription_disabled", "La transcripción está apagada en esta sala.");
    const segments = await db.tx(async (q) => {
      const session = await sessionFor(q, token);
      return addSegments(q, session, body.segments, new Map(), { type: "agent", id: token.agentId });
    });
    return { segments: segments.length };
  });

  api.post("/meet/worker/turn", open, async (request) => {
    const token = await scoped(db, request, "meet.turn");
    const body = turnBody.parse(request.body);
    const { job } = await db.tx(async (q) => {
      const session = await sessionFor(q, token);
      return runtime.queue.enqueueTx(q, {
        orgId: token.orgId,
        roomId: token.roomId,
        agentId: token.agentId,
        kind: MEET_VOICE_TURN_JOB,
        idempotencyKey: `voice:${token.dispatchId}:${body.key}`,
        maxAttempts: 1,
        payload: { sessionId: session.id, dispatchId: token.dispatchId, speakerName: body.speakerName ?? "Alguien", text: body.text, atMs: body.atMs ?? null }
      });
    });
    runtime.queue.wake();
    return turnOutcome(await waitForJob(runtime, job.id, meet.env.turnTimeoutMs));
  });

  api.get("/meet/worker/turn/:jobId", open, async (request) => {
    const token = await scoped(db, request, "meet.turn");
    const { jobId } = z.object({ jobId: z.string().uuid() }).parse(request.params);
    const job = await runtime.queue.get(jobId);
    if (!job || job.kind !== MEET_VOICE_TURN_JOB || job.agent_id !== token.agentId || job.room_id !== token.roomId) throw notFound("No encontramos el turno.");
    return turnOutcome(job);
  });

  api.post("/meet/worker/token/rotate", open, async (request) => {
    const token = await scoped(db, request, "meet.context");
    return db.tx((q) => rotateServiceToken(q, token, meet.env.serviceTokenTtlMinutes));
  });
}
