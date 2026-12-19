# Conector AWS (iteración A)

Una conexión por organización para siete servicios de AWS, con credenciales
temporales, listas permitidas y un solo flujo de punta a punta: la devolución de
una simulación clínica con datos sintéticos.

Esta iteración no aprovisiona nada en AWS, no gasta plata y no usa credenciales
reales. El CI corre con un doble de prueba (`test/aws-double.ts`); en `env=test`
sin doble, el transporte falla con `aws_transport_not_configured`.

## Qué se reutiliza (no se reescribe)

- `tools/service.ts` (`executeTool`): membresía, `room_tool_setting`, rol, matriz
  de permisos, aprobaciones (`tool_approval`), idempotencia por paso
  (`job_step_result`) y auditoría `tool_audit`.
- `jobs/queue.ts`: el flujo es el trabajo `aws.simulation_return`.
- `vault/service.ts`: el bootstrap y nada más. Nunca hay claves en la base, en el
  prompt ni en los registros.
- `llm/adapters/aws.ts` (`signV4`): firma SigV4 de todos los servicios.
- `llm/usage.ts`: la inferencia de Bedrock queda en `llm_usage`.
- El patrón de conexión + ruta + job + aprobación de `modules/google`.

## Seguridad

- **STS AssumeRole** con `ExternalId` propio (`agora-<22>`), generado por Ágora y
  fijo por conexión. La UI muestra la política de confianza con ese valor ya
  puesto y un principal de Ágora que se completa al probar la conexión
  (`sts:GetCallerIdentity` con el bootstrap).
- **Bootstrap en la bóveda** (`aws.<connectionId>.bootstrap`): access key del
  principal de Ágora, o un JSON `{ accessKeyId, secretAccessKey, sessionToken }`.
  Se revela sólo dentro de la tool y se borra del resultado con el `scrub` que ya
  existe.
- **Sesiones con vencimiento**: cache en memoria, renovación 60 s antes, error
  `aws_credentials_expired` cuando STS no puede renovar.
- **Destinos resueltos por el servidor**: las tools reciben `connectionId` y
  `runId`; nada de bucket, ARN, ruta, índice, tabla o región. El zod es `.strict()`,
  así que un destino extra es `invalid_args`. Cada adaptador valida el recurso
  contra la lista permitida antes de firmar.
- **Región fija por conexión**: una conexión por región (patrón `us-east-1`).
  El agente no puede cambiarla.
- **Herramientas apagadas por defecto**: `defaultEnabled: false` en las cinco
  tools. Se encienden al asignar capacidades a la sala y siguen pudiendo
  apagarse en Tools.
- **Aprobación**: `aws.return_draft` y `aws.return_normalize` la piden siempre
  (riesgo `external`). No hay aprobación por defecto para las lecturas.
- **Deshabilitar** bloquea corridas nuevas (`409 aws_connector_disabled`); las
  que ya corren terminan.
- **Auditoría**: `aws_call_audit` guarda actor, sala, conexión, operación,
  recurso lógico, latencia, resultado, código de error y `correlation_id`. Nunca
  payloads ni credenciales. `tool_audit` sigue registrando cada tool.

## Decisiones por servicio

| Servicio | Decisión | Firma / permisos |
| --- | --- | --- |
| S3 | `GetObject` sobre objetos bajo prefijos autorizados. Sin listado, sin bucket completo, bucket privado. | SigV4 `s3`; `s3:GetObject`, `s3:GetObjectAttributes` sobre `arn:aws:s3:::<bucket>/<prefijo>/*`. |
| OpenSearch | **Dominio administrado** (t3.small, 1 nodo, sin multi-AZ). Serverless tiene un mínimo de OCUs y sale caro para una demo. Búsqueda textual (`multi_match`), sin vectores. | SigV4 `es`, host `<dominio>.<región>.es.amazonaws.com`; `es:ESHttpGet` y `es:ESHttpPost` sobre `arn:aws:es:<región>:<cuenta>:domain/<dominio>/*`; la política de acceso del dominio repite la regla para `rubricas/_search` y el rol de Ágora. |
| Bedrock | Converse con un único modelo autorizado, por el transporte auditado. Sin cascada: si Bedrock falla, el paso falla (test `aws_bedrock_failed`, sin otra fila en `llm_usage`). | SigV4 `bedrock`; `bedrock:InvokeModel` sobre `foundation-model/<modelo>` y `inference-profile/<modelo>`. |
| API Gateway | Ruta fija con autenticación IAM, elegida por clave (`normalize_return`), no por URL del agente. | SigV4 `execute-api`; `execute-api:Invoke` sobre `arn:aws:execute-api:<región>:<cuenta>:<api>/<stage>/POST/<ruta>`. |
| Lambda | La función valida el esquema, normaliza, pide el puntaje y guarda el registro. **Ágora no tiene `lambda:InvokeFunction`**: la invoca API Gateway. No existe tool de invocación directa (test). | Rol propio; `lambda:InvokeFunction` desde API Gateway, `sagemaker:InvokeEndpoint`, `dynamodb:PutItem`/`GetItem`, `logs:*` sobre su log group. |
| SageMaker | Lambda invoca por SageMaker Runtime un endpoint autorizado con un clasificador chico. Sin endpoint, la corrida sigue `unscored`. No se aprovisiona ni se entrena nada. | SigV4 `sagemaker`, host `runtime.sagemaker.<región>.amazonaws.com`; `sagemaker:InvokeEndpoint` sobre `endpoint/<nombre>`, sólo en el rol de Lambda. |
| DynamoDB | Lambda guarda puntaje, estado y metadatos. Clave `pk = <orgId>#<runId>`, `sk = return`, escritura condicional `attribute_not_exists(pk)`: un reintento no duplica. Ágora sólo lee con `GetItem`. | SigV4 `dynamodb`, `x-amz-target: DynamoDB_20120810.*`; `dynamodb:GetItem` en el rol de Ágora y `PutItem`/`GetItem` en el de Lambda. |

### OpenSearch: por qué dominio administrado

Serverless cobra un mínimo de OCUs por colección y para una demo de un índice con
tres documentos no se justifica. El dominio administrado permite una instancia
chica, apagarlo o borrarlo sin arrastrar una colección, y la firma es la misma que
usa la documentación de AWS (`es`, no `aoss`). Si en la iteración B se elige
Serverless, cambia el servicio de firma a `aoss` y la política de acceso de datos
a `aoss:APIAccessAll`; el adaptador ya toma el host del dominio autorizado.

### SageMaker: receta reproducible

`SAGEMAKER_RECIPE` en `demo.ts` tiene los comandos de creación y borrado (model,
endpoint-config, endpoint, y el borrado en orden inverso). No se ejecuta desde
Ágora.

## Rutas

| Método y ruta | Notas |
| --- | --- |
| `GET/POST /aws/connections` · `PUT/DELETE /aws/connections/:id` | Admin. DELETE es baja lógica (`enabled = false`). |
| `GET /aws/connections/:id/policies` | Política de confianza (con ExternalId), permisos del rol de Ágora y del rol de Lambda. |
| `POST /aws/connections/:id/test` | Prueba de bajo impacto: `GetCallerIdentity` + `AssumeRole`. No escribe ni infiere; los servicios quedan «configurado, sin verificar». |
| `POST /aws/connections/:id/probe` | Prueba funcional explícita, sólo lecturas (S3 `HeadObject`, OpenSearch `_search size:0`, DynamoDB `DescribeTable`). Bedrock, API Gateway y Lambda quedan sin verificar hasta la puesta en marcha. |
| `GET /rooms/:roomId/aws` | Conexiones, recursos autorizados, capacidades asignadas, tools y últimas corridas. |
| `PUT /rooms/:roomId/aws/grants` | Owner. Servicios por conexión y agentes habilitados (vacío = todos). Enciende la tool de cada servicio. |
| `POST /rooms/:roomId/aws/runs` | 202 `{ run, jobId }`. Idempotente por `Idempotency-Key` o `requestKey`. |
| `GET /rooms/:roomId/aws/runs/:runId` | Corrida, pasos y auditoría de llamadas. |

## Flujo (`aws.simulation_return`)

1. `aws.scenario_read` — S3, prefijo autorizado.
2. `aws.rubric_search` — OpenSearch, índice autorizado, referencias `rubricas#<id>`.
3. `aws.return_draft` — Bedrock Converse (aprobación).
4. `aws.return_normalize` — API Gateway → Lambda → SageMaker → DynamoDB (aprobación).
5. `aws.record_read` — lee el registro por organización y ejecución.

Un fallo parcial de SageMaker deja la corrida `partial` con `warnings`. Un fallo
de un paso deja `failed` con los pasos anteriores guardados: el reintento no
repite S3, OpenSearch ni la escritura condicional.

## Fuera de esta iteración

IaC (Terraform/CDK), smoke test real opt-in, creación de recursos, despliegue del
endpoint de SageMaker y credenciales reales. Eso es la iteración B.

## Pruebas

```bash
cd server
npm run typecheck
npx vitest run test/aws-connector.test.ts test/aws-flow.test.ts
```

Ninguna prueba llama a AWS: `setAwsTransport(createAwsDouble())` reemplaza la red.

## Desarrollo local sin AWS

El doble vive en `double.ts` (lo comparten las pruebas y el servidor de desarrollo).

```bash
cd server
AWS_TRANSPORT=double npm run dev   # instala el doble al arrancar; nunca llama a AWS
AWS_TRANSPORT=none   npm run dev   # sin transporte: la corrida falla con aws_transport_not_configured
```

Ambos modos se ignoran con `NODE_ENV=production`. Con `none`, el primer paso de la
corrida (S3) falla de inmediato y la corrida queda `failed` con el mensaje, en vez
de quedar «en curso»: los errores de configuración no se reintentan, y si la cola
de trabajos agota los reintentos, `onFailed` cierra la corrida.
