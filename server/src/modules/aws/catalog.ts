import { AWS_SERVICES, type AwsService } from "./schema.ts";

/** Servicios que necesita el flujo de la devolución: todos, en una sola corrida. */
export const RUN_SERVICES: readonly AwsService[] = AWS_SERVICES;

/** Tools que habilita cada servicio en la sala. */
export const SERVICE_TOOL_IDS: Record<AwsService, string[]> = {
  s3: ["aws.scenario_read"],
  opensearch: ["aws.rubric_search"],
  bedrock: ["aws.return_draft"],
  apigw: ["aws.return_normalize"],
  lambda: ["aws.return_normalize"],
  sagemaker: ["aws.return_normalize"],
  dynamodb: ["aws.record_read"]
};

export const AWS_TOOL_IDS: string[] = [...new Set(Object.values(SERVICE_TOOL_IDS).flat())];
