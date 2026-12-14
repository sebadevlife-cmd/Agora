import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { getKind, defaultBaseUrl } from "../src/modules/llm/kinds.ts";
import type { Connection } from "../src/modules/llm/types.ts";

export interface MockRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  raw: string;
  body: any;
}

export type MockHandler = (request: MockRequest, response: ServerResponse) => void | Promise<void>;

export interface MockServer {
  url: string;
  port: number;
  requests: MockRequest[];
  handle(handler: MockHandler): void;
  close(): Promise<void>;
}

/** Servidor HTTP local que imita a un proveedor; guarda cada pedido para inspeccionarlo. */
export async function mockServer(handler: MockHandler = (_req, res) => json(res, 404, { error: "sin handler" })): Promise<MockServer> {
  let current = handler;
  const requests: MockRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: any = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const request: MockRequest = { method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers, raw, body };
      requests.push(request);
      try {
        await current(request, res);
      } catch (error) {
        if (!res.headersSent) json(res, 500, { error: String(error) });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    handle(next) {
      current = next;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    })
  };
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** SSE: cada elemento es un objeto (data: JSON) o [evento, objeto]. */
export function sse(res: ServerResponse, events: Array<unknown | [string, unknown]>, done = true) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const item of events) {
    if (Array.isArray(item) && typeof item[0] === "string" && item.length === 2) res.write(`event: ${item[0]}\ndata: ${JSON.stringify(item[1])}\n\n`);
    else res.write(`data: ${JSON.stringify(item)}\n\n`);
  }
  if (done) res.write("data: [DONE]\n\n");
  res.end();
}

export function conn(kind: string, baseUrl: string, extra: Partial<Connection> = {}): Connection {
  const definition = getKind(kind)!;
  return {
    id: `test:${kind}`, orgId: null, kind, name: definition.displayName, protocol: extra.protocol ?? definition.protocol,
    baseUrl, locality: definition.locality, apiKey: "sk-test-SECRETO-123", options: {}, defaults: {},
    source: "env", enabled: true, timeoutMs: 5_000, ...extra
  };
}

export { defaultBaseUrl, getKind };

/** Respuesta chat/completions mínima. */
export const completion = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "chatcmpl-1", object: "chat.completion", model: "mock",
  choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
  usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
  ...extra
});
