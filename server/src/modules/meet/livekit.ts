import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../../lib/errors.ts";

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** Permisos de video de un access token de LiveKit (VideoGrant). */
export interface VideoGrant {
  room?: string;
  roomJoin?: boolean;
  roomAdmin?: boolean;
  roomRecord?: boolean;
  roomCreate?: boolean;
  roomList?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  canPublishSources?: string[];
  canUpdateOwnMetadata?: boolean;
  hidden?: boolean;
  agent?: boolean;
}

/** JWT HS256 con el formato de los access tokens de LiveKit. */
export function signLiveKitToken(apiKey: string, apiSecret: string, claims: Record<string, unknown>, ttlSeconds: number, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: apiKey, nbf: iat, iat, exp: iat + ttlSeconds, ...claims }));
  const signature = createHmac("sha256", apiSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export class InvalidSignatureError extends AppError {
  constructor(message = "La firma del webhook no es válida.") {
    super(401, "invalid_signature", message);
  }
}

/** Verifica un JWT HS256 emitido con la clave de API (iss) y el secreto. */
export function verifyLiveKitJwt(token: string, apiKey: string, apiSecret: string, now = Date.now()): Record<string, unknown> {
  const [header, payload, signature] = token.split(".");
  if (!header || !payload || !signature) throw new InvalidSignatureError();
  let head: { alg?: string };
  let claims: Record<string, unknown>;
  try {
    head = JSON.parse(Buffer.from(header, "base64url").toString());
    claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    throw new InvalidSignatureError();
  }
  if (head.alg !== "HS256") throw new InvalidSignatureError();
  const expected = Buffer.from(createHmac("sha256", apiSecret).update(`${header}.${payload}`).digest("base64url"));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new InvalidSignatureError();
  if (claims.iss !== apiKey) throw new InvalidSignatureError("El webhook no corresponde a esta clave de API.");
  const seconds = now / 1000;
  const leeway = 60;
  if (typeof claims.exp === "number" && claims.exp + leeway < seconds) throw new InvalidSignatureError("El webhook venció.");
  if (typeof claims.nbf === "number" && claims.nbf - leeway > seconds) throw new InvalidSignatureError("El webhook todavía no es válido.");
  return claims;
}

/** Evento de webhook de LiveKit (protojson, camelCase). */
export interface WebhookEvent {
  event: string;
  id?: string;
  createdAt?: string | number;
  room?: { sid?: string; name?: string; numParticipants?: number };
  participant?: { sid?: string; identity?: string; name?: string; metadata?: string; joinedAt?: string | number; kind?: string | number };
  egressInfo?: { egressId?: string; roomName?: string; status?: string | number; error?: string };
  track?: { sid?: string; type?: string | number; source?: string | number };
}

/**
 * Valida un webhook: Authorization trae un JWT firmado con el secreto cuya claim sha256
 * es el hash (base64) del cuerpo crudo.
 */
export function verifyWebhook(rawBody: string, authorization: string | undefined, apiKey: string, apiSecret: string, now = Date.now()): WebhookEvent {
  if (!authorization) throw new InvalidSignatureError("Falta la firma del webhook.");
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  const claims = verifyLiveKitJwt(token, apiKey, apiSecret, now);
  const hash = createHash("sha256").update(rawBody).digest("base64");
  if (claims.sha256 !== hash) throw new InvalidSignatureError("El cuerpo del webhook no coincide con la firma.");
  try {
    return JSON.parse(rawBody) as WebhookEvent;
  } catch {
    throw new InvalidSignatureError("El webhook no es JSON válido.");
  }
}

/** Firma un webhook como lo hace LiveKit (para tests y para el arnés local). */
export function signWebhook(rawBody: string, apiKey: string, apiSecret: string, now = Date.now()): string {
  return signLiveKitToken(apiKey, apiSecret, { sha256: createHash("sha256").update(rawBody).digest("base64") }, 300, now);
}

export interface LiveKitOptions {
  url: string;
  apiKey: string;
  apiSecret: string;
}

export interface DispatchInfo {
  id: string;
  agentName: string;
  room: string;
}

/** Cliente mínimo de la API Twirp de LiveKit (RoomService, AgentDispatchService, Egress). */
export class LiveKitApi {
  readonly httpUrl: string;

  constructor(readonly options: LiveKitOptions) {
    this.httpUrl = options.url.replace(/^ws/, "http").replace(/\/$/, "");
  }

  token(grant: VideoGrant, ttlSeconds = 60, extra: Record<string, unknown> = {}) {
    return signLiveKitToken(this.options.apiKey, this.options.apiSecret, { video: grant, ...extra }, ttlSeconds);
  }

  async call<T>(service: string, method: string, body: unknown, grant: VideoGrant, timeoutMs = 5000): Promise<T> {
    const res = await fetch(`${this.httpUrl}/twirp/livekit.${service}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token(grant)}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { msg?: string }).msg ?? message;
      } catch {
        // cuerpo no JSON
      }
      throw new AppError(502, "livekit_error", `LiveKit respondió ${res.status}: ${message}`, { status: res.status });
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async listParticipants(room: string) {
    const body = await this.call<{ participants?: Array<{ identity?: string; name?: string; joined_at?: string | number; joinedAt?: string | number }> }>(
      "RoomService", "ListParticipants", { room }, { room, roomAdmin: true }, 3000
    );
    return body.participants ?? [];
  }

  async createDispatch(room: string, agentName: string, metadata: string): Promise<DispatchInfo> {
    const body = await this.call<{ id?: string; agent_name?: string; agentName?: string; room?: string }>(
      "AgentDispatchService", "CreateDispatch", { room, agent_name: agentName, metadata }, { room, roomAdmin: true }
    );
    return { id: body.id ?? "", agentName: body.agent_name ?? body.agentName ?? agentName, room: body.room ?? room };
  }

  async deleteDispatch(room: string, dispatchId: string): Promise<void> {
    await this.call("AgentDispatchService", "DeleteDispatch", { dispatch_id: dispatchId, room }, { room, roomAdmin: true });
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    await this.call("RoomService", "RemoveParticipant", { room, identity }, { room, roomAdmin: true });
  }

  async startRoomCompositeEgress(room: string, output: Record<string, unknown>): Promise<string> {
    const body = await this.call<{ egress_id?: string; egressId?: string }>(
      "Egress", "StartRoomCompositeEgress", { room_name: room, layout: "speaker", audio_only: false, file_outputs: [output] }, { room, roomRecord: true }
    );
    return body.egress_id ?? body.egressId ?? "";
  }

  async stopEgress(room: string, egressId: string): Promise<void> {
    await this.call("Egress", "StopEgress", { egress_id: egressId }, { room, roomRecord: true });
  }
}
