import { z } from "zod";

// Catálogo de servicios del conector. Cada uno se habilita por separado y tiene su
// propia lista permitida: el agente nunca elige destino (bucket, índice, ruta, tabla).
export const AWS_SERVICES = ["s3", "opensearch", "bedrock", "apigw", "lambda", "sagemaker", "dynamodb"] as const;
export type AwsService = (typeof AWS_SERVICES)[number];

export const serviceLabels: Record<AwsService, string> = {
  s3: "S3",
  opensearch: "OpenSearch",
  bedrock: "Bedrock",
  apigw: "API Gateway",
  lambda: "Lambda",
  sagemaker: "SageMaker",
  dynamodb: "DynamoDB"
};

export const REGION_PATTERN = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
export const ROLE_ARN_PATTERN = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]{1,200}$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const DOMAIN_PATTERN = /^[a-z][a-z0-9-]{2,27}$/;
const INDEX_PATTERN = /^[a-z][a-z0-9_]{0,254}$/;
const TABLE_PATTERN = /^[A-Za-z0-9_.-]{3,255}$/;
const FUNCTION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ENDPOINT_PATTERN = /^[A-Za-z0-9-]{1,63}$/;
const API_ID_PATTERN = /^[a-z0-9]{10}$/;

const prefixRule = z.string().trim().min(1).max(300)
  .refine((value) => !value.startsWith("/"), "El prefijo va sin barra inicial.");

export const allowlistSchema = z.object({
  buckets: z.array(z.object({
    name: z.string().regex(BUCKET_PATTERN, "El nombre del bucket no es válido."),
    prefixes: z.array(prefixRule).min(1).max(20)
  })).max(10).default([]),
  opensearch: z.object({
    domainName: z.string().regex(DOMAIN_PATTERN, "El nombre del dominio no es válido."),
    index: z.string().regex(INDEX_PATTERN, "El índice va en minúsculas, sin espacios.")
  }).optional(),
  bedrock: z.object({
    modelId: z.string().trim().min(3).max(200).refine((value) => !/\s/.test(value), "El id del modelo no lleva espacios.")
  }).optional(),
  apiRoutes: z.array(z.object({
    key: z.string().regex(/^[a-z][a-z0-9_]{2,40}$/, "La clave de la ruta va en minúsculas."),
    apiId: z.string().regex(API_ID_PATTERN, "El id de la API tiene 10 caracteres alfanuméricos."),
    stage: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "El stage no es válido."),
    method: z.enum(["GET", "POST"]),
    path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/, "La ruta empieza con / y no lleva parámetros."),
    lambdaFunction: z.string().regex(FUNCTION_PATTERN, "El nombre de la función no es válido.")
  })).max(10).default([]),
  sagemakerEndpoints: z.array(z.string().regex(ENDPOINT_PATTERN, "El nombre del endpoint no es válido.")).max(5).default([]),
  dynamodbTables: z.array(z.string().regex(TABLE_PATTERN, "El nombre de la tabla no es válido.")).max(5).default([])
});

export type AwsAllowlistInput = z.infer<typeof allowlistSchema>;

export const connectionInput = z.object({
  name: z.string().trim().min(2).max(80),
  region: z.string().regex(REGION_PATTERN, "Elegí una región de AWS válida."),
  roleArn: z.string().trim().regex(ROLE_ARN_PATTERN, "El ARN del rol no es válido (arn:aws:iam::<cuenta>:role/<nombre>)."),
  /** Credencial del principal de Ágora que asume el rol. Va cifrada a la bóveda. */
  bootstrap: z.string().min(20).max(4096).optional(),
  services: z.record(z.string(), z.boolean()).optional(),
  allowlist: allowlistSchema.partial().optional(),
  enabled: z.boolean().optional()
}).strict();

export const connectionUpdateInput = connectionInput.partial();

export const grantInput = z.object({
  connectionId: z.uuid(),
  services: z.array(z.enum(AWS_SERVICES)).max(AWS_SERVICES.length),
  agentIds: z.array(z.uuid()).max(50).optional()
}).strict();

export const runInput = z.object({
  connectionId: z.uuid(),
  /** Si no viene, se usa el encabezado Idempotency-Key; sin ninguno, no hay deduplicación. */
  requestKey: z.string().trim().min(1).max(100).optional()
}).strict();

export const probeInput = z.object({
  service: z.enum(AWS_SERVICES)
}).strict();

/** Lo que API Gateway entrega a la función Lambda. */
export const lambdaEventSchema = z.object({
  runId: z.uuid(),
  correlationId: z.string().min(4).max(120),
  scenarioId: z.string().min(1).max(200),
  draft: z.object({
    text: z.string().min(1).max(20_000),
    references: z.array(z.object({
      ref: z.string().max(300),
      title: z.string().max(300),
      excerpt: z.string().max(2_000)
    })).max(20)
  })
}).strict();

export type LambdaEvent = z.infer<typeof lambdaEventSchema>;
