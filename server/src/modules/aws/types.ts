import type { Queryable } from "../../lib/db.ts";
import type { Principal } from "../../lib/principal.ts";
import type { RuntimeEnv } from "../jobs/env.ts";
import type { AwsService } from "./schema.ts";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface AwsSession {
  credentials: AwsCredentials;
  /** Epoch ms en que vencen las credenciales temporales. */
  expiresAt: number;
  assumedRoleArn: string;
}

export interface AwsBucketRule {
  name: string;
  prefixes: string[];
}

export interface AwsApiRoute {
  key: string;
  apiId: string;
  stage: string;
  method: "GET" | "POST";
  path: string;
  lambdaFunction: string;
}

export interface AwsAllowlist {
  buckets: AwsBucketRule[];
  opensearch?: { domainName: string; index: string };
  bedrock?: { modelId: string };
  apiRoutes: AwsApiRoute[];
  sagemakerEndpoints: string[];
  dynamodbTables: string[];
}

export interface AwsServiceCheck {
  service: AwsService;
  status: "conectado" | "configurado, sin verificar" | "error";
  verified: boolean;
  detail: string;
}

export interface AwsTestSummary {
  ok: boolean;
  at: string;
  latencyMs: number;
  principalArn: string | null;
  accountId: string | null;
  services: AwsServiceCheck[];
  error?: { code: string; message: string };
}

export interface AwsConnectionRow {
  id: string;
  org_id: string;
  name: string;
  region: string;
  role_arn: string;
  external_id: string;
  bootstrap_secret: string;
  principal_arn: string | null;
  enabled: boolean;
  services: Partial<Record<AwsService, boolean>>;
  allowlist: Partial<AwsAllowlist>;
  last_test: AwsTestSummary | null;
  created_by_type: string | null;
  created_by_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export type AwsRunStatus = "queued" | "running" | "succeeded" | "partial" | "failed";

export interface AwsRunStep {
  key: string;
  service: AwsService;
  toolId: string;
  status: "ok" | "error" | "skipped";
  summary: string;
  errorCode?: string;
  latencyMs: number;
  at: string;
}

export interface AwsRunRow {
  id: string;
  org_id: string;
  room_id: string;
  connection_id: string;
  request_key: string;
  correlation_id: string;
  status: AwsRunStatus;
  steps: AwsRunStep[];
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  created_by_type: string | null;
  created_by_id: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Contexto de una llamada: quién, dónde y con qué correlación. */
export interface AwsScope {
  db: Queryable;
  env: RuntimeEnv;
  orgId: string;
  roomId: string | null;
  runId: string | null;
  correlationId: string;
  principal: Principal;
}

/** Para dobles locales: el adaptador de API Gateway entrega el contexto al sustituto. */
export interface AwsLocalContext {
  scope: AwsScope;
  connection: AwsConnectionRow;
  allowlist: AwsAllowlist;
  session: AwsSession;
}
