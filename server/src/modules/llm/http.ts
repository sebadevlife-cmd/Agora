import { classifyHttpError, classifyNetworkError } from "./errors.ts";
import type { Connection } from "./types.ts";

export interface HttpRequest {
  method?: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Cuerpo ya serializado (p. ej. para firmar con SigV4 exactamente lo que se envía). */
  rawBody?: string;
  timeoutMs?: number;
}

export const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** Quita la credencial de cualquier texto antes de devolverlo o guardarlo. */
export const scrubber = (conn: Pick<Connection, "apiKey">) => (text: string) => {
  let out = text;
  for (const secret of [conn.apiKey]) if (secret && secret.length >= 6) out = out.split(secret).join("⟦SECRETO⟧");
  return out;
};

async function send(conn: Connection, request: HttpRequest): Promise<Response> {
  const body = request.rawBody ?? (request.body === undefined ? undefined : JSON.stringify(request.body));
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: request.method ?? (body === undefined ? "GET" : "POST"),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...request.headers },
      body,
      signal: AbortSignal.timeout(request.timeoutMs ?? conn.timeoutMs)
    });
  } catch (error) {
    throw classifyNetworkError(error, conn.kind);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // cuerpo no JSON
    }
    throw classifyHttpError(response.status, parsed, response.headers, scrubber(conn), conn.kind);
  }
  return response;
}

export async function requestJson<T = any>(conn: Connection, request: HttpRequest): Promise<T> {
  const response = await send(conn, request);
  const text = await response.text();
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch (error) {
    throw classifyNetworkError(Object.assign(new Error("respuesta no JSON"), { cause: { code: "invalid_json" } }), conn.kind);
  }
}

export async function requestStream(conn: Connection, request: HttpRequest): Promise<Response> {
  return send(conn, request);
}

async function* chunks(response: Response): AsyncGenerator<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export interface SseMessage {
  event: string;
  data: string;
}

/** Server-sent events: agrupa líneas data: por evento (también NDJSON si no hay prefijo). */
export async function* readSse(response: Response, provider?: string): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  const flush = function* () {
    if (data.length) yield { event, data: data.join("\n") };
    event = "message";
    data = [];
  };
  try {
    for await (const chunk of chunks(response)) {
      buffer += decoder.decode(chunk, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line === "") {
          yield* flush();
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
        else if (line.startsWith("{")) yield { event: "message", data: line };
      }
    }
  } catch (error) {
    throw classifyNetworkError(error, provider);
  }
  if (buffer.trim().startsWith("{")) data.push(buffer.trim());
  yield* flush();
}

export async function* readBinary(response: Response, provider?: string): AsyncGenerator<Uint8Array> {
  try {
    yield* chunks(response);
  } catch (error) {
    throw classifyNetworkError(error, provider);
  }
}
