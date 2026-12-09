/** Cliente HTTP del worker hacia Ágora (endpoints /api/v1/meet/worker/*), con rotación del token. */

export interface FetchResponse {
  status: number;
  text(): Promise<string>;
}
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<FetchResponse>;

export interface WorkerContext {
  dispatchId: string;
  role: "scribe" | "specialist";
  status: string;
  room: { id: string; name: string; livekitRoom: string };
  agent: { id: string; name: string; role: string };
  roomAgents: Array<{ id: string; name: string }>;
  settings: { transcriptionEnabled: boolean; agentSpeakPolicy: "addressed" | "push_to_talk"; recordingEnabled: boolean };
  credentials: Record<string, string>;
  tokenExpiresAt: string;
}

export interface Segment {
  key?: string;
  speakerIdentity: string;
  speakerName?: string;
  text: string;
  startMs?: number;
  endMs?: number;
}

export interface TurnResult {
  status: "answered" | "waiting_approval" | "failed" | "pending";
  jobId: string;
  text: string;
}

export class AgoraApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class AgoraClient {
  private token: string;
  private expiresAt: number;
  private readonly base: string;
  private readonly fetcher: FetchLike;
  private rotating: Promise<void> | null = null;

  constructor(options: { apiUrl: string; token: string; tokenExpiresAt: string }, fetcher: FetchLike = globalThis.fetch as unknown as FetchLike) {
    this.base = `${options.apiUrl.replace(/\/$/, "")}/api/v1`;
    this.token = options.token;
    this.expiresAt = Date.parse(options.tokenExpiresAt) || Date.now() + 3_600_000;
    this.fetcher = fetcher;
  }

  private async request<T>(method: string, path: string, body?: unknown, rotate = true): Promise<T> {
    if (rotate) await this.rotateIfNeeded();
    const response = await this.fetcher(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    const data = text ? (JSON.parse(text) as unknown) : null;
    if (response.status >= 400) {
      const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
      throw new AgoraApiError(response.status, error?.code ?? "http_error", error?.message ?? `Ágora respondió ${response.status}`);
    }
    return data as T;
  }

  /** Rota el token si le quedan menos de 10 minutos (una sola rotación a la vez). */
  async rotateIfNeeded(now = Date.now()): Promise<void> {
    if (this.expiresAt - now > 10 * 60_000) return;
    this.rotating ??= (async () => {
      try {
        const next = await this.request<{ token: string; expiresAt: string }>("POST", "/meet/worker/token/rotate", {}, false);
        this.token = next.token;
        this.expiresAt = Date.parse(next.expiresAt);
      } finally {
        this.rotating = null;
      }
    })();
    await this.rotating;
  }

  context() {
    return this.request<WorkerContext>("GET", "/meet/worker/context");
  }

  status(status: "joined" | "left" | "failed", error?: string) {
    return this.request<{ ok: boolean }>("POST", "/meet/worker/status", { status, ...(error ? { error } : {}) });
  }

  transcript(segments: Segment[]) {
    return this.request<{ segments: number }>("POST", "/meet/worker/transcript", { segments });
  }

  turn(input: { key: string; speakerIdentity: string; speakerName?: string; text: string; atMs?: number }) {
    return this.request<TurnResult>("POST", "/meet/worker/turn", input);
  }

  turnResult(jobId: string) {
    return this.request<TurnResult>("GET", `/meet/worker/turn/${encodeURIComponent(jobId)}`);
  }
}
