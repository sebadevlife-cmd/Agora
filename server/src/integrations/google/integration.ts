import type { RuntimeEnv } from "../../modules/jobs/env.ts";
import type { Runtime } from "../../modules/jobs/runtime.ts";
import type { GoogleApi } from "./api.ts";
import { GoogleConnections } from "./connections.ts";
import { LiveGoogle } from "./live.ts";
import { FakeGoogle } from "./mock.ts";
import { loadGoogleSettings, type GoogleSettings } from "./settings.ts";

export const GoogleJobs = {
  linkSync: "google.link_sync",
  driveChanges: "google.drive_changes",
  export: "google.export",
  meetImport: "google.meet_import",
  meetSummary: "google.meet_summary"
} as const;

/** Estado de la integración por instancia de la app (una por Runtime). */
export class GoogleIntegration {
  readonly connections: GoogleConnections;
  /** Sólo en modo mock: el Google falso, para demos y tests. */
  readonly fake: FakeGoogle | null;

  constructor(readonly runtime: Runtime, readonly settings: GoogleSettings, readonly api: GoogleApi) {
    this.fake = api instanceof FakeGoogle ? api : null;
    this.connections = new GoogleConnections(runtime.env, settings, api);
  }
}

const integrations = new WeakMap<RuntimeEnv, GoogleIntegration>();

export function initGoogle(runtime: Runtime, settings = loadGoogleSettings(process.env, runtime.ctx.config.env)): GoogleIntegration {
  let integration = integrations.get(runtime.env);
  if (!integration) {
    const api: GoogleApi = settings.mode === "mock" ? new FakeGoogle() : new LiveGoogle(settings);
    integration = new GoogleIntegration(runtime, settings, api);
    integrations.set(runtime.env, integration);
  }
  return integration;
}

/** Desde una tool (ctx.env) o un trabajo (runtime.env). */
export function googleFor(env: RuntimeEnv): GoogleIntegration {
  const integration = integrations.get(env);
  if (!integration) throw new Error("La integración con Google no está inicializada.");
  return integration;
}
