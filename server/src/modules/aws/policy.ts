import { AWS_SERVICES, serviceLabels, type AwsService } from "./schema.ts";
import type { AwsAllowlist, AwsConnectionRow } from "./types.ts";

// Plantillas IAM. No crean nada: se muestran en la UI para copiar en la cuenta
// del cliente. La política de confianza queda atada al principal de Ágora y al
// ExternalId de esta conexión; la ejecución de Lambda tiene su propio rol.

export interface PolicyStatement {
  Sid: string;
  Effect: "Allow" | "Deny";
  Action: string[];
  Resource: string[];
  Condition?: Record<string, unknown>;
}

export interface PolicyDocument {
  Version: "2012-10-17";
  Statement: PolicyStatement[];
}

export const AGORA_PRINCIPAL_PLACEHOLDER = "arn:aws:iam::<cuenta-de-Agora>:role/<rol-de-Agora>";

export const accountOf = (roleArn: string): string => /^arn:aws:iam::(\d{12}):/.exec(roleArn)?.[1] ?? "000000000000";

const trimSlash = (value: string) => value.replace(/\/+$/, "");

const bucketResource = (bucket: string, prefix: string) =>
  `arn:aws:s3:::${bucket}/${trimSlash(prefix)}${prefix.endsWith("/") ? "*" : "/*"}`;

export interface ServicePermission {
  service: AwsService;
  label: string;
  actions: string[];
  resources: string[];
  /** Quién ejecuta la acción: el rol que Ágora asume o el rol propio de Lambda. */
  grantedTo: "agora" | "lambda";
  note: string;
}

/** Permisos por servicio, con el recurso permitido ya armado. */
export function servicePermissions(conn: Pick<AwsConnectionRow, "region" | "role_arn">, allowlist: AwsAllowlist): ServicePermission[] {
  const account = accountOf(conn.role_arn);
  const region = conn.region;
  const byService = new Map<AwsService, ServicePermission>();
  const add = (permission: ServicePermission) => byService.set(permission.service, permission);

  add({
    service: "s3", label: serviceLabels.s3, grantedTo: "agora",
    actions: ["s3:GetObject", "s3:GetObjectAttributes"],
    resources: allowlist.buckets.flatMap((bucket) => bucket.prefixes.map((prefix) => bucketResource(bucket.name, prefix))),
    note: "Sólo objetos bajo los prefijos autorizados. El bucket debe ser privado y sin listado."
  });
  if (allowlist.opensearch) {
    add({
      service: "opensearch", label: serviceLabels.opensearch, grantedTo: "agora",
      actions: ["es:ESHttpGet", "es:ESHttpPost"],
      resources: [`arn:aws:es:${region}:${account}:domain/${allowlist.opensearch.domainName}/*`],
      note: `Dominio administrado con SigV4 (servicio «es»). La política de acceso del dominio repite esta regla para el índice «${allowlist.opensearch.index}».`
    });
  }
  if (allowlist.bedrock) {
    add({
      service: "bedrock", label: serviceLabels.bedrock, grantedTo: "agora",
      actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      resources: [
        `arn:aws:bedrock:${region}::foundation-model/${allowlist.bedrock.modelId}`,
        `arn:aws:bedrock:${region}:${account}:inference-profile/${allowlist.bedrock.modelId}`
      ],
      note: "Converse con un único modelo autorizado. Sin modelos de otros proveedores en la cadena."
    });
  }
  const apiRoute = allowlist.apiRoutes[0];
  if (apiRoute) {
    add({
      service: "apigw", label: serviceLabels.apigw, grantedTo: "agora",
      actions: ["execute-api:Invoke"],
      resources: allowlist.apiRoutes.map((route) => `arn:aws:execute-api:${region}:${account}:${route.apiId}/${route.stage}/${route.method}${route.path}`),
      note: "Ruta fija con autenticación IAM. Ágora elige la ruta por clave; el agente nunca manda una URL."
    });
    add({
      service: "lambda", label: serviceLabels.lambda, grantedTo: "lambda",
      actions: ["lambda:InvokeFunction"],
      resources: allowlist.apiRoutes.map((route) => `arn:aws:lambda:${region}:${account}:function:${route.lambdaFunction}`),
      note: "La invoca API Gateway con su propio permiso. Ágora no tiene lambda:InvokeFunction y el agente no invoca la función."
    });
  }
  if (allowlist.sagemakerEndpoints.length) {
    add({
      service: "sagemaker", label: serviceLabels.sagemaker, grantedTo: "lambda",
      actions: ["sagemaker:InvokeEndpoint"],
      resources: allowlist.sagemakerEndpoints.map((endpoint) => `arn:aws:sagemaker:${region}:${account}:endpoint/${endpoint}`),
      note: "La invoca Lambda por SageMaker Runtime. Ágora no tiene permisos sobre el endpoint."
    });
  }
  if (allowlist.dynamodbTables.length) {
    add({
      service: "dynamodb", label: serviceLabels.dynamodb, grantedTo: "lambda",
      actions: ["dynamodb:PutItem", "dynamodb:GetItem"],
      resources: allowlist.dynamodbTables.map((table) => `arn:aws:dynamodb:${region}:${account}:table/${table}`),
      note: "Escritura condicional (attribute_not_exists) por organización y ejecución. Ágora sólo lee el resultado, con GetItem."
    });
  }
  return AWS_SERVICES.flatMap((service) => {
    const permission = byService.get(service);
    return permission ? [permission] : [];
  });
}

const statementsFor = (permissions: ServicePermission[], grantedTo: "agora" | "lambda"): PolicyStatement[] =>
  permissions
    .filter((permission) => permission.grantedTo === grantedTo && permission.resources.length)
    .map((permission, index) => ({
      Sid: `Agora${permission.service.replace(/[^A-Za-z]/g, "").replace(/^./, (ch) => ch.toUpperCase())}${index}`,
      Effect: "Allow",
      Action: permission.actions,
      Resource: permission.resources
    }));

/** Lo que Ágora puede hacer con credenciales temporales del rol asumido. */
export function connectionPolicy(conn: Pick<AwsConnectionRow, "region" | "role_arn">, allowlist: AwsAllowlist): PolicyDocument {
  const permissions = servicePermissions(conn, allowlist);
  const statements = statementsFor(permissions, "agora");
  // DynamoDB: Ágora sólo lee el registro que escribió Lambda.
  if (allowlist.dynamodbTables.length) {
    const account = accountOf(conn.role_arn);
    statements.push({
      Sid: "AgoraDynamoRead",
      Effect: "Allow",
      Action: ["dynamodb:GetItem"],
      Resource: allowlist.dynamodbTables.map((table) => `arn:aws:dynamodb:${conn.region}:${account}:table/${table}`)
    });
  }
  return { Version: "2012-10-17", Statement: statements };
}

/** Rol propio de la función: no comparte nada con el rol que asume Ágora. */
export function lambdaRolePolicy(conn: Pick<AwsConnectionRow, "region" | "role_arn">, allowlist: AwsAllowlist): PolicyDocument {
  const account = accountOf(conn.role_arn);
  const statements = statementsFor(servicePermissions(conn, allowlist), "lambda");
  statements.push({
    Sid: "LambdaLogs",
    Effect: "Allow",
    Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
    Resource: [`arn:aws:logs:${conn.region}:${account}:log-group:/aws/lambda/*`]
  });
  return { Version: "2012-10-17", Statement: statements };
}

export interface PolicyView {
  externalId: string;
  principalArn: string | null;
  principalPlaceholder: string;
  trust: Record<string, unknown>;
  connection: PolicyDocument;
  lambdaRole: PolicyDocument;
  permissions: ServicePermission[];
}

export function policyView(conn: AwsConnectionRow, allowlist: AwsAllowlist): PolicyView {
  const principalArn = conn.principal_arn;
  const trust = {
    Version: "2012-10-17",
    Statement: [{
      Sid: "AgoraAssumeRole",
      Effect: "Allow",
      Principal: { AWS: principalArn ?? AGORA_PRINCIPAL_PLACEHOLDER },
      Action: "sts:AssumeRole",
      Condition: { StringEquals: { "sts:ExternalId": conn.external_id } }
    }]
  };
  return {
    externalId: conn.external_id,
    principalArn,
    principalPlaceholder: AGORA_PRINCIPAL_PLACEHOLDER,
    trust,
    connection: connectionPolicy(conn, allowlist),
    lambdaRole: lambdaRolePolicy(conn, allowlist),
    permissions: servicePermissions(conn, allowlist)
  };
}
