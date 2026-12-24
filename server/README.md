# Ágora · API (fase 0)

Base del backend de Ágora: organizaciones, espacio, salas, membresías, mensajes, piezas con revisiones, sesiones y eventos en tiempo real por SSE. Es greenfield: no depende de Agentitos.

Stack: TypeScript estricto (ESM, Node 20+), Fastify 5, PostgreSQL (o PGlite embebido), zod 4, `pg`, Vitest. Redis/BullMQ, almacenamiento S3 y LiveKit llegan en fases siguientes (ya están en `docker-compose.yml`).

## Puesta en marcha

```powershell
cd server
npm install
copy .env.example .env      # opcional
npm run seed                # migra y carga Estudio Norte + Taller Sur
npm run dev                 # http://127.0.0.1:4300
```

### Sin Docker (por defecto)

Si `DATABASE_URL` no está definida, la API usa **PGlite** (Postgres compilado a WebAssembly) con los datos en `server/.data/pglite`. PGlite admite una sola conexión por proceso: detené `npm run dev` antes de correr `seed`, `migrate` o `db:reset` sobre la misma carpeta.

### Con Docker

```powershell
docker compose up -d        # postgres, redis, minio
$env:DATABASE_URL = 'postgres://agora:agora@127.0.0.1:5432/agora'
npm run seed
npm run dev
```

### Scripts

| Script | Qué hace |
| --- | --- |
| `npm run dev` | API con recarga (tsx). En desarrollo aplica las migraciones al arrancar. |
| `npm run migrate` | Aplica migraciones pendientes. En producción se corre antes del deploy. |
| `npm run seed` | Migra y carga los datos de demostración si la base está vacía. |
| `npm run db:reset` | Borra todo, migra y vuelve a sembrar (nunca en producción). |
| `npm run db:restore -- --from <archivo.sql>` | Restaura una copia lógica en un PGlite nuevo, migrado; guarda la base anterior sin borrarla. Sin `--from` usa la copia diaria más reciente. |
| `npm run db:doctor` | Revisa migraciones, `message.seq`, secuencias, conteos y copias sin escribir en la base. |
| `npm run skills:sync` | Actualiza desde wondelai/skills las skills vendorizadas en `skills/wondelai/` y regenera `manifest.json`. Usá `--from <carpeta>` o `--ref <commit>`. |
| `npm run typecheck` | `tsc --noEmit` sobre `src` y `test`. |
| `npm test` | Vitest. Cada archivo usa un PGlite en memoria nuevo. |
| `npm run check` | Typecheck y suite completa. |
| `npm run build` / `start:dist` | Compila a `dist/` y lo ejecuta con Node. |
| `npm run db:wire` | Expone un PGlite en memoria por protocolo Postgres (puerto 54329) para probar el adaptador `pg` sin Docker. |

Para correr los tests contra Postgres real (o `db:wire`), definí `TEST_DATABASE_URL` y usá `npm test -- --no-file-parallelism`: cada archivo reinicia el esquema `public` de esa base.

### Usuarios de demostración

Contraseña: `SEED_PASSWORD` (por defecto `SEED_PASSWORD_REPLACE_ME`). En desarrollo también existe `POST /api/v1/auth/dev-login` con `{ "email": "..." }`.

- Estudio Norte: `seba@estudionorte.test` (admin, dueño de todas las salas), `julia@estudionorte.test`, `vale@estudionorte.test` (sin salas). Agentes Clara, Nico, Inés, Leo y Teo.
- Taller Sur (otra organización, para probar aislamiento): `ana@tallersur.test` y el agente Bruno.

## API `/api/v1`

Todas las rutas exigen la cookie `agora_session` (httpOnly, SameSite=Lax) salvo login. Los errores tienen la forma `{ "error": { "code", "message", "details?" } }` con mensajes en castellano.

| Método y ruta | Notas |
| --- | --- |
| `POST /auth/login` · `POST /auth/dev-login` · `POST /auth/logout` · `GET /auth/me` | Sesión por cookie; contraseñas con scrypt. |
| `GET /spaces/current` · `GET /spaces/current/directory` | Espacio de la organización y directorio de personas y agentes. |
| `GET /rooms?includeArchived=true` · `POST /rooms` | Salas donde participás. Crear departamentos requiere admin. |
| `GET /rooms/:roomId` · `POST /rooms/:roomId/archive` | Archivar: rol owner. Una sala archivada no admite escrituras (409 `room_archived`). |
| `GET/POST /rooms/:roomId/members` · `DELETE /rooms/:roomId/members/:type/:id` | Convocar: owner/editor. Quitar: owner o uno mismo. Nunca queda sin owner (409 `last_owner`). |
| `GET /rooms/:roomId/messages?before=&limit=` | Orden cronológico; `nextCursor` pide la página anterior. |
| `POST /rooms/:roomId/messages` | Requiere `Idempotency-Key` (encabezado o `idempotencyKey`). Reintento: 200 + `Idempotent-Replayed: true`. |
| `GET/POST /rooms/:roomId/artifacts` · `GET .../artifacts/:artifactId` | La pieza incluye `currentRevision`. |
| `GET .../revisions?before=&limit=` · `GET .../revisions/:revisionId` | Historial descendente por número. |
| `POST .../revisions` | `{ baseRevisionId, content, note?, title? }`. Si la base no es la vigente: 409 `revision_conflict` con `details.currentRevision`. |
| `POST .../revisions/:revisionId/restore` | Crea una revisión nueva con ese contenido (`restoredFromRevisionId`). `baseRevisionId` opcional. |
| `GET /rooms/:roomId/snapshot` | Estado consistente de la sala + `cursor`. |
| `GET /rooms/:roomId/events` | SSE. Ver abajo. |

**Acceso:** organización distinta, id inexistente y falta de membresía responden igual, con 404. Una persona miembro sin permiso para la acción recibe 403. Roles: `owner`, `editor`, `viewer` para personas; `agent` o `viewer` para agentes.

### Eventos y SSE

- Cada escritura visible inserta su evento en `event_outbox` **en la misma transacción** (`emit(q, ...)` en `src/lib/outbox.ts`). El `id` (bigserial) es el cursor.
- `emit` toma un advisory lock por sala hasta el COMMIT, así que los eventos de una sala se confirman en orden de id y un cursor por sala nunca se saltea nada.
- `EventDispatcher` (`src/lib/dispatcher.ts`) despierta con `LISTEN/NOTIFY` y además sondea cada `OUTBOX_POLL_MS`. Cada suscripción tiene su cursor: reanudar y recibir en vivo es el mismo camino.
- Al conectar: sin `Last-Event-ID` (o `?lastEventId=`) el primer evento es `snapshot`. Con cursor válido se reenvía lo pendiente. Si el cursor es inválido, está podado (`pruneOutbox` sube la marca de agua), es posterior al último evento o deja más de `SSE_MAX_REPLAY` eventos pendientes, se envía `snapshot` con `reason` y se sigue desde su `cursor`.
- Formato: `id: <cursor>`, `event: <tipo>`, `data: { id, type, roomId, payload, actor, createdAt }`. El latido (`: ping`) revalida sesión y membresía; una baja de la sala cierra el stream.
- Tipos actuales: `room.created`, `room.archived`, `room.member_added`, `room.member_removed`, `message.created`, `artifact.created`, `artifact.revision_created`, `soul.updated`, `soul.default_updated`, `drive.file_added`, `drive.file_removed`, `meet.participant_joined`, `meet.participant_left`.
- La instantánea suma `soul`, `drive: { files }` y `meet` (proveedor, nombre de sala, presentes).

### Superficie de sala: Soul, Drive y Meet

| Método y ruta | Notas |
| --- | --- |
| `GET /rooms/:roomId/soul` | Manifiesto vigente: `{ source: 'room'\|'org'\|'empty', version, markdown, fields, orgDefault }`. Si la sala no tiene uno propio hereda el de la organización (`version: 0`). |
| `PUT /rooms/:roomId/soul` | `{ baseVersion, markdown, fields? }`. Rol editor+ y solo personas. Si `baseVersion` no es la vigente: 409 `soul_conflict` con `details.current`. `fields`: `purpose`, `principles[]`, `rituals[{ name, cadence, description }]`, `qualityBar[]`, `voice`, `decisionRules[]`. |
| `DELETE /rooms/:roomId/soul` · `GET .../soul/versions` | Volver al manifiesto de la organización (owner). Historial descendente. |
| `GET/PUT /soul/default` | Manifiesto por defecto de la organización (PUT: admin). |
| `GET/POST /rooms/:roomId/drive/files?folder=&messageId=&artifactRevisionId=` | POST multipart (`file`, `folder?`, `messageId?`, `artifactRevisionId?`). Límite `DRIVE_MAX_MB` (413 `file_too_large`). |
| `GET/DELETE /rooms/:roomId/drive/files/:fileId` | Borrar: quien lo subió o un owner. |
| `GET .../files/:fileId/url?disposition=inline\|attachment` · `GET .../download` | URL firmada de vida corta (`DRIVE_URL_TTL_SECONDS`); `download` redirige (302). Con S3 es una URL prefirmada SigV4. HTML/SVG y tipos no seguros siempre se bajan como adjunto. |
| `POST .../files/:fileId/share` | `{ text?, idempotencyKey }`: publica un mensaje con el archivo adjunto. |
| `GET /drive/download/:fileId?exp=&disposition=&sig=` | Pública pero firmada (HMAC). 403 `invalid_signature`, 410 `link_expired`. |
| `GET /rooms/:roomId/meet` · `POST .../meet/join` · `POST .../meet/leave` | `{ provider: 'livekit'\|'jitsi', roomName, joinUrl, token?, serverUrl?, expiresAt?, participants, participantsSource }`. Con `LIVEKIT_*` firma un token por persona (los viewers no publican); si no, Jitsi en `https://meet.jit.si/agora-<org>-<sala>`. Ver [Meet con LiveKit](#meet-con-livekit-y-agentes-de-voz) para el resto de las rutas. |

- Adjuntos de mensajes: `POST /rooms/:roomId/messages` acepta `attachments: [{ kind: 'drive_file', fileId }]`; el servidor verifica que el archivo sea de la sala y completa nombre, tipo y tamaño (400 `invalid_attachment`).
- Para el runtime de agentes: `getSoulContext(q, { orgId, roomId })` (exportado desde `src/modules/soul/module.ts`) devuelve el manifiesto como texto listo para el prompt, y `getDrive()` (`src/modules/drive/routes.ts`) expone `saveBuffer` para guardar archivos generados.

### Runtime: agentes, tools, workflows y trabajos

| Método y ruta | Notas |
| --- | --- |
| `GET /rooms/:roomId/agents` | `{ agents: [{ id, slug, name, role, department, initials, color, membershipRole, hasOverrides, config }] }`. |
| `GET/PUT/DELETE /rooms/:roomId/agents/:agentId/config` | Config efectiva: `{ systemPrompt, model, temperature, knowledge[{ id, title, kind, content\|fileId\|url }], memory: { preferences[] }, toolIds[], methodology, routing, templateKey, overrides, sources, version }`. PUT (personas owner/editor) superpone campos a nivel sala; `null` vuelve a heredar; `DELETE` borra los ajustes de sala. Capas: base → plantilla → perfil de organización → sala. |
| `GET/PUT /agents/:agentId/profile` | Perfil de organización del agente (PUT: admin). |
| `POST /rooms/:roomId/agents/:agentId/tasks` · `GET /rooms/:roomId/agent-jobs` | Encola un pedido explícito (202 `{ job }`, `Idempotency-Key` opcional) y lista trabajos. |
| `GET /rooms/:roomId/tools` · `PUT .../tools/:toolId` | `{ id, name, description, category, risk: read\|write\|external\|publish, enabled, requiresApproval, config, customized }`. PUT `{ enabled?, requiresApproval?, config? }`: sólo owner. |
| `GET /rooms/:roomId/approvals?status=` · `POST .../approvals/:id/approve\|reject` | Aprobaciones de tools (personas owner/editor). `GET .../tool-audit`: auditoría (owner). |
| `GET /rooms/:roomId/workflows` · `GET/PUT/DELETE .../workflows/:workflowId` | Definición efectiva (sala > organización > plantilla). PUT guarda una versión de sala sin tocar la plantilla; DELETE vuelve a heredar. |
| `GET/POST .../workflows/:workflowId/runs` · `GET .../runs/:runId` | POST `{ inputs, idempotencyKey? }` (o header `Idempotency-Key`) → 201 `{ run }` con `steps[]`. |
| `POST .../runs/:runId/steps/:stepId/approve\|reject` · `POST .../runs/:runId/cancel` | Decide un `human_approval` o la aprobación de la tool de un `tool_call`. Todas las rutas de runs existen también como `/rooms/:roomId/runs/...`. |
| `GET/PUT /workflows/:workflowId` · `GET /workflows` | Capa de organización (PUT: admin). |
| `GET/PUT/DELETE /secrets/:name` · `GET /secrets` | Bóveda AES-256-GCM (admin). Nunca devuelve el valor. |

- Disparo: cada `message.created` de una persona se rutea (mención > palabras clave > afinidad con el tipo de pieza > primer agente en modo auto) y encola `agent.reply` con clave `reply:<messageId>`. Lo previo al primer arranque no dispara.
- Modelos: `auto` es el valor predeterminado. El gateway consulta el inventario de las conexiones activas, ordena modelos por tipo de tarea y capacidad y prueba los siguientes candidatos si hay un fallo. `rules` queda disponible como modo determinista explícito y se usa en las pruebas sin inferencia. Hacia la nube el contexto sale seudonimizado (`⟦EMAIL_1⟧`) y la respuesta se restaura.
- Trabajos: PostgreSQL `FOR UPDATE SKIP LOCKED` con lease, reintentos con backoff y resultados por paso (`job_step_result`) para que un reintento no repita efectos; con `REDIS_URL`, BullMQ sólo despacha (la verdad sigue en Postgres).
- Eventos: `agent.job_queued|started|progress|finished|failed`, `agent.config_updated`, `tool.approval_requested|approval_decided|setting_updated`, `workflow.run_started|step_updated|run_finished|definition_updated`. La instantánea suma `agentJobs` y `workflowRuns`.
- Packs: importá desde `src/modules/packs/index.ts` → `registerAgentTemplate`, `registerTool`, `registerWorkflowTemplate`, `registerContextProvider`, `registerModelProvider`, `registerJobHandler`, `onApprovalDecided`, `registerArtifactContent`, `registerPackSeed`. El cargador descubre `src/packs/<pack>/pack.ts` (export default `defineModule`) igual que los módulos; los seeds de packs corren después del seed base (en tests, sólo con `seedDemo(db, { packs: true })` o llamando al seed del pack).

### Modelos: proveedores, ruteo, uso y presupuestos (`src/modules/llm`)

Interfaz unificada (`complete`/`embed` en `gateway.ts`): chat con system/user/assistant/tool, streaming, tools, salida estructurada (JSON schema), imágenes y embeddings. Errores normalizados: `llm_auth`, `llm_rate_limit` (con `retryAfterMs`, que la cola respeta), `llm_context_length`, `llm_content_filter`, `llm_timeout`, `llm_unavailable`, `llm_bad_request`, `llm_budget`.

- Nativos: Anthropic, Gemini (AI Studio), Vertex AI, Bedrock (Converse/ConverseStream con SigV4 o API key), Cohere v2.
- OpenAI-compatibles (un solo adaptador con ajustes por proveedor): OpenAI, Azure OpenAI, Mistral, DeepSeek, xAI, Groq, Together, Fireworks, Perplexity, Z.ai (GLM), Kimi (Moonshot), Qwen (DashScope), OpenRouter, Inception (Mercury); locales Ollama, LM Studio, vLLM, llama.cpp, LocalAI, TGI y cualquier URL OpenAI-compatible. Z.ai y DeepSeek admiten además su endpoint Anthropic-compatible (`options.protocol: "anthropic"`).
- `GET /model-providers/kinds` lista los tipos con URL por defecto, regiones, notas y si se verificaron contra la documentación oficial (`verified`).

| Método y ruta | Notas |
| --- | --- |
| `GET /model-providers` · `GET /model-providers/:id` | Conexiones de la organización + las de entorno (`env:<tipo>`). Nunca devuelve la credencial (`hasCredential`, `secretName`). |
| `POST /model-providers` · `PUT/DELETE /model-providers/:id` | Admin. `{ kind, name?, baseUrl?, region?, locality?, apiKey?, secretName?, enabled?, options?, defaults: { model?, temperature?, maxTokens?, embeddingModel? } }`. `apiKey` se guarda cifrada en la bóveda (`llm-<nombre>`). |
| `POST /model-providers/:id/test` | Admin. Conectividad + lista de modelos; queda en `lastTest`/`discoveredModels`. |
| `POST /model-providers/discover-local` | Admin. "Detectar modelos locales": `{ hosts?: ["host[:puerto]"], save? }`; sondea 11434, 1234, 8000 y 8080 (`/api/tags`, `/info`, `/props`, `/v1/models`). |
| `GET /models?kind=&type=&available=` · `PUT /models` · `DELETE /models?kind=&id=` | Catálogo con capacidades (contexto, tools, visión, json, embeddings, streaming, razonamiento) y precio por 1M tokens; PUT/DELETE (admin) ajustan o agregan modelos de la organización. |
| `GET/PUT /model-routing` | PUT (admin) con la config completa o `{ routing, version }` (409 si cambió). |
| `GET /usage?groupBy=agent\|room\|provider\|model\|day&from&to&roomId&agentId` | Admin. Llamadas, errores, tokens, costo, latencia media, fallbacks. |
| `GET/POST /model-budgets` · `PUT/DELETE /model-budgets/:id` | Admin. `{ scope: org\|room\|agent, scopeId?, period: day\|month\|total, softLimitUsd?, hardLimitUsd?, hardAction: fallback_local\|block }`. |

- Referencias de modelo (config `model` del agente, paso `agent_task.model`, ruteo): `rules`, `<conexión>/<modelo>` (id o nombre de la conexión, o `env:<tipo>`), `<tipo>[:modelo]` (primera conexión de ese tipo), o el nombre de un perfil.
- Ruteo (`{ defaultModel, profiles: { nombre: { primary, fallbacks[], temperature?, maxTokens? } }, fallbacks[], taskTypes: { technical\|creative\|analysis\|summarization\|voice\|general: ref }, agents: { agentId: { <tipo de tarea>\|default: ref } }, rooms: { roomId: { localOnly } }, policy: { localPii: pseudonymize\|bypass, streaming? } }`). Precedencia: modelo del paso > ruteo del agente > `model` de la config del agente (si no es el heredado) > tipo de tarea > `defaultModel` > `AGENT_DEFAULT_MODEL`. El tipo de tarea sale de la plantilla/rol del agente o de `agent_task.taskType`.
- La cadena (primaria + fallbacks del perfil + fallbacks globales) se filtra: conexión habilitada y con credencial, residencia (`localOnly` saltea la nube), capacidades (sin tools/visión cuando hacen falta) y presupuesto. Se prueba en orden ante cualquier error del proveedor; si no queda nada, responde `rules`. Si todo falla, el trabajo se reintenta (respetando `retry-after`).
- PII: hacia la nube siempre seudonimizada; local/self_hosted también salvo `policy.localPii: "bypass"`, que no aplica si la sala exige seudonimizar por su política de datos.
- Uso: una fila en `llm_usage` por intento (tokens, latencia, costo con el precio del catálogo, fallback, si salió seudonimizado). Presupuestos: el aviso emite `llm.budget_warning` y el tope `llm.budget_exceeded` (una vez por período); con tope superado sólo quedan candidatos gratuitos (locales) o, con `block`, falla con `llm_budget`.
- Razonamiento (DeepSeek `reasoning_content`, thinking de Anthropic/Gemini, `<think>` locales): queda fuera de la respuesta, en el resultado del paso del trabajo (`job_step_result`), y se reenvía al proveedor cuando lo exige.
- Packs: `registerProviderKind`, `completeWithModels`, `embedWithModels` desde `src/modules/packs/index.ts`.

### La app web

`buildApp()` sirve `../dist` (o `WEB_DIR`) en `/` cuando la carpeta existe, así que con `npm run dev` la app completa queda en http://127.0.0.1:4300. La app detecta la API: si responde, pide ingresar (en desarrollo, botones de ingreso rápido) y trabaja en vivo con SSE; abierta con `node servir.mjs` o como `file://` sigue funcionando como demo local con `localStorage`.

## Estructura y convenciones

```text
server/
  migrations/NNNN_<modulo>_<descripcion>.sql
  src/
    app.ts                 buildApp(): plugins, errores, auth hook, carga de módulos
    server.ts              arranque HTTP
    lib/                   compartido: config, db, migrate, auth, access, outbox, dispatcher, errors, ids, people, principal, module(s)
    modules/<modulo>/
      module.ts            export default defineModule({ name, order, routes, roomSnapshot })
      routes.ts            HTTP + validación zod; arma el Actor con actorOf(request)
      service.ts           reglas de negocio, transacciones y emit()
      repo.ts              SQL del módulo
      events.ts            nombres de eventos del módulo
    seed/demo.ts           datos del prototipo, usando los servicios reales
    scripts/               migrate, seed, reset, pgwire
  test/                    Vitest; helpers.ts crea app + base sembrada
```

### Sumar un módulo

1. Creá `src/modules/<modulo>/module.ts` con `export default defineModule({ name: "<modulo>", order: 100, routes })`. El cargador (`src/lib/modules.ts`) lo descubre solo, sin tocar archivos compartidos.
2. Las rutas van bajo `/api/v1`. Toda ruta que cuelgue de una sala empieza por `requireRoomAccess(q, actor, roomId, accion)`. Si el recurso tiene id propio, filtralo además por `room_id` (o por `org_id`) en el SQL para que un id ajeno dé 404.
3. Los servicios reciben un `Actor` (`{ orgId, principal }`), no un request: así el runtime de agentes los reutiliza con `principal.type = "agent"`.
4. Escrituras visibles: `db.tx(async (q) => { ...; await emit(q, { orgId, roomId, type: "<modulo>.<verbo_en_pasado>", payload, actor }) })`. Declará los tipos en `events.ts`.
5. Si el módulo aporta estado a la sala (Soul, Drive, workflows...), implementá `roomSnapshot(q, scope)` y devolvé una clave propia (`{ soul: ... }`). La instantánea SSE la incluye sola.
6. Tipos de pieza nuevos: insertá la fila en `artifact_type` desde tu migración y, si querés validar contenido, `registerArtifactContent(tipo, esquemaZod)`.
7. Las rutas públicas se marcan con `{ config: { public: true } }`.

### Migraciones

- Archivo `NNNN_<modulo>_<descripcion>.sql`, aplicado en orden, cada uno en su transacción y registrado con checksum en `schema_migrations`. No se editan una vez aplicadas: se agrega otra.
- El runner rechaza nombres inválidos y números repetidos. Para trabajar en paralelo sin choques, cada línea de trabajo usa su rango:

| Rango | Uso |
| --- | --- |
| 0001–0099 | Núcleo (fase 0) |
| 0100–0199 | Superficie de sala: Soul, versiones, ajustes de mesa. **Tomado: 0100–0149 `soul`** (`0100_soul_manifesto`) |
| 0200–0299 | Drive y archivos. **Tomado: 0200–0249 `drive`** (`0200_drive_files`) |
| 0300–0399 | Runtime de agentes: prompts, conocimiento, secretos. **Tomado: 0300–0399 `vault` + `agents`** (`0301_vault_secrets`, `0302_agents_config`) |
| 0400–0499 | Tools y permisos de herramientas. **Tomado: 0400–0499 `tools`** (`0401_tools_registry`) |
| 0500–0599 | Workflows y jobs (idempotencia de pasos). **Tomado: 0500–0599 `jobs` + `workflows`** (`0501_jobs_queue`, `0502_workflows_engine`) |
| 0600–0699 | Meet, scheduler y auditoría. **Tomado: 0600–0619 `meet`** (`0600_meet_presence`) |
| 0700–0799 | Pack Marketing |
| 0800–0899 | Pack AI Factory. **Tomado: 0800–0801 `ai-factory`** (`0800_aifactory_artifact_types`, `0801_aifactory_mock_state`) |
| 0900–0999 | Packs de departamento livianos |
| 1000–1099 | Integración Google Workspace. **Tomado: 1000–1002 `google`** (`1000_google_connections`, `1001_google_drive_links`, `1002_google_exports_meetings`) |
| 1100–1199 | Meet con LiveKit, rutinas y permisos. **Tomado: 1100–1120** (`1100_meet_livekit`, `1110_schedules_routines`, `1120_permissions_matrix`) |
| 1200+ | Otras líneas de trabajo (de a 100) |

- Las tablas nuevas que cuelgan de una sala llevan `room_id uuid REFERENCES room (id) ON DELETE CASCADE`. Los principals se guardan como `<algo>_type` + `<algo>_id`. Los parámetros jsonb se pasan con `JSON.stringify` y `$n::jsonb`. Los `bigint` vuelven como string.

## Meet con LiveKit y agentes de voz

Sin `LIVEKIT_*` todo sigue en Jitsi (el panel lo abre en una pestaña). Con LiveKit, la llamada se embebe en el panel Meet (`dist/vendor/livekit-client.umd.js` + `dist/meet-call.js`) y la sala de LiveKit es `agora-<org>-<sala>`.

### LiveKit local en Windows

1. Bajá `livekit_<versión>_windows_amd64.zip` de [las releases de livekit](https://github.com/livekit/livekit/releases) (o `winget install LiveKit.LiveKitServer`) y dejá `livekit-server.exe` en el PATH.
2. `livekit-server --dev --bind 0.0.0.0` levanta el servidor en `ws://127.0.0.1:7880` con la clave `devkey` / `secret`.
3. En `server/.env`: `LIVEKIT_URL=ws://127.0.0.1:7880`, `LIVEKIT_API_KEY=devkey`, `LIVEKIT_API_SECRET=secret`, `AGORA_PUBLIC_URL=http://127.0.0.1:4300`.
4. Webhooks (presencia, inicio y fin de la reunión): creá `livekit.yaml` con
   ```yaml
   webhook:
     api_key: devkey
     urls: [http://127.0.0.1:4300/api/v1/meet/livekit/webhook]
   ```
   y arrancá con `livekit-server --dev --config livekit.yaml`. Sin webhooks, la presencia se consulta a la API de LiveKit (`participantsSource: "provider"`).
5. Grabación opcional: el servicio [Egress](https://docs.livekit.io/home/egress/overview/) aparte (Docker o binario) con los `S3_*` de Ágora.

**LiveKit Cloud**: creá un proyecto, copiá `LIVEKIT_URL` (`wss://<proyecto>.livekit.cloud`), `LIVEKIT_API_KEY` y `LIVEKIT_API_SECRET`, y en *Settings → Webhooks* apuntá a `https://<tu-dominio>/api/v1/meet/livekit/webhook` con esa misma clave. Egress ya viene incluido.

### Rutas

| Método y ruta | Notas |
| --- | --- |
| `GET/PUT /rooms/:roomId/meet/settings` | Privacidad por sala (owner): `transcriptionEnabled`, `scribeAutoJoin`, `recordingEnabled` + `recordingConsent` (obligatorio para grabar), `agentSpeakPolicy: addressed\|push_to_talk`, `retentionDays`. |
| `GET .../meet/sessions` · `GET .../meet/transcript?sessionId=` | Sesiones (inicio, fin, resumen, archivos) y transcripción por hablante. |
| `POST .../meet/end` · `POST .../meet/recording { action: start\|stop }` | Terminar la reunión (cierra la sesión y encola el resumen) y grabar con Egress. |
| `GET/POST .../meet/agents` · `DELETE .../meet/agents/:dispatchId` | Despacho explícito: `{ role: 'scribe' }` o `{ agentId, role: 'specialist' }`. 409 `livekit_required`, `transcription_disabled`; 400 `agent_not_in_room`. |
| `GET/POST .../meet/guests` · `DELETE .../meet/guests/:linkId` · `POST /meet/guest/join` | Enlaces de invitado firmados (`/invitado.html#<token>`), con vencimiento (`expiresInHours`, máx. `MEET_GUEST_MAX_HOURS`) y permisos acotados (`canPublish`, nunca datos). 410 `guest_link_expired`. |
| `POST /meet/livekit/webhook` | Público; verifica el JWT de LiveKit y el `sha256` del cuerpo. Idempotente por id de evento. |
| `/meet/worker/context\|status\|transcript\|turn\|turn/:jobId\|token/rotate` | Sólo para el worker, con su token de servicio (`Authorization: Bearer agsvc_…`). |

- Eventos: `meet.started`, `meet.finished`, `meet.participant_joined|left`, `meet.agent_invited|joined|left`, `meet.transcript_segment`, `meet.summary_ready`, `meet.recording_changed`, `meet.transcription_changed`, `meet.settings_updated`, `meet.guest_link_created`.
- En el chat, «invitá a Clara a la reunión» despacha a ese agente (tool `meet.invite_agent`, con la misma política de aprobación que cualquier tool).
- Al terminar (`room_finished` o `/meet/end`), el trabajo `meet.finalize` guarda `Reunión <fecha>.txt|.vtt|.json` en el Drive de la sala (carpeta *Reuniones*), arma el resumen (decisiones, tareas con responsable y fecha, preguntas abiertas) con el modelo del Escriba vía la capa de proveedores (seudonimizado) o, sin modelo, con reglas, publica el mensaje con los tres archivos y crea un acta (`meeting_minutes` si el tipo existe; si no, `document`). Cada paso es idempotente.

### Worker de voz (`../voice-agent`)

Proceso aparte sobre `@livekit/agents` (Node ≥ 22.6, corre `.ts` sin compilar):

```powershell
cd voice-agent
npm install
node src/worker.ts download-files   # modelos de Silero VAD
$env:LIVEKIT_URL="ws://127.0.0.1:7880"; $env:LIVEKIT_API_KEY="devkey"; $env:LIVEKIT_API_SECRET="secret"
node src/worker.ts dev
```

- Ágora despacha con metadata `{ orgId, roomId, agentId, role, dispatchId, apiUrl, token, policy, language }`. El token de servicio está acotado a ese despacho (scopes `context`, `status`, `transcript` y, para especialistas, `turn`), vence (`MEET_SERVICE_TOKEN_TTL_MINUTES`), el worker lo rota antes de que venza y se revoca cuando la reunión termina.
- Cadena: Silero VAD → STT por participante (cada frase queda atribuida a quien habló) → Ágora → TTS. El LLM nunca se llama desde el worker: el turno se resuelve con `runAgent` en Ágora, con las mismas tools, permisos y aprobaciones que en el chat (si una tool pide aprobación, el agente lo dice y sigue).
- **Escriba**: se presenta, transcribe y no habla más. **Especialista**: responde sólo si lo nombran («Clara, …») o con «Hablarle» (push-to-talk por canal de datos, tema `agora.ptt`).
- STT: Deepgram (`deepgram_api_key` / `DEEPGRAM_API_KEY`), OpenAI (`openai_api_key` / `OPENAI_API_KEY`) o whisper.cpp local (`WHISPER_URL`, API compatible con OpenAI). TTS: ElevenLabs (`elevenlabs_api_key` / `ELEVEN_API_KEY`), Cartesia (`cartesia_api_key` / `CARTESIA_API_KEY`), OpenAI o Piper local (`PIPER_URL`). Las claves salen primero de la bóveda de Ágora y después del entorno del worker; `STT_PROVIDER`, `TTS_PROVIDER`, `STT_MODEL`, `TTS_MODEL`, `TTS_VOICE` fuerzan la elección.
- Sin audio real: `node src/mock-harness.ts` (con la API corriendo y `LIVEKIT_URL=http://127.0.0.1:7880` apuntando al arnés) simula LiveKit, recibe el despacho, corre el mismo `MeetingBrain` con un guion y termina la reunión para ver el resumen.

## Rutinas (`src/modules/schedules`)

| Método y ruta | Notas |
| --- | --- |
| `GET /schedules` · `GET /schedules/preview?cron=&timezone=&count=` | Rutinas de la organización visibles para vos; próximas ejecuciones de una expresión. |
| `GET/POST /rooms/:roomId/schedules` · `GET/PUT/PATCH/DELETE .../schedules/:id` | `{ name, cron, timezone? (Europe/Madrid), target: { type: 'workflow', workflowId, inputs } \| { type: 'agent_task', agentId, instruction }, catchUp: skip\|run_once, overlap: skip\|allow, jitterSeconds }`. Editan owner y editor. |
| `POST .../schedules/:id/pause\|resume\|run` · `GET .../schedules/:id/runs` | Pausar, reanudar (parte de ahora, sin atrasos), ejecutar ya e historial con el estado del trabajo disparado. |

- Cron de 5 campos con nombres, rangos, pasos y macros (`@daily`…), evaluado en la zona IANA. Cambio de hora: una hora que no existe corre en el primer instante válido posterior (02:30 → 03:30); una hora repetida corre sólo la primera vez.
- Cada franja se registra una vez (`UNIQUE (schedule_id, slot_at)`) dentro de la misma transacción que avanza `next_run_at` y encola el trabajo `schedule.fire` con clave `schedule:<id>:<franja>`: ni pulsos paralelos ni un reinicio a mitad de camino disparan dos veces.
- Franjas perdidas (atraso mayor a `SCHEDULER_GRACE_SECONDS`): `skip` las anota como `skipped_catch_up`; `run_once` corre una sola vez la última. `overlap: skip` anota `skipped_overlap` si la ejecución anterior sigue activa (incluso esperando una aprobación). El desfase (`jitterSeconds`) es determinista por franja.
- El pulso corre en proceso cada `SCHEDULER_TICK_MS`; con `REDIS_URL`, un job scheduler repetible de BullMQ. Se suma la poda del outbox y la retención de transcripciones como mantenimiento.
- Evento `schedule.triggered` (además de `schedule.created|updated|deleted`). El seed migra las rutinas del sistema anterior a los workflows de los packs que existan (las que no tienen workflow se omiten con aviso).

## Permisos y auditoría (`src/modules/permissions`)

- Capacidades: cada tool exige `<dominio>.<riesgo>` (p. ej. `crm.write`), más las sensibles que detectan patrones (`email.send`, `ads.publish`, `billing.manage`, `code.merge`, `deploy.production`) y las que declare el pack con `registerToolCapabilities(toolId, [...])`.
- Matriz: reglas `allow|deny` por sujeto (`any`, `org_role`, `room_role`, `approver_role`, `user`, `agent`), capacidad (con comodín `crm.*` o `*`) y alcance (organización o sala). Gana la más específica (sujeto, luego sala, luego capacidad exacta); a igual especificidad, `deny`. Sin reglas, se permite: la matriz sólo restringe. Se evalúa en cada ejecución de tool, después de la membresía y la habilitación de la sala (`capability_denied`, auditado).
- Aprobaciones: políticas por tool o capacidad con rol requerido (`approverRole`) y N de M (`minApprovals`). Cada voto queda en `tool_approval_vote`; un rechazo decide en el acto.

| Método y ruta | Notas |
| --- | --- |
| `GET /permissions` · `PUT /permissions` | Admin. `{ capabilities, tools, grants, approvalPolicies, approverRoles }`; el PUT reemplaza las secciones enviadas. |
| `POST /permissions/check` | Admin. Simula `{ principal, roomId?, capability \| toolId }` y devuelve la regla que decide. |
| `GET /audit?roomId=&toolId=&actorType=&actorId=&status=&from=&to=&before=&limit=&format=csv` | Admin. Auditoría de tools de toda la organización; `format=csv` (UTF-8 con BOM, celdas protegidas contra fórmulas). |
| `GET /rooms/:roomId/approvals/:approvalId/votes` | Votos y política aplicada. |

## Google Workspace

El conector vive en `src/integrations/google/` y se monta desde `src/modules/google/module.ts`. Cada organización conecta sus cuentas; los agentes nunca tienen credenciales propias: actúan **en nombre de una persona** de la sala (la que les encargó el trabajo, o la configurada en `actAsUserId` del agente).

### Modo simulado

Sin `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (y siempre en tests) corre contra un Google falso en memoria (`mock.ts`): pantalla de consentimiento propia en `/api/v1/integrations/google/mock/consent`, carpetas, documentos, Gmail, Calendar, Meet y contactos de ejemplo, con permisos por persona. `GOOGLE_MODE=mock` lo fuerza; `GOOGLE_MODE=live` exige credenciales.

### Configurar un proyecto de Google Cloud

1. Creá (o elegí) un proyecto en [Google Cloud Console](https://console.cloud.google.com/).
2. **APIs y servicios → Biblioteca**: habilitá sólo las que vayas a usar: Google Drive API, Google Docs API, Google Sheets API, Google Slides API, Gmail API, Google Calendar API, Google Meet REST API, People API (contactos y directorio).
3. **Pantalla de consentimiento OAuth**: tipo *Interno* si todo pasa dentro de tu Workspace (evita la verificación de Google); *Externo* necesita verificación para los permisos sensibles y restringidos (Gmail, Drive completo). Cargá nombre, correo de soporte y dominio autorizado.
4. **Credenciales → Crear ID de cliente OAuth → Aplicación web**. URI de redirección autorizado: `https://<tu-dominio>/api/v1/integrations/google/oauth/callback` (en local: `http://127.0.0.1:4300/api/v1/integrations/google/oauth/callback`).
5. Opcional, **cuenta de servicio con delegación de todo el dominio**: creá la cuenta, generá una clave JSON y, en la consola de administración de Workspace (*Seguridad → Controles de API → Delegación de todo el dominio*), autorizá su Client ID con los scopes que vayas a usar. Después un admin de Ágora la carga con `POST /integrations/google/connect` (`method: "service_account"`). Sólo actúa como personas del dominio indicado y sólo con los permisos que configuró la administración.
6. Para Drive push (opcional): `GOOGLE_WEBHOOK_URL` público con HTTPS y dominio verificado. Sin eso, los cambios se toman por sondeo periódico.

### Permisos por función (se piden de a poco)

Al conectar se piden sólo los de las funciones elegidas (`?features=drive_read,calendar_read`); si una tool necesita otro, responde 409 `google_scope_missing` con el enlace para sumarlo.

| Función | Scope |
| --- | --- |
| `drive_read` (vincular e indexar) | `drive.readonly` |
| `drive_write` (exportar, guardar, compartir) | `drive.file` (sólo archivos que crea Ágora) |
| `gmail_read` | `gmail.readonly` |
| `gmail_compose` (borradores) | `gmail.compose` |
| `gmail_send` | `gmail.send` |
| `calendar_read` | `calendar.readonly` |
| `calendar_write` (eventos con Meet) | `calendar.events` |
| `meet_read` (transcripciones) | `meetings.space.readonly` |
| `contacts_read` | `contacts.readonly`, `directory.readonly` |

Siempre se suman `openid email profile` para identificar la cuenta.

### Variables de entorno

| Variable | Uso |
| --- | --- |
| `GOOGLE_MODE` | `auto` (por defecto: real si hay credenciales y no es test), `mock` o `live` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Cliente OAuth web |
| `PUBLIC_BASE_URL` | URL pública de Ágora (por defecto `http://127.0.0.1:4300`); arma el callback y los enlaces a salas |
| `GOOGLE_REDIRECT_URI` | Si el callback no es `${PUBLIC_BASE_URL}/api/v1/integrations/google/oauth/callback` |
| `GOOGLE_WEBHOOK_URL` | Destino de las notificaciones push de Drive (si falta, sólo sondeo) |
| `GOOGLE_SYNC_INTERVAL_MS` | Cada cuánto se consulta la Changes API (300000) |
| `GOOGLE_MAX_ITEMS_PER_LINK`, `GOOGLE_MAX_DEPTH`, `GOOGLE_MAX_FILE_MB` | Límites del recorrido e indexado (500, 5, 20) |
| `GOOGLE_CONVERT_OFFICE` | Convertir PDF/Office a Doc temporal para extraer texto (`true`) |
| `VAULT_MASTER_KEY` | Obligatoria en producción: cifra los refresh tokens y la clave de la cuenta de servicio |

### Endpoints

- `GET /integrations/google/status` · `GET /integrations/google/oauth/start?features=&redirect=` (302 a Google; `format=json` devuelve la URL) · `GET /integrations/google/oauth/callback` · `POST /integrations/google/connect` · `DELETE /integrations/google/connection` · `DELETE /integrations/google/service-account` (admin) · `POST /integrations/google/webhooks/drive` (público, valida canal y token).
- Sala: `GET|POST /rooms/:id/google/links`, `GET|DELETE /rooms/:id/google/links/:linkId`, `POST /rooms/:id/google/links/:linkId/refresh`, `GET /rooms/:id/google/search?q=` (fragmentos con cita), `GET /rooms/:id/google/browse`, `POST /rooms/:id/artifacts/:artifactId/google-export` (trabajo con aprobación), `GET /rooms/:id/google/exports`, `GET /rooms/:id/google/meetings`, `POST /rooms/:id/google/meetings/import`.
- Eventos: `google.connected`, `google.disconnected`, `google.link_added`, `google.link_removed`, `google.sync_finished`, `google.file_indexed`, `google.file_removed`, `google.export_finished`, `google.meeting_created`, `google.meeting_imported`.

### Drive vinculado, no sincronizado

- Se vinculan carpetas, archivos o unidades compartidas **con los permisos de quien vincula**; el contenido no se copia al Drive de la sala: se extrae texto (Docs como markdown, Sheets como CSV, Slides por diapositiva, PDF/Office convertidos, texto plano; PDF y Office necesitan además `drive_write` porque la conversión es una copia temporal, si no quedan como `unsupported`) y se parte en fragmentos con id de documento, revisión, ancla (título, página, diapositiva o filas) y enlace.
- Los agentes lo ven como contexto citado (`[n]` + enlace) y con la tool `google_drive.search`. Sólo se busca en los vínculos de la sala.
- Refresco incremental con la Changes API (`pageToken` por cuenta) en un trabajo periódico y, si hay `GOOGLE_WEBHOOK_URL`, por push. Lo borrado, enviado a la papelera o **dejado de compartir** con quien vinculó sale del índice. Si esa persona se va de la sala o desconecta su cuenta, sus vínculos dejan de verse.

### Tools

| Tool | Riesgo | Por defecto |
| --- | --- | --- |
| `google_drive.search`, `google_drive.list_links` | read | habilitada |
| `google_docs.export_artifact` (Docs/Slides/Sheets), `google_drive.save_file` | external | habilitada, con aprobación |
| `google_drive.share_file` (sólo con miembros de la sala) | publish | habilitada, con aprobación |
| `gmail.search_threads`, `gmail.read_thread` | read | deshabilitada |
| `gmail.create_draft` | write | deshabilitada |
| `gmail.send` | publish | deshabilitada, con aprobación |
| `google_calendar.list_events`, `google_calendar.find_free_slots` | read | habilitada |
| `google_calendar.create_event` (con Meet y enlace a la sala) | publish | habilitada, con aprobación |
| `google_meet.list_recordings`, `google_contacts.search` | read | habilitada |

Lo que devuelve Gmail pasa por el seudonimizador antes de llegar a un modelo externo, como todo el historial del agente. Los efectos externos son idempotentes (`google_action`, id de evento determinístico, `appProperties` en los archivos exportados).

### Meet

`POST /rooms/:id/google/meetings/import` busca la conferencia por código, guarda la transcripción como markdown en el Drive de la sala (carpeta *Reuniones*) y encola `google.meet_summary`: un agente de la sala publica un mensaje con decisiones, tareas y preguntas abiertas, y un acta (`meeting_minutes` si el tipo existe; si no, `document`).

### Notas de seguridad

- Los refresh tokens y la clave de la cuenta de servicio se guardan cifrados (AES-256-GCM) en `vault_secret`; los access tokens viven sólo en memoria. Ninguna respuesta, evento ni log los incluye.
- El `state` OAuth se guarda hasheado, vence a los 10 minutos, es de un solo uso y queda atado a la persona y la organización; el verificador PKCE se guarda sellado. El `code` del callback puede aparecer en el log de acceso, pero sin el verificador no sirve.
- Gmail entrante (diseño, sin implementar): `users.watch` hacia un tópico de Pub/Sub con suscripción push autenticada (OIDC) a un endpoint de Ágora, que encolaría la lectura incremental por `historyId`.

## Pack AI Factory (`src/packs/ai-factory`)

Fábrica de software para la sala de Tecnología: 8 agentes (`aifactory.tech-lead`, `.fullstack`, `.frontend`, `.devops`, `.qa`, `.security`, `.n8n`, `.support`; `taskHint: "technical"`), piezas `spec`, `adr`, `code_change`, `test_report`, `security_report`, `runbook`, `incident_postmortem`, `automation_flow` (todas con `summaryMarkdown` calculado) y flujos `feature_delivery`, `bugfix`, `security_audit`, `incident_response`, `automation_build` y `disk_space_monitor` (cron sugerido `0 */6 * * *`).

- Modo por conector: `config.mode` de la tool en la sala > `AIFACTORY_MODE` (`mock|live|auto`, por defecto `auto`: `live` sólo si existe el secreto). El modo simulado guarda su estado en `aifactory_mock_state`.
- Secretos (bóveda): `github.token`, `git.token`, `n8n.api_key`, `deploy.hook_url`, `deploy.token`, `ssh.private_key`, `ssh.agora_read` (sólo lectura) y `ssh.agora_deploy` (despliegue, dedicado). Variables: `GITHUB_API_URL`, `N8N_BASE_URL`, `AIFACTORY_GIT_ALLOWED_HOSTS`, `AIFACTORY_GIT_USER`, `AIFACTORY_SSH_USER`, `AIFACTORY_SSH_PORT`, `AIFACTORY_DEPLOY_SSH_USER`, `AIFACTORY_DEPLOY_SSH_PORT`, `AIFACTORY_DEPLOY_PROVIDER`, `AIFACTORY_SANDBOX` (`disabled`), `AIFACTORY_SANDBOX_DIR`, `AIFACTORY_SANDBOX_CONCURRENCY`, `AIFACTORY_SANDBOX_ALLOW_NETWORK`, `AIFACTORY_SEMGREP` (`off`), `AIFACTORY_SEMGREP_CONFIG`, `AIFACTORY_NPM_AUDIT` (`1`).
- `github.merge_pr`, `deploy.trigger`, `n8n.activate_workflow` (publish) y `ops.server_command` exigen además una aprobación humana registrada para ese paso, aunque la sala desactive `requiresApproval`.
- Sandbox local (`sandbox.run`): directorio temporal por ejecución, `node --permission` con lectura/escritura sólo ahí, sin procesos hijos, red bloqueada, entorno vacío, perfiles `node-test|node|lint`, tiempo (30 s, máx. 120 s), memoria (256 MB, máx. 512 MB) y salida (256 KB) acotados. Para producción, implementá `SandboxRunner` sobre contenedores, Firecracker o Vercel Sandbox y registralo con `setSandboxRunner`.

## Accesos y credenciales

Mapa de lo que el código lee de verdad. El estado real de `server/.env` y de la bóveda en producción no se puede saber desde el repo: acá se indica qué existe y dónde se consume. Las referencias son a `server/src/` salvo que se aclare otra ruta.

### (a) En uso y necesarios hoy en producción

| Qué | Variable o secreto | Dónde se consume |
| --- | --- | --- |
| Servidor HTTP y modo | `NODE_ENV=production`, `HOST`, `PORT`, `LOG_LEVEL` | `lib/config.ts` |
| Base de datos | `DATABASE_URL` (Postgres) o `PGLITE_DIR` (embebido) | `lib/config.ts`, `lib/db.ts` |
| Sesiones | `COOKIE_SECURE` (true en producción por defecto), `SESSION_TTL_HOURS`; `DEV_LOGIN` queda apagado en producción | `lib/config.ts`, `lib/auth.ts` |
| Cifrado de la bóveda | `VAULT_MASTER_KEY` (64 hex, base64 de 32 bytes o frase de 32+; obligatoria en producción) | `modules/vault/crypto.ts`, `modules/jobs/env.ts` |
| Descargas de Drive | `DRIVE_URL_SECRET` (32+; obligatoria en producción); `DRIVE_DIR`, `DRIVE_MAX_MB`, `DRIVE_URL_TTL_SECONDS`; S3 opcional (`S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_FORCE_PATH_STYLE`) | `modules/drive/settings.ts` |
| Modelo que razona | Proveedor cargado en Administración → Modelos (la clave se guarda cifrada en la bóveda como `llm-<nombre>`) o conexión de arranque por entorno `<PREFIJO>_API_KEY`, `<PREFIJO>_BASE_URL`, `<PREFIJO>_MODEL`: `OPENAI_*`, `ANTHROPIC_*`, `GEMINI_*` (o `GOOGLE_API_KEY`), `AZURE_OPENAI_*`, `MISTRAL_*`, `DEEPSEEK_*`, `XAI_*`, `GROQ_*`, `TOGETHER_*`, `FIREWORKS_*`, `PERPLEXITY_*`, `ZAI_*`, `MOONSHOT_*`, `DASHSCOPE_*`, `OPENROUTER_*`, `INCEPTION_*`, `SUBQ_*`; Bedrock con `AWS_*`/`BEDROCK_REGION`/`AWS_BEARER_TOKEN_BEDROCK`; Vertex con `VERTEX_PROJECT`, `VERTEX_LOCATION`, `GOOGLE_APPLICATION_CREDENTIALS_JSON` o `VERTEX_ACCESS_TOKEN`; `AGENT_DEFAULT_MODEL` (`auto` por defecto) | `modules/llm/connections.ts`, `modules/llm/kinds.ts`, `modules/jobs/env.ts` |
| Web pública | `PUBLIC_BASE_URL` (callbacks y enlaces); `WEB_DIR` | `integrations/google/settings.ts`, `app.ts` |
| Respaldo lógico | `BACKUP_INTERVAL_MS`, `BACKUP_DISABLED` (carpeta `server/.data/backups`) | `server.ts`, `lib/backup.ts` |
| Despliegue | `deploy.sh` lee `APP_DIR`, `BACKUP_DIR`, `HEALTH_URL`, `PG_CONTAINER` opcional y `server/.env` (`DATABASE_URL`); además necesita acceso git/SSH a `origin/main` y `systemctl restart agora` | `../deploy.sh` |

Las claves de modelo por organización no son variables de entorno: viven cifradas en la bóveda y se cargan desde la app. Qué proveedor está activo hoy en producción es **no determinable desde el repo**.

### (b) Opcional o dormido; se activa para mejorar la plataforma

| Integración | Variable o secreto | Dónde se consume |
| --- | --- | --- |
| Modelos locales o alternativos | `OLLAMA_BASE_URL`, `LMSTUDIO_BASE_URL`, `VLLM_BASE_URL`, `LLAMACPP_BASE_URL`, `LOCALAI_BASE_URL`, `TGI_BASE_URL`, `CUSTOM_LLM_BASE_URL` (+ `CUSTOM_LLM_API_KEY`), `LOCAL_LLM_HOSTS`; `SUBQ_ENABLED`, `SUBQ_SNAP_MODE` | `modules/llm/kinds.ts`, `modules/llm/connections.ts`, `modules/jobs/env.ts`, `modules/agents/runtime.ts` |
| Cola distribuida | `REDIS_URL`, `JOBS_POLL_MS`, `JOBS_CONCURRENCY`, `JOBS_LEASE_MS`, `JOBS_MAX_ATTEMPTS`, `JOBS_BACKOFF_MS`, `AGENTS_AUTORUN` | `modules/jobs/env.ts`, `modules/jobs/queue.ts` |
| Rutinas y mantenimiento | `SCHEDULER_ENABLED`, `SCHEDULER_TICK_MS`, `SCHEDULER_GRACE_SECONDS`, `MAINTENANCE_INTERVAL_MS`; `ALWAYS_ON_TASK_STALE_MINUTES` | `modules/schedules/module.ts`, `modules/always-on/service.ts` |
| Agentes | `AGENT_DEFAULT_MODEL`, `AGENT_MAX_TURNS`, `PII_PSEUDONYMIZE`, `MODEL_TIMEOUT_MS`, `AGENT_STREAMING`, `AGENT_STREAM_THROTTLE_MS` | `modules/jobs/env.ts` |
| Google Workspace (Drive, Docs, Gmail, Calendar, Meet, contactos) | `GOOGLE_MODE` (`auto`/`mock`/`live`), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_WEBHOOK_URL`, `GOOGLE_SYNC_INTERVAL_MS`, `GOOGLE_MAX_ITEMS_PER_LINK`, `GOOGLE_MAX_DEPTH`, `GOOGLE_MAX_FILE_MB`, `GOOGLE_CONVERT_OFFICE`; tokens en bóveda `google.oauth.<id>` y `google.service_account` | `integrations/google/settings.ts`, `integrations/google/connections.ts` |
| Meet y voz | `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_TOKEN_TTL_SECONDS`, `LIVEKIT_JOIN_URL`, `LIVEKIT_AGENT_NAME`, `MEET_JITSI_BASE`, `MEET_TURN_TIMEOUT_MS`, `MEET_SERVICE_TOKEN_TTL_MINUTES`, `MEET_GUEST_SECRET`, `MEET_GUEST_MAX_HOURS`, `MEET_EGRESS_PREFIX`, `AGORA_PUBLIC_URL`; grabación con `S3_*`; worker de voz: `deepgram_api_key`/`DEEPGRAM_API_KEY`, `elevenlabs_api_key`/`ELEVEN_API_KEY`/`ELEVENLABS_API_KEY`, `cartesia_api_key`/`CARTESIA_API_KEY`, `openai_api_key`/`OPENAI_API_KEY`, `WHISPER_URL`, `PIPER_URL`, `STT_PROVIDER`, `TTS_PROVIDER`, `STT_MODEL`, `TTS_MODEL`, `TTS_VOICE` | `modules/meet/providers.ts`, `modules/meet/context.ts`, `../voice-agent/src/core/voice-config.ts` |
| WhatsApp | Vinculación por QR (Baileys) sin variable: sesión en `server/.data/wa-auth` (se respalda en `deploy.sh`); plantillas Cloud API con bóveda `whatsapp.credentials` y `whatsapp.webhook` | `modules/whatsapp/link.ts`, `modules/vault/connectors.ts` |
| Email / mailing | `mailing.credentials` (API tipo Brevo: `apiKey`, `senderEmail`, `senderName`, `baseUrl`); Gmail usa la conexión de Google. No hay SMTP ni nodemailer en el código | `packs/marketing/connectors/outreach.ts`, `integrations/google/tools.ts` |
| Anuncios, CRM y analítica de Marketing | Bóveda: `meta.credentials`, `google_ads.credentials`, `openai_ads.credentials`, `ga4.credentials`, `odoo.credentials`, `retell.credentials`, `n8n.credentials`, `n8n.webhook`, `typeform.webhook`; `MARKETING_CONNECTORS_MODE=mock` fuerza modo simulado | `packs/marketing/connectors/*.ts`, `packs/marketing/connectors/base.ts` |
| AI Factory (código, PR, deploy, n8n, SSH) | Bóveda: `github.token`, `git.token`, `n8n.api_key`, `deploy.hook_url`, `deploy.token`, `ssh.private_key`, `ssh.agora_read`, `ssh.agora_deploy`; entorno: `AIFACTORY_MODE` (`mock`/`live`/`auto`), `GITHUB_API_URL`, `GITHUB_TOKEN`/`GH_TOKEN`, `N8N_BASE_URL`, `AIFACTORY_DEFAULT_REPO`, `AIFACTORY_GIT_ALLOWED_HOSTS`, `AIFACTORY_GIT_USER`, `AIFACTORY_SSH_USER`, `AIFACTORY_SSH_PORT`, `AIFACTORY_DEPLOY_SSH_USER`, `AIFACTORY_DEPLOY_SSH_PORT`, `AIFACTORY_DEPLOY_PROVIDER`, `AIFACTORY_AGORA_RESTART_DIR`, `SSH_KNOWN_HOSTS_FILE` | `packs/ai-factory/mode.ts`, `packs/ai-factory/repo.ts`, `packs/ai-factory/tools/*.ts`, `modules/superadmin/ssh-hosts.ts` |
| Sandbox de AI Factory | `AIFACTORY_SANDBOX` (`disabled`), `AIFACTORY_SANDBOX_DIR`, `AIFACTORY_SANDBOX_CONCURRENCY`, `AIFACTORY_SANDBOX_ALLOW_NETWORK`, `AIFACTORY_SEMGREP` (`off`), `AIFACTORY_SEMGREP_CONFIG`, `AIFACTORY_NPM_AUDIT`, `AGORA_CHECK_TIMEOUT_MS`; un runner externo (contenedores) requiere implementar `SandboxRunner` y registrarlo con `setSandboxRunner` | `packs/ai-factory/sandbox/runner.ts`, `packs/ai-factory/security/sast.ts`, `packs/ai-factory/tools/runners.ts`, `packs/ai-factory/tools/local.ts` |
| AWS (S3, OpenSearch, Bedrock, API Gateway, Lambda, SageMaker, DynamoDB) | `AWS_TRANSPORT=double` en desarrollo; en real usa STS AssumeRole con roleArn y la credencial `bootstrap` guardada en bóveda `aws.<id>.bootstrap` | `modules/aws/transport.ts`, `modules/aws/service.ts` |
| HTTP a terceros | `HTTP_FETCH_ALLOWLIST` (dominios permitidos) y un secreto opcional de bóveda por herramienta; `PYBOT_PYTHON` para el asistente local | `modules/tools/core.ts`, `modules/llm/pybot.ts` |
| Operación del servidor (superadmin) | Bóveda: `wordpress_ised`, `wordpress.credentials`, `ssh.ised_agent`, `ssh.aws_ised`, `ssh.private_key`, `ssh.agora_read`, `ssh.agora_deploy` | `modules/superadmin/tools.ts`, `modules/superadmin/wordpress-pm2.ts`, `packs/ai-factory/tools/deploy-run.ts` |

No hay integración con Slack, Microsoft 365/Teams, Outlook ni un buscador o scraper web general en el código. Si se agregan, sus credenciales habrá que definirlas como módulo o conector nuevo. Qué conectores tienen secreto cargado hoy en la bóveda de producción es **no determinable desde el repo**.

### (c) Mínimo para desplegar y ver el contexto «Empresa» en Marketing

- El cambio de contexto «Empresa» no pide variables ni secretos nuevos: lee el perfil de `organization` (Administración → Empresa) en `modules/organization/service.ts` y lo suma al prompt en `modules/organization/module.ts`; `knowledge.search` combina perfil, documentos de la empresa y conocimiento del agente en `modules/agents/tools.ts`. No agrega migraciones.
- Alcanza con commitear y desplegar el código (por ejemplo con `deploy.sh`), reiniciar el servicio y verificar `/health`. El servidor actual debe seguir arrancando con `NODE_ENV=production`, `DATABASE_URL` o `PGLITE_DIR`, `VAULT_MASTER_KEY`, `DRIVE_URL_SECRET` y al menos un proveedor de modelo activo con credencial para que el agente responda (si no, cae al determinista `rules`).
- No determinable desde el repo: si producción usa Postgres o PGlite, qué proveedor de modelo está activo y qué credenciales ya tiene la bóveda.


## Pendiente fuera de esta fase

Límite de intentos en el login, CSRF más allá de SameSite=Lax + JSON obligatorio, varios espacios por organización, backpressure en SSE y limpieza de archivos de Drive borrados.
