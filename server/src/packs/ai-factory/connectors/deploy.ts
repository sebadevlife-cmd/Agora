import type { Queryable } from "../../../lib/db.ts";
import { forbidden } from "../../../lib/errors.ts";
import { httpJson, loadMock, saveMock, shortSha, type ConnectorMode } from "../mode.ts";

export interface DeployRequest {
  provider: "coolify" | "vercel" | "webhook";
  environment: string;
  repo?: string;
  ref?: string;
}

export interface Deployment {
  deploymentId: string;
  provider: DeployRequest["provider"];
  environment: string;
  ref: string | null;
  status: "queued" | "succeeded";
  url: string | null;
  mode: ConnectorMode;
}

/** Hooks de deploy (Coolify, Vercel Deploy Hooks o un webhook propio). */
export async function triggerLive(hookUrl: string, token: string | null, request: DeployRequest): Promise<Deployment> {
  const url = new URL(hookUrl);
  if (url.protocol !== "https:") throw forbidden("El hook de deploy tiene que ser HTTPS.");
  const { body } = await httpJson(url.toString(), {
    method: request.provider === "coolify" ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: request.provider === "coolify" ? undefined : JSON.stringify({ environment: request.environment, ref: request.ref, repo: request.repo })
  });
  const id = body?.job?.id ?? body?.deployments?.[0]?.deployment_uuid ?? body?.deployment_uuid ?? body?.id ?? "aceptado";
  return {
    deploymentId: String(id), provider: request.provider, environment: request.environment, ref: request.ref ?? null,
    status: "queued", url: body?.url ?? null, mode: "live"
  };
}

export async function triggerMock(db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }, orgId: string, key: string, request: DeployRequest): Promise<Deployment> {
  return db.tx(async (q) => {
    const existing = await loadMock<Deployment>(q, orgId, "deploy", key);
    if (existing) return existing;
    const id = `dep_${(await shortSha(orgId, key)).slice(0, 10)}`;
    const deployment: Deployment = {
      deploymentId: id, provider: request.provider, environment: request.environment, ref: request.ref ?? null,
      status: "succeeded", url: `https://${request.environment}.deploy.mock.agora.local/${id}`, mode: "mock"
    };
    await saveMock(q, orgId, "deploy", key, deployment);
    return deployment;
  });
}
