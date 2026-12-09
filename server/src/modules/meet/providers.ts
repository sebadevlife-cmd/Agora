import { z } from "zod";
import { LiveKitApi, signLiveKitToken, type VideoGrant } from "./livekit.ts";

export { signLiveKitToken } from "./livekit.ts";

export interface JoinInput {
  roomName: string;
  /** "<human|agent>:<uuid>" o "guest:<link>:<rand>": permite mapear participantes a Ágora. */
  identity: string;
  displayName: string;
  canPublish: boolean;
  /** Permisos extra o más acotados (invitados, agentes). */
  grant?: Partial<VideoGrant>;
  metadata?: Record<string, unknown>;
  ttlSeconds?: number;
}

export interface JoinInfo {
  joinUrl: string;
  token?: string;
  serverUrl?: string;
  expiresAt?: string;
}

export interface ProviderParticipant {
  identity: string;
  name: string;
  joinedAt: string | null;
}

/** Proveedor de la reunión permanente de cada sala. */
export interface MeetProvider {
  readonly kind: "livekit" | "jitsi";
  /** Cliente de la API de LiveKit (dispatch de agentes, egress); sólo con LiveKit. */
  readonly api?: LiveKitApi;
  join(input: JoinInput): Promise<JoinInfo>;
  /** Participantes conectados según el servidor de medios; null si el proveedor no lo sabe. */
  participants(roomName: string): Promise<ProviderParticipant[] | null>;
}

const envSchema = z.object({
  LIVEKIT_URL: z.string().url().optional(),
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  LIVEKIT_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(24 * 3600).default(3600),
  LIVEKIT_JOIN_URL: z.string().optional(),
  MEET_JITSI_BASE: z.string().url().default("https://meet.jit.si")
});

export function liveKitProvider(options: { url: string; apiKey: string; apiSecret: string; ttlSeconds: number; joinUrlTemplate?: string }): MeetProvider {
  const api = new LiveKitApi(options);
  const template = options.joinUrlTemplate ?? "https://meet.livekit.io/custom?liveKitUrl={url}&token={token}";
  return {
    kind: "livekit",
    api,
    async join(input) {
      const ttl = input.ttlSeconds ?? options.ttlSeconds;
      const video: VideoGrant = {
        room: input.roomName,
        roomJoin: true,
        canPublish: input.canPublish,
        canSubscribe: true,
        canPublishData: input.canPublish,
        canUpdateOwnMetadata: false,
        ...input.grant
      };
      const token = signLiveKitToken(options.apiKey, options.apiSecret, {
        sub: input.identity,
        name: input.displayName,
        video,
        ...(input.metadata ? { metadata: JSON.stringify(input.metadata) } : {})
      }, ttl);
      return {
        token,
        serverUrl: options.url,
        joinUrl: template.replace("{url}", encodeURIComponent(options.url)).replace("{token}", encodeURIComponent(token)),
        expiresAt: new Date(Date.now() + ttl * 1000).toISOString()
      };
    },
    async participants(roomName) {
      try {
        const list = await api.listParticipants(roomName);
        return list.map((p) => {
          const joined = p.joined_at ?? p.joinedAt;
          return { identity: p.identity ?? "", name: p.name ?? p.identity ?? "", joinedAt: joined ? new Date(Number(joined) * 1000).toISOString() : null };
        });
      } catch (error) {
        if ((error as { details?: { status?: number } }).details?.status === 404) return [];
        return null;
      }
    }
  };
}

/** Proveedor de desarrollo: una sala pública de Jitsi Meet por sala de Ágora. */
export function jitsiProvider(base = "https://meet.jit.si"): MeetProvider {
  const root = base.replace(/\/$/, "");
  return {
    kind: "jitsi",
    async join(input) {
      const display = encodeURIComponent(JSON.stringify(input.displayName));
      return { joinUrl: `${root}/${encodeURIComponent(input.roomName)}#userInfo.displayName=${display}` };
    },
    async participants() {
      return null;
    }
  };
}

export function createMeetProvider(env: NodeJS.ProcessEnv): MeetProvider {
  const parsed = envSchema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
  if (parsed.LIVEKIT_URL && parsed.LIVEKIT_API_KEY && parsed.LIVEKIT_API_SECRET) {
    return liveKitProvider({
      url: parsed.LIVEKIT_URL,
      apiKey: parsed.LIVEKIT_API_KEY,
      apiSecret: parsed.LIVEKIT_API_SECRET,
      ttlSeconds: parsed.LIVEKIT_TOKEN_TTL_SECONDS,
      joinUrlTemplate: parsed.LIVEKIT_JOIN_URL
    });
  }
  return jitsiProvider(parsed.MEET_JITSI_BASE);
}
