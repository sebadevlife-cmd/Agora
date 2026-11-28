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
| `npm run typecheck` | `tsc --noEmit` sobre `src` y `test`. |
| `npm test` | Vitest. Cada archivo usa un PGlite en memoria nuevo. |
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
- Tipos actuales: `room.created`, `room.archived`, `room.member_added`, `room.member_removed`, `message.created`, `artifact.created`, `artifact.revision_created`.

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
| 0100–0199 | Superficie de sala: Soul, versiones, ajustes de mesa |
| 0200–0299 | Drive y archivos |
| 0300–0399 | Runtime de agentes: prompts, conocimiento, secretos |
| 0400–0499 | Tools y permisos de herramientas |
| 0500–0599 | Workflows y jobs (idempotencia de pasos) |
| 0600–0699 | Meet, scheduler y auditoría |
| 1000+ | Packs de departamento (Marketing 1000–1099, AI Factory 1100–1199, resto de a 100) |

- Las tablas nuevas que cuelgan de una sala llevan `room_id uuid REFERENCES room (id) ON DELETE CASCADE`. Los principals se guardan como `<algo>_type` + `<algo>_id`. Los parámetros jsonb se pasan con `JSON.stringify` y `$n::jsonb`. Los `bigint` vuelven como string.

## Pendiente fuera de esta fase

Límite de intentos en el login, CSRF más allá de SameSite=Lax + JSON obligatorio, poda periódica del outbox (`pruneOutbox` existe, falta el scheduler), varios espacios por organización, backpressure en SSE y la integración con `dist/`.
