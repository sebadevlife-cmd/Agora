import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { ApiClient } from "./helpers.ts";

export interface RuntimeClient extends ApiClient {
  put(url: string, payload?: unknown): Promise<LightMyRequestResponse>;
}

/** Cliente con PUT y DELETE sobre cualquier instancia de la app (también tras reiniciarla). */
export function client(app: FastifyInstance, cookie: string): RuntimeClient {
  const send = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as object }) });
  return {
    get: (url) => send("GET", url),
    post: (url, payload = {}, headers = {}) => send("POST", url, payload, headers),
    put: (url, payload = {}) => send("PUT", url, payload),
    delete: (url) => send("DELETE", url)
  };
}
