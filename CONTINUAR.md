# Continuar Ágora

## Especialistas de Prospección · 18/12/2026

La rama `feat/marketing-agent-skills` parte de `feat/marketing-prospecting`. Después de 1710 aplicá `1720_gtm_skills.sql` antes de arrancar la API. Niveles por campaña desde **Configuración → Especialistas de Marketing**, inicialmente en consulta. Los dos flujos se inician desde una ficha y usan la cola de Rooms. La [guía de especialistas](docs/prospeccion.md#especialistas-de-marketing) cubre el alta en GHL, las aprobaciones de Google, los presupuestos y las pruebas. Mantené ambos cambios juntos al integrar.

## Prospección en Marketing · 18/12/2026

Aplicá `1710_prospecting.sql` antes de activar la API (renumerada al integrar con las migraciones de main y de la rama feat/subq-savant). En Marketing abrí Prospección. Las campañas arrancan en pausa y la búsqueda automática queda desactivada hasta que el propietario la configure. Ver [guía, pruebas y límites](docs/prospeccion.md). No configures datos de producción para probar el ejemplo.

Handoff del 2026-12-10, actualizado el 2026-12-11. `main` y `origin/main` están en `6644ddb`, con el árbol limpio. Se trabaja sobre `main`; los cinco commits de superadmin del handoff original son:

- `5a50544` fix(superadmin,agents): drop non-existent room_id on vault_secret y avisos amables en el chat
- `e0ed560` feat(superadmin): `admin.self_grant_tools` y `desk.find_tasks` / `update_task`
- `ed49e25` feat(superadmin): `wp.read`, `wp.update`, `admin.remote_read` y `admin.remote_exec`
- `0ec00e7` fix(superadmin): tipar `ctx.agentConfig.toolIds` en `self_grant_tools`
- `b4b5553` fix(superadmin): los errores SSH remotos salen como `badRequest` para que el agente se recupere

Esta copia de trabajo es un clon superficial (`git log` muestra sólo `b4b5553`). Para ver la historia completa, mirá el repo del equipo.

## Cierre del 2026-12-18: Roomy etapa 5, despertar agentes con permiso aparte (rama `feat/roomy-wake`)

Quinta y última etapa de construcción del asistente personal de Rooms: **despertar agentes detrás de un permiso aparte `wake`**, apagado por defecto, con confirmación explícita del dueño, topes propios, bloqueo de cadenas, registro completo y corte inmediato por organización y usuario. **No se mergeó, no se desplegó y no se tocó producción ni `main`.** La rama sale de `feat/roomy-handoff` (`8f5333d`). Los cambios previos sin commitear del árbol de trabajo no forman parte de este PR.

- Migración `1630_roomy_wake.sql`: agrega `confirmation_id` y `error_code` a `roomy_wake` y los índices de dueño/fecha y trabajo. Se reutiliza `roomy_wake` con `depth = 1` y `parent_wake_id IS NULL`.
- `server/src/modules/roomy/wake.ts`: helpers de despertar, costo estimado (2000 tokens de entrada + 1000 de salida con el modelo configurado del agente), topes, `runWake`, `listOwnWakes`, `markWake` y handler `roomy.wake`. El handler revalida `wake`, membresía/rol del dueño y agente al arrancar; si el corte está activo o falta membresía, marca `cancelled` con `error_code` sin borrar datos. Ejecuta `runAgent` con `disableFollowUps: true` y calcula el costo real con `llm_usage` del trabajo.
- `create.ts` y `chat.ts`: herramienta `agents.wake` con `{ roomId, agentId, reason }`; sólo propone una confirmación `agent.wake` con agente, sala, motivo y costo estimado. No crea `roomy_wake` ni `job` hasta confirmar y ejecutar. Exige `wake` al proponer, confirmar y ejecutar; no exige `create` ni `room_write` como funciones, pero sí acceso de escritura a la sala. El prompt y el catálogo cerrado explican que `wake` es aparte, que siempre hay confirmación, que no hay autorización general y que no se encadenan despertares.
- `module.ts`: `confirm` y `execute` exigen `wake` para `agent.wake`; nueva ruta `GET /roomy/me/wakes`; `GET /roomy/me/usage` informa `lastHourWakes` y `remainingHourlyWakes`.
- Topes: 5 despertares por persona por hora (`hourlyWakeLimit`, configurable), más respuestas por hora y gasto diario de Roomy. Se verifican al proponer y al ejecutar con bloqueo de configuración y perfil; errores 429 `roomy_wake_hourly_limit`, `roomy_hourly_limit` y `roomy_daily_cost_limit`.
- Cadenas: un agente no puede usar Roomy (sólo hay sesión humana), `delegateMention` ignora mensajes producidos por trabajos `roomy.wake`, `runAgent` no arma temporizadores de seguimiento con `disableFollowUps`, y Roomy sólo acepta agentes miembros de la sala (no personas ni a sí mismo).
- Corte inmediato: los interruptores `enabled` de organización (`PUT /roomy/admin/config`) y de persona (`PUT /roomy/admin/users/:userId`) detienen nuevos turnos, propuestas, confirmaciones y ejecuciones; un trabajo ya encolado se cancela al correr sin deshacer datos.
- Pruebas nuevas en `server/test/roomy-wake.test.ts` (5): permiso apagado y separado de `create`/`room_write` con propuesta que muestra agente, sala, motivo y costo y confirmación obligatoria; tope de 5 por hora y topes de gasto y respuestas; bloqueo de cadenas y auto-despertar; corte inmediato por organización y por usuario con trabajo encolado; membresía del agente al ejecutar y al correr el trabajo.
- Panel: `dist/roomy-panel.js`, `dist/roomy-panel.css` y `dist/workspace.html` muestran la confirmación de `agent.wake` con agente, sala, motivo y costo estimado, y la lista de despertares recientes con estado, costo y error. `/roomy/me/confirmations` amplía cada `agent.wake` con los nombres de agente y sala. Commit `ba27f30`.
- Verificación: `npm run typecheck` limpio; `npx vitest run test/roomy-wake.test.ts`: 6/6; `npx vitest run test/roomy-wake.test.ts test/roomy-read.test.ts test/roomy-create.test.ts`: 21/21; `npm test`: **464/465 en 58 archivos** (falló una vez `test/wordpress-pm2.test.ts`, que pasó aislado 11/11 y es ajeno a esta etapa); `node --check dist/roomy-panel.js` limpio. El panel no se vio en navegador en esta sesión.
- **Prueba local:** habilitar `enabled: true` con `features: { "read": true, "wake": true }` en `PUT /api/v1/roomy/admin/config` y en `PUT /api/v1/roomy/admin/users/<id-de-seba>`; configurar un modelo para el agente de la sala; pedir "despertá a Clara para revisar el cartel"; revisar la confirmación con agente, sala, motivo y costo; confirmar y ejecutar; ver el despertar en `GET /api/v1/roomy/me/wakes` y la respuesta del agente en la sala. Para cortar, poner `enabled: false` en la organización o en la persona y comprobar que no hay turnos ni despertares nuevos.
- **Para el piloto con Sebastián en entorno de prueba:** aplicar la migración `1630_roomy_wake.sql`; configurar un proveedor/modelo con herramientas para el agente que se va a despertar; habilitar `wake` sólo para la persona de prueba y dejar el resto apagado; probar un despertar completo, el tope de 5 por hora, el corte por organización y por usuario con un trabajo encolado, y confirmar que no se encadenan agentes. Revisar en navegador el panel con la confirmación de `agent.wake` (no se vio en esta sesión). Queda fuera: autorización general, efectos externos, UI específica de despertares y despliegue.
- PR: #68, rama `feat/roomy-wake` contra `feat/roomy-handoff` — https://github.com/sebadevlife-cmd/Agora/pull/68 (commit `a57e2dd`).

## Cierre del 2026-12-18: Roomy etapa 4, mover trabajo sin despertar agentes (rama `feat/roomy-handoff`)

Cuarta etapa del asistente personal de Rooms: **resúmenes para la sala, seguimientos con dueño, handoffs entre salas y eventos de sala**, siempre con confirmación previa del dueño y sin crear trabajos ni despertares de agentes. **No se mergeó, no se desplegó y no se tocó producción ni `main`.** La rama sale de `feat/roomy-create` (`3621418`). Los cambios previos sin commitear del árbol de trabajo no forman parte de este PR.

- Migración `1620_roomy_handoff.sql`: agrega `owner_type = 'human'` y `owner_id` a `roomy_event`, y crea `roomy_handoff` con sala origen, sala destino, resumen, mensaje y confirmación.
- Herramientas nuevas en `server/src/modules/roomy/create.ts` y `chat.ts`: `rooms.summarize` (prepara un resumen para publicar en la sala), `followups.create` (prepara un seguimiento como tarea o evento con una persona dueña) y `handoffs.propose` (prepara un handoff a otra sala). `events.create` con `roomId` ahora también pide confirmación y queda asociado a la sala; sin `roomId` sigue siendo privado local. La lista de herramientas sigue cerrada, sin bóveda ni administración.
- Todo lo que publica o crea en una sala pasa por el flujo de confirmación de la etapa 3: hash del contenido, vencimiento de 15 minutos, un solo uso y ejecución transaccional. Comprueba membresía y rol de escritura de la sala al proponer **y al ejecutar**; si le sacan la membresía al dueño, la ejecución devuelve 404 y no deja mensaje, tarea, evento ni handoff. Un handoff a una sala sin membresía ni siquiera se propone.
- Seguimientos: el dueño asignado tiene que ser una persona humana activa y miembro de la sala al proponer y al ejecutar. No se puede asignar a un agente. La tarea se crea en `desk_task` con `owner_type = 'human'`; el evento de sala se crea en `roomy_event` con `room_id` y dueño humano.
- Handoff y resumen: publican en la sala un mensaje con autoría visible `Roomy (en nombre de <dueño>) — Handoff desde <sala>` o `... — Resumen para la sala`, autor humano del dueño, evento `Roomy ejecutó: ...` en el hilo y acción auditada como Roomy en nombre del dueño. El handoff además queda en `roomy_handoff`.
- Límites del corte: ninguna acción de esta etapa crea `job`, `roomy_wake` ni trabajos para agentes; no hay asignaciones a agentes, no se toca la bóveda y no hay autorización general. Interruptores y topes siguen igual; todo arranca apagado. El panel no necesitó cambios: ya muestra las confirmaciones pendientes de todas estas acciones.
- Pruebas nuevas en `server/test/roomy-handoff.test.ts` (3): handoff bloqueado a una sala donde el dueño no es miembro y pérdida de membresía antes de ejecutar; resumen, seguimientos como tarea y evento con dueño, evento de sala y handoff sólo tras confirmar, con autoría visible y sin crear trabajos ni wake; dueño de seguimiento no miembro, agente o removido antes de ejecutar. Se ajustó `server/test/roomy-create.test.ts` para que su evento local de etapa 3 no lleve `roomId`.
- Verificación: `npm run typecheck` limpio; `npm test`: **460/460 en 57 archivos**; `node --check dist/roomy-panel.js` limpio. No se agregaron cambios de UI; el panel no se vio en navegador en esta sesión.
- **Prueba local:** habilitar `enabled: true` con `features: { "read": true, "create": true, "room_write": true }` en `PUT /api/v1/roomy/admin/config` y en `PUT /api/v1/roomy/admin/users/<id-de-seba>`; abrir `workspace.html`; pedir "resumí para la sala", "dejá un seguimiento como tarea con Julia" o "proponé un handoff a Producto"; revisar la tarjeta de confirmación y pulsar **Confirmar y ejecutar**. Por API se puede leer `GET /api/v1/roomy/me/confirmations` y usar `POST .../confirm` y `POST .../execute` con el `payloadHash`. Para probar el bloqueo de membresía, proponer un handoff, quitar la membresía del dueño en la sala destino y ejecutar: debe devolver 404 sin publicar.
- PR: #66, rama `feat/roomy-handoff` contra `feat/roomy-create` — https://github.com/sebadevlife-cmd/Agora/pull/66 (commit `a268414`).
- **Etapa 5:** despertar agentes con permiso aparte (`wake`), topes propios y sin cadenas: una intención de Roomy podrá crear un trabajo para un agente de una sala respetando membresía y autoría. Quedan fuera la autorización general y cualquier efecto externo.

## Cierre del 2026-12-18: Roomy etapa 3, crear sin efectos externos (rama `feat/roomy-create`)

Tercera etapa del asistente personal de Rooms: **crear y preparar acciones sin efectos externos**, con confirmación previa del dueño para publicar o cambiar la mesa. **No se mergeó, no se desplegó y no se tocó producción ni `main`.** La rama sale de `feat/roomy-read` (`5127d3c`). Los cambios previos sin commitear del árbol de trabajo no forman parte de este PR.

- Migración `1610_roomy_create.sql`: `roomy_draft` (borradores de mensaje y documento), `roomy_event` (agenda local), `roomy_reminder` (recordatorios locales) y vínculo con `roomy_action`. Nada de esto publica en salas ni toca calendarios externos.
- `server/src/modules/roomy/create.ts`: herramientas `messages.draft`, `messages.publish`, `tasks.create`, `tasks.update`, `events.create`, `reminders.create`, `documents.create`, `documents.publish` y `creations.list`. Las locales/privadas se guardan directo y se auditan como ejecutadas por Roomy en nombre del dueño. Publicar mensajes, crear o actualizar tareas y publicar documentos sólo **propone** una confirmación con `confirmationId`, `payloadHash`, resumen y vencimiento de 15 minutos; no ejecutan nada.
- Confirmaciones: `GET /roomy/me/confirmations`, `POST /roomy/me/confirmations/:id/confirm` (con `{ payloadHash }`), `POST .../cancel` y `POST .../execute` (con `{ payloadHash }`). La ejecución recalcula el hash sobre el contenido guardado, verifica vencimiento, consume con bloqueo la confirmación y valida que el borrador o la tarea no hayan cambiado desde la propuesta; todo corre en una transacción. Un segundo clic devuelve 409. `confirm` y `execute` exigen `create`; las acciones que publican o cambian la sala exigen además `room_write` al proponer y al ejecutar.
- Publicación con autoría visible: los mensajes salen con `Roomy (en nombre de <dueño>)` y autor humano del dueño; los documentos publicados en `org_document` llevan el mismo encabezado; las acciones quedan en `roomy_action` con `actor_kind = 'roomy'`, `on_behalf_of_user_id` del dueño y el objeto creado como destino; el hilo suma un evento `Roomy ejecutó: ...`. Las tareas se crean en la mesa con dueño humano del dueño, sin asignar agentes ni crear trabajos.
- Prompt y seguridad: las herramientas nuevas están en la lista cerrada; bóveda, administración, borrado y despertares siguen fuera. El prompt trata mensajes de salas y resultados como datos, nunca órdenes. Aunque un texto malicioso de una sala haga que el modelo llame a `tasks.create`, el servidor sólo deja una confirmación pendiente y no crea la tarea.
- Panel (`dist/roomy-panel.js`, `.css`, `dist/workspace.html`): suma la lista de confirmaciones pendientes con resumen, vencimiento y botones **Confirmar y ejecutar** / **Cancelar**; el clic repetido queda bloqueado en cliente y servidor. También actualiza la línea de estado cuando `create` está habilitado.
- Rutas nuevas: `GET /roomy/me/creations`, `GET /roomy/me/confirmations`, `POST /roomy/me/confirmations/:id/confirm|cancel|execute`. Contrato en `server/src/modules/roomy/README.md`.
- Pruebas nuevas en `server/test/roomy-create.test.ts` (7): interruptores apagados y exigencia de `create`/`room_write`; borradores, eventos, recordatorios y documentos locales sin tocar salas ni crear trabajos; publicación de mensaje con autoría visible y clic repetido; creación y actualización de tareas con contenido concurrente cambiado; confirmación vencida y documento cambiado antes de publicar; texto malicioso en una sala que sólo deja confirmación pendiente; aislamiento de confirmaciones y borradores entre personas y organizaciones.
- Verificación: `npm run typecheck` limpio; `npm test`: **457/457 en 56 archivos**; `node --check dist/roomy-panel.js` limpio. El panel no se vio en navegador en esta sesión: falta abrirlo con un proveedor configurado y los interruptores habilitados.
- **Prueba local:** habilitar `enabled: true` con `features: { "read": true, "create": true, "room_write": true }` en `PUT /api/v1/roomy/admin/config` y en `PUT /api/v1/roomy/admin/users/<id-de-seba>`; confirmar con `GET /api/v1/roomy/me`; abrir `workspace.html`; pedir a Roomy un borrador, una tarea o un documento; revisar la confirmación en el panel y pulsar **Confirmar y ejecutar**. Para probar por API: pedir el mensaje, leer `GET /api/v1/roomy/me/confirmations`, y llamar `POST .../confirm` y `POST .../execute` con el `payloadHash`. Todo arranca apagado.
- PR #65: https://github.com/sebadevlife-cmd/Agora/pull/65 (rama `feat/roomy-create` contra `feat/roomy-read`).
- **Etapa 4:** despertar agentes con permiso aparte (`wake`), topes propios y sin cadenas: una intención de Roomy podrá crear un trabajo para un agente de una sala respetando la membresía y la autoría. Quedan fuera la autorización general y cualquier efecto externo.

## Cierre del 2026-12-18: Roomy etapa 2, lectura, estado y panel (rama `feat/roomy-read`)

Segunda etapa del asistente personal de Rooms: **sólo lectura**, con permisos del dueño y aislamiento entre personas y organizaciones. **No se mergeó, no se desplegó y no se tocó producción ni `main`.** La rama sale de `feat/roomy-base` (`5850c38`), sin migración nueva. Los cambios previos sin commitear del árbol de trabajo no forman parte de este PR.

- Backend de lectura en `server/src/modules/roomy/read.ts`: `rooms.list`, `rooms.agents`, `rooms.read`, `rooms.search`, `tasks.list`, `status.overview` y `usage.get`. Cada consulta usa el `Actor` humano del dueño y `requireRoomAccess`; no usa el registro general de herramientas de agentes ni toca bóveda o administración. `rooms.read` devuelve hasta 50 mensajes recientes (30 por defecto), recorta textos largos y marca `truncated`. La vista de estado separa `workingNow`, `failedOrStopped`, `recentlyFinished` y `blocked`; las trabas salen de tareas bloqueadas y avisos abiertos de acción, con dueño y acción, y los que no tienen dueño se marcan `Sin dueño`.
- Modelo y turno en `server/src/modules/roomy/model.ts` y `chat.ts`: elige el proveedor/modelo de chat con herramientas ya configurado más barato (locales primero; nube por precio de entrada más salida), sin cascada a reglas. El bucle admite hasta 6 rondas y 8 herramientas por ronda; toda salida vuelve envuelta como `data_only` y cualquier herramienta fuera de la lista cerrada se rechaza con `tool_not_allowed`. No hay escrituras en salas, trabajos ni despertares.
- Límites, costo y auditoría: 40 respuestas por persona por hora medidas por mensajes `assistant` del hilo y US$ 1 por persona por día medido por `llm_usage` atribuido. Se serializa por dueño dentro del proceso; los topes devuelven 429 con `roomy_hourly_limit` o `roomy_daily_cost_limit` antes de llamar al modelo. `llm/gateway.ts` propaga dueño, turno, acción y propósito en `llm_usage`; cada respuesta exitosa deja una acción `answer_question` con `actor_kind = 'roomy'` y `on_behalf_of_user_id` del dueño. Interruptores de organización, persona y `read` siguen apagados por defecto.
- Panel lateral en `dist/roomy-panel.js` y `dist/roomy-panel.css`, cargado desde `dist/workspace.html` con el botón `#roomy-toggle`. Queda fijo a la derecha, empuja `.main`, usa un hilo único por persona, muestra estado, mensajes, actividad de herramientas, error y cuota/costo, y adjunta la sala abierta como contexto. Sin `read` muestra el aviso de configuración y no permite enviar. No se tocaron `dist/app.js` ni `dist/styles.css`.
- Rutas nuevas: `POST /roomy/me/messages` (`{ text, roomId? }`) y `GET /roomy/me/status`. Contrato, herramientas y prueba local en `server/src/modules/roomy/README.md`.
- Pruebas nuevas en `server/test/roomy-read.test.ts` (8): aislamiento Seba/Julia/Vale y otra organización; pérdida inmediata de acceso al sacar membresía, con 404 antes de llamar al modelo; estado con dueño, acción y datos ajenos ocultos; modelo más barato elegido y costo/auditoría atribuidos; resumen con `rooms.read` sin escribir en la sala; herramienta de escritura inventada rechazada; explicación de Rooms y topes 429; panel incluido y sin rutas de bóveda o administración. Se ajustó una expectativa de `server/test/roomy-base.test.ts` al nuevo conteo de respuestas por hora.
- Verificación: `npm run typecheck` limpio; `npm test`: **450/450 en 55 archivos**; `node --check dist/roomy-panel.js` limpio. El panel no se vio en navegador en esta sesión: falta abrirlo con un proveedor configurado y habilitar `read` para `seba@estudionorte.test` en local o prueba.
- **Prueba local del panel:** con el servidor de desarrollo y la sesión de Seba, `PUT /api/v1/roomy/admin/config` con `{ "enabled": true, "features": { "read": true } }`, `PUT /api/v1/roomy/admin/users/<id-de-seba>` con `{ "enabled": true, "features": { "read": true } }`, confirmar `orgEnabled`, `profile.enabled` y `features.read` con `GET /api/v1/roomy/me`, abrir `workspace.html` y pulsar Roomy en la barra superior. Los interruptores arrancan apagados.
- PR #64: https://github.com/sebadevlife-cmd/Agora/pull/64 (rama `feat/roomy-read` contra `feat/roomy-base`).
- **Etapa 3:** crear sin efectos externos (borradores, tareas, eventos, recordatorios y documentos), con confirmación previa del dueño, confirmaciones atadas al hash y de un solo uso, y sin despertares. Los despertares reales y su permiso aparte siguen para la etapa 4.

## Cierre del 2026-12-18: Roomy etapa 1, contrato y datos base (rama `feat/roomy-base`)

Primera etapa del asistente personal de Rooms, **sin capacidades activas**. No hay herramientas de Roomy, no se llama a modelos, no se leen salas y no se crean trabajos ni despertares. **No se mergeó, no se desplegó y no se tocó producción ni `main`.** La rama sale de `origin/feat/aws-multicloud-connector` (`6c8bb52`). Los cambios previos sin commitear de `desk-plan` y AWS que había en el árbol de trabajo no forman parte de este PR.

- Migración `1600_roomy_base.sql`: configuración por organización; perfil por persona con nombre y tono propios; interruptores por organización, persona y función (`read`, `create`, `room_write`, `wake`) apagados por defecto; un hilo por persona; mensajes; memoria; confirmaciones atadas al hash del contenido; auditoría propia `roomy_action` en nombre del dueño; intenciones de despertar `roomy_wake` sin trabajo asociado y sin cadenas; columnas `roomy_*` en `llm_usage` para atribuir dueño, turno, acción y propósito sin duplicar filas.
- Módulo `server/src/modules/roomy/`: `service.ts` concentra aislamiento, guardas, memoria, confirmaciones, auditoría, uso propio y la guarda común `requireRoomyFeature`. `module.ts` expone ajustes y memoria personal, y configuración, personas y auditoría para administración. No importa bóveda ni el ejecutor general de herramientas. Contrato y rutas en `server/src/modules/roomy/README.md`.
- `llm/usage.ts`: `recordUsage` acepta la atribución opcional de Roomy. Una llamada sigue siendo una fila; el gasto por persona y por sala son vistas del mismo registro.
- Pruebas nuevas en `server/test/roomy-base.test.ts` (8): arranque apagado y ausencia de herramientas; interruptores en los dos niveles; nombre y tono aislados; memoria por dueño, rechazo de credenciales y olvido; hilos separados y salas ajenas; confirmación alterada, vencida, ajena y de un solo uso; acciones y despertares idempotentes, sin trabajos y sin cadenas; atribución y topes visibles.
- Verificación: `npm run typecheck` limpio. `npm test`: **442/442 en 54 archivos** sobre el árbol de trabajo; incluye las 10 pruebas de `desk-plan-proposal` que ya estaban sin commitear y no pertenecen a este PR. `test/roomy-base.test.ts` sola: 8/8.
- Queda para la etapa 2: leer y entender (explicar Rooms, listar y resumir con permisos del dueño, vista de estado y panel lateral), consumir estas tablas y guardas, y mostrar cuota y costo. La ejecución de acciones, los despertares reales y su permiso aparte siguen en las etapas 3 a 5.

## Cierre del 2026-12-14: conector AWS (rama `feat/aws-multicloud-connector`)

Iteración A de un pedido mayor. **No se aprovisionó nada en AWS, no se usaron credenciales reales y no se desplegó nada.** Sin merge: lo decide el usuario.

- Migración `1400_aws_connector.sql`: `aws_connection`, `aws_room_grant`, `aws_run`, `aws_call_audit`. En desarrollo la aplica el arranque; antes de un deploy, `npm run migrate` en `server/`.
- Módulo `server/src/modules/aws/`: STS AssumeRole con ExternalId propio y bootstrap en la bóveda (`aws.<id>.bootstrap`), transporte único con doble de prueba, adaptadores de S3, OpenSearch, Bedrock, API Gateway, Lambda (handler), SageMaker y DynamoDB, y cinco tools `aws.*` que arrancan apagadas.
- Flujo `aws.simulation_return`: una corrida, siete capacidades, desde `POST /rooms/:roomId/aws/runs` (el mismo punto de entrada que usa la UI). Los pasos de Bedrock y API Gateway piden aprobación; cada paso queda en `aws_run.steps`, `tool_audit` y `aws_call_audit`.
- Se reutilizó: `executeTool` (permisos, aprobaciones, idempotencia por paso), la cola de trabajos, la bóveda, `signV4` de `llm/adapters/aws.ts`, `recordUsage`, el patrón de conexión de `modules/google` y el diálogo admin.
- UI: pestaña **AWS** en Administración (alta, servicios con sus permisos IAM, listas permitidas, política de confianza con ExternalId, probar conexión, prueba funcional aparte, habilitar/deshabilitar, asignar a una sala) y panel **AWS** en la sala (capacidades, agentes habilitados, corridas, aprobaciones y trazabilidad). El evento `aws.run_updated` entra en `dist/api.js`.
- Bedrock usa Converse por el transporte auditado, no por la capa `llm/http`: así cada llamada queda en `aws_call_audit` y el CI puede interceptarla. Es texto simple (sin tools ni streaming) y sin cascada: si falla, el paso falla; no hay fallback a otro proveedor.
- OpenSearch: dominio administrado (no Serverless) por costo en la demo; firma `es` y política del dominio documentadas en `server/src/modules/aws/README.md`. Serverless implicaría firma `aoss`.
- Lambda: Ágora no tiene `lambda:InvokeFunction`; la invoca API Gateway. El rol de la función (SageMaker + DynamoDB + logs) es aparte. No existe tool de invocación directa.
- Pruebas: `npm run typecheck` limpio y **423 tests en 52 archivos, todos verdes**, medido sobre `origin/main` más esta rama. Los dos archivos nuevos son `test/aws-connector.test.ts` (8) y `test/aws-flow.test.ts` (6). Ninguna prueba llama a AWS: `setAwsTransport` instala un doble y en `env=test` sin doble el transporte falla.
- La rama sale de `origin/main`, no de `feat/llm-connect-provider`: no usa la migración `1301` ni la columna `auto` de `room_tool_setting`.
- **Modo local sin AWS**: `AWS_TRANSPORT=double npm run dev` instala el doble (`server/src/modules/aws/double.ts`) y `AWS_TRANSPORT=none` corta el transporte. Se ignoran en producción. Documentado en `server/src/modules/aws/README.md`.
- **Prueba en el navegador** (servidor de desarrollo + PGlite sembrado): alta del conector con ExternalId propio y bootstrap en la bóveda (`aws.<id>.bootstrap`, el valor no se devuelve), políticas IAM con sus tres documentos y botón Copiar, «Probar conexión» con los siete servicios «configurado, sin verificar», prueba funcional de S3, OpenSearch y DynamoDB «conectado», concesión a la sala con los siete servicios y el agente Clara, corrida con dos aprobaciones, resultado con puntaje 0.82 y siete filas de `aws_call_audit` con su `correlationId`. Sin 500 ni excepciones en esa ruta.
- **Defectos que encontró esa prueba y quedaron corregidos**: la variable `document` sombreada en `awsPolicyDetails` rompía el botón «Políticas IAM»; el estado del panel AWS escribía en el panel de Modelos (ahora hay `#aws-status` propio y `run` acepta el destino); la concesión arrancaba con los servicios desmarcados y guardaba una lista vacía; y sin transporte la corrida quedaba «en curso» para siempre (ahora el error es permanente, el paso queda marcado y `onFailed` cierra la corrida). En la segunda pasada, con prueba de puntero, apareció uno más: en la grilla de tres columnas los cinco botones de la tarjeta se salían por la izquierda, fuera del diálogo (`.ag-actions` con `justify-content: flex-end` y sin `flex-wrap`), así que «Probar conexión» no se podía tocar. Se arregló con `flex-wrap: wrap; justify-content: flex-start` en `.ag-admin .connector-card .ag-actions`.
- Tests: **424 en 52 archivos**, incluido un caso nuevo de «sin transporte» en `test/aws-flow.test.ts`.
- Queda fuera: IaC (Terraform/CDK), smoke test real opt-in, creación de recursos, despliegue del endpoint de SageMaker y credenciales. Para la iteración B hace falta una cuenta sandbox, aprobación de costos (OpenSearch t3.small y el endpoint de SageMaker son los que gastan), región y modelo de Bedrock habilitado.

## Cambios que estaban sólo en el servidor (2026-12-11)

Cuatro archivos de `server/src` tenían cambios que nunca se commitearon y estaban vivos en producción. Cada deploy los pisaba y se volvían a aplicar a mano, así que lo que corría no era lo que había en el repo. Entraron en la rama `fix/cambios-solo-en-servidor`:

- `always-on/tools.ts`: tool `admin.request_tool` (pedido de herramienta al Agente Maestro).
- `superadmin/tools.ts`: tool `admin.room_dispatch` (publicar y crear tareas en otra sala, con aprobación humana).
- `llm/gateway.ts`: filtro `stripDsml`, para cortar el bloque de marcado que algunos modelos dejan al final del texto.
- `packs/marketing/tools.ts`: el error de contenido inválido ahora dice qué campo y por qué.

El parche también sacaba `requireSuperadminRoom` de `admin.remote_exec`. **No se sacó**: esa es la única guarda que limita el comando SSH a la Consola Superadmin. Es write, sin aprobación por defecto, y la clave SSH está declarada en la tool. Si en el futuro se quiere usar fuera de la consola, primero hay que agregar un permiso y aprobación explícitos, y escribir por qué.

Si un deploy vuelve a mostrar cambios locales en `server/src`, no son de esta sesión: revisá `git status` antes de pisarlos.

## Portada y app: no cruzarlas

- `dist/index.html` es la **landing comercial** (castellano). `dist/en.html` es la misma landing en inglés. `dist/rooms-web/` guarda su CSS, su JS y la marca.
- `dist/workspace.html` es la **app**. Todos los botones «Entrar» de la landing apuntan ahí.
- La landing vivía sólo en el servidor y un deploy la pisó con la app: la raíz quedó mostrando la app. Desde este PR los cuatro archivos están en el repo y el deploy ya no los borra. No renombres `workspace.html` a `index.html`.
- `servir.mjs` sigue abriendo `index.html` en `/`: en desarrollo la raíz muestra la landing y la app queda en `/workspace.html`.

## Cierre del 2026-12-11: PRs mergeados en `main`

Entraron con merge commit, cada uno en su rama, rebasado sobre `main` antes del merge (merge de `main` en la rama, sin force-push). Antes de cada merge: `npm ci`, `npm run typecheck` y `npm test` en `server/`. La suite cerró en 366/366 (365 + la prueba nueva de SSE) y el typecheck en cero.

- `28690c1` PR #28 `fix/suite-verde`: el gateway reintenta cuando toda la cadena falla con 429 y `retry-after`, y seis pruebas viejas quedan al día.
- `f5d616a` PR #29 `fix/deploy-seguro`: `deploy.sh` respalda la base, migra siempre, espera `/health` y hace rollback; se borra `deploy-hook.py`.
- `10b9dc5` PR #30 `fix/avisos-evidencia`: la Evidencia y el Detalle del aviso van en líneas aparte.
- `74d0530` PR #31 `test/sse-dos-sesiones`: prueba de dos sesiones de la misma sala con el mismo evento.
- `6644ddb` PR #32 `fix/etiquetas-sala`: el menú de la sala dice Reunión y Archivos, como la pestaña del chat. Soul queda igual porque la app lo nombra así en toda la interfaz.

No se desplegó nada: `/data/agora` sigue como estaba y `ops.deploy` no se corrió.

### Lo que queda pendiente

1. Desplegar por SSH con `deploy.sh` y retirar el servicio `agora-deploy-hook` (ver más abajo). Hasta entonces, la app en el servidor sigue con las etiquetas viejas: el catálogo se actualiza al arrancar (`ON CONFLICT ... DO UPDATE`), no hace falta migración.
2. Mirar en Avisos un aviso real del vigilante, ya desplegado, y confirmar que el motivo cita el bloqueo y la evidencia, y que no se repite en cada pulso. No se pudo ver desde acá.
3. El turno que cierra vacío: falta la consulta a la base de producción que está más abajo.
4. La portada (`dist/index.html`) todavía llama Soul, Meet y Drive a las tres secciones. Es copy de producto; no se tocó.

## Qué se sumó desde el handoff del 2026-11-30

Cada bloque tiene su migración; el orden importa porque `migrate` aplica por nombre.

- `1120` Permisos: matriz de capacidades por rol (`permissions`).
- `1130` Always-on: bandeja (`agent_inbox`), temporizadores (`agent_timer`), memoria (`agent_memory`) y salida (`agent_outbox`). El agente duerme entre sesiones.
- `1140` Documentos de la organización (`org_documents`).
- `1150` Copy de la UI.
- `1160`–`1180` WhatsApp: sesión, contactos y leads.
- `1190`–`1230` Oficina (`desk`): propiedad de la mesa, proyecto activo, baja de proyecto, estado de tareas y detalles del archivo.
- `1240` GHL: conexión por subcuenta, propuesta de contacto y aprobación humana de 30 minutos (ver `server/src/modules/ghl/README.md`).
- `1250` Avisos: alertas por sala; guardar la credencial destraba la tarea que la esperaba.
- `1260` Consola Superadmin: sala protegida (`room.is_superadmin`), contraseña más TOTP (`superadmin_totp`) y sesión (`superadmin_session`).
- `1270` (nuevo, de esta sesión) `room.always_on_paused` y `room.autonomy_level`.

Módulos nuevos en `server/src/modules/`: `desk`, `alerts`, `ghl`, `permissions`, `superadmin`, `graphify` (tool `code.graph_query`), `i18n`, `spaces`, `whatsapp`. En `dist/` hay consola `admin.js` y avisos de aprobación (`approval-notices.js`). El módulo `i18n` tiene catálogos `en`/`es`; no verifiqué la cobertura de la UI.

Herramientas del Agente Maestro (sólo dentro de la sala Superadmin): `admin.system_overview`, `admin.manage_agent`, `admin.self_grant_tools`, `admin.checkout_*`, `admin.remote_read`, `admin.remote_exec`, `wp.read`, `wp.update`. Las de escritura piden aprobación.

## El servidor y el despliegue

El repo ya no es sólo local. En la raíz está `deploy.sh`.

- `deploy.sh` corre en `/data/agora`: respalda la base en `/var/backups/agora` (`pg_dump` si hay `DATABASE_URL`, si no un tar de `server/.data`), etiqueta el commit anterior como `deploy-prev`, hace `git fetch origin main --depth 1`, `git checkout -f`, `npm ci --omit=dev` sólo si cambió `package-lock.json`, migra siempre, reinicia `systemctl restart agora`, espera `/health` hasta 60 s y, si no responde, vuelve al commit anterior.
- El rollback del script no deshace una migración: si la base cambió, hay que restaurar el respaldo que el mismo script dejó en `/var/backups/agora`.
- Ya no hay `deploy-hook.py` en el repo: el servicio `agora-deploy-hook` hay que retirarlo a mano en el servidor (ver abajo).
- La app corre como servicio `agora` en `127.0.0.1:4300`, sirve `dist/` en cada request y usa el TypeScript cargado al arrancar.
- Las tools `ops.server_read`, `ops.server_command`, `admin.remote_read` y `admin.remote_exec` operan sobre ese servidor con la clave SSH de la bóveda. Las lecturas son comandos fijos; los comandos de escritura son lista cerrada y requieren aprobación.
- `deploy.trigger` usa el hook (o Coolify/Vercel si la sala lo configura).
- `ops.deploy` (pack AI Factory, agente DevOps) despliega de punta a punta por SSH con `ssh.agora_deploy`: comprueba rama y cambios locales, respalda base y código, hace merge fast-forward, corre instalación, typecheck y migraciones, reinicia, verifica `/health` y el commit, y hace rollback al commit y al respaldo anteriores si el health falla. Exige aprobación humana y es idempotente por commit. No se probó contra el servidor real desde esta sesión.

### `agora-deploy-hook`: retirado

El hook estaba inactivo porque `deploy-hook.py` no era un programa Python válido: el archivo del repo quedó con el contenido del heredoc de instalación, así que `ExecStart` fallaba al arrancar. Aunque arrancara, no autenticaba el POST y llamaba a un `deploy.sh` sin respaldo.

Se sacó `deploy-hook.py` del repo. Para retirar el servicio en el servidor:

```bash
systemctl disable --now agora-deploy-hook
rm -f /etc/systemd/system/agora-deploy-hook.service /data/agora/deploy-hook.py
systemctl daemon-reload
```

No lo revivas: `ops.deploy` cubre el mismo caso con aprobación humana, respaldo, pruebas, verificación de commit y rollback. Si hace falta un webhook externo, que llame a la API con una credencial y no a un script sin autenticación.

Lo que no pude verificar desde acá: qué commit corre hoy en `/data/agora` y si `agora` y `agora-deploy-hook` están activos. Para saberlo, en el servidor:

```bash
curl -fsS http://127.0.0.1:4300/health
git -C /data/agora rev-parse --short HEAD
systemctl status agora agora-deploy-hook
```

Si `NODE_ENV` no es `production`, `deploy.sh` **no migra**. La migración `1270` tiene que estar aplicada antes de servir este código; si falta, fallan el pulso de always-on, la autonomía de la sala y el vigilante de CI. Corré `npm run migrate` en `server/` (con el proceso parado) antes de reiniciar.

## Cambios de esta sesión, sin commitear

Nuevos:

- `server/migrations/1270_room_autonomy.sql`: agrega `room.always_on_paused` y `room.autonomy_level` (`supervised` | `semi` | `autonomous`, por defecto `autonomous`). Faltaban: el código ya las consultaba y cualquier base migrada fallaba con `column ... does not exist`.

Corregidos:

- `always-on/ci-watcher.ts` llamaba `vault.read(...)`, que no existe; ahora usa `reveal`.
- La puerta dura de AI Factory (`packs/ai-factory/mode.ts`) dejaba fusionar y desplegar sin aprobación humana si la sala era autónoma, contra su propio comentario. Ahora exige una aprobación humana registrada en el paso, siempre.
- `PAUSE_QUIET` pasa de 500 s a 150 s, que es la ventana que define el test (120 s no despierta, 160 s sí).
- El centinela de pausa ya no descarta el despertar si el agente está ocupado: deja el aviso pendiente en la bandeja y `claimInbox` lo toma cuando la sesión termina.
- `splitBuildTasks` reconoce «auditoría» como tarea de backend.
- `test/organization.test.ts` no compilaba por filas posiblemente `undefined`; agregué chequeos.
- Los tests piden datos de muestra con `seedDemo(..., { samples: true })` en `test/helpers.ts` y `test/google.test.ts`.

## Estado de verificación

En `server/`, el 2026-12-10:

- `npm run typecheck`: pasa.
- `npm test`: 317 de 324 pasan; fallan 7 en 5 archivos.

Fallos que quedan, con causa:

- `acl`: el orden de salas cambió porque Seba tiene un mensaje de muestra en Forma y el listado ordena por uso.
- `llm-routing` (429): el trabajo termina `succeeded` en vez de reintentarse. Sin causa confirmada; sospecho la red de seguridad de Gemini/`rules` en `llm/gateway.ts`.
- `marketing-workflows`: el pack registra 26 plantillas y el test espera 15.
- `soul` (3): el Soul semilla ya no dice «orgullosos»; un test pasa el id de agente `"a"` a `buildContext` y ahora se castea a uuid; `dist/index.html` no contiene «ágora» en minúscula.
- `tools`: `PUT /secrets/Nombre Inválido` devuelve 400 y el test espera 404.

No levanté la app ni miré la UI en esta sesión.

## Cómo se carga el conocimiento

- Soul de la organización (`PUT /soul/default`, sólo admin): lo heredan las salas hasta que guardan el propio.
- Soul de la sala: es lo que recibe el agente, más la pieza actual y los últimos 20 mensajes.
- Conocimiento del agente, por sala: texto, URL o id de Drive, máximo 200. Las URL no se bajan y un archivo de Drive no se lee si el texto no está pegado.
- Documentos de la organización: los busca el provider `org-knowledge` por palabras. Un PDF guarda el archivo; para que lo citen hay que pegar el texto.
- `agora_knowledge_base.md` (fuera del repo, en el escritorio) no se carga en el Soul. No lo reescribas salvo que lo pidan.

## Cómo correr

Un solo proceso a la vez. Sin `DATABASE_URL` hay un solo PGlite en `server/.data/pglite`: pará el proceso de 4300 antes de `seed`, `migrate` o `db:reset`, y confirmá que el puerto no está en LISTEN.

```powershell
cd server
npm install
npm run seed
npm run dev
```

- `npm run seed` deja las salas **vacías**. Con `npm run seed -- --demo` carga la demo (Forma, mensajes y piezas). `npm run db:reset -- --demo` reinicia y carga la demo.
- En desarrollo el server migra al arrancar (`src/server.ts`). En producción no: corré `npm run migrate` antes del deploy.
- API y mesa: http://127.0.0.1:4300

Login de dev: `POST /api/v1/auth/dev-login` con `seba@estudionorte.test` (también `julia` y `vale` en ese dominio, y `ana@tallersur.test`), password `SEED_PASSWORD_REPLACE_ME`, cookie `agora_session`.

En `server/`: `npm run typecheck` y `npm test`. No commitees secretos (`.env`, claves, `server/node_modules`, `server/dist`, `server/.data`). PowerShell 5: no uses `&&`, ni `??`, ni `head`.

## Próximos pasos

1. Commitear los cambios de esta sesión y aplicar `1270` en el servidor antes de desplegar. Si el deploy no migra, corré `npm run migrate` a mano.
2. Verificar en el servidor el commit que corre y el estado de `agora` y `agora-deploy-hook`.
3. Cerrar los 7 tests que fallan, decidiendo en cada caso si el test o el código está viejo.
4. La fábrica todavía no puede trabajar el desarrollo de esta app de punta a punta. Diagnóstico, sin implementar: el chat sí dispara `agent.reply`; el always-on es otra vía (bandeja y temporizadores) y no estaba apagado. Dani se gastó los turnos en `local.read_file`, no escribió conclusión, y el chat mostró los resúmenes. `sandbox.run` no corre este checkout: corre un code change o un repo de GitHub, y el remoto está simulado, sin token. El prompt les prohíbe escribir el working tree local. La solución propuesta es reservar el último turno para una respuesta escrita, no publicar la pared de lecturas como si fuera la conclusión, decirles en el prompt que las pruebas de esta app son `npm test` en `server/`, y recién después una vía de cambio con aprobación (rama y PR cuando haya token, no edición del árbol que está sirviendo).
5. No arrancar el split de Meet, Yogurt, PPT-Master ni un admin más grande (Uso, Permisos, Auditoría, Bóveda) antes de ese cierre. La matriz de permisos y la consola Superadmin ya existen; lo que falta es el resto del admin.

## Todavía abierto, no reabrir de cero

- `server/src/modules/meet` mezcla presencia Jitsi con LiveKit. No lo partas a ciegas.
- El worker de voz (`voice-agent/`) no está cerrado: STT/TTS contra un servidor real, scribe, consentimiento y webhooks siguen pendientes.
- Yogurt (notas de reunión local-first) y PPT-Master (PPTX editable) están en el roadmap, no implementados. Antes de incorporar código externo, identificar el upstream, la licencia y si la API se puede usar. No des por hecho que se integran directo.
- Internacionalización (`en`, `es`, `es-AR`): hay catálogos en el server, pero la UI no está traducida del todo. Las etiquetas Soul, Meet, Workflows, Tools, Agents, Drive y Live se quedan en inglés.
- Tests de aceptación de fase 4 (dos sesiones, reanudación de SSE, idempotencia, restore, 404 entre organizaciones) no están cerrados.
- GHL: sólo lectura más alta aprobada. OAuth, webhooks y mensajería son recorridos posteriores.
- Cierre vacío de un turno: el 2026-12-04, en la sala AI Factory, Tomás y Fede publicaron la frase fija «Dame un momento más…» después de leer. El arreglo local ya no usa esa frase (ver `turnReport` en `server/src/modules/agents/runtime.ts`). Falta confirmar en producción si el texto se perdió en la respuesta del modelo o en `outcomeReply`/`readableReply`. Consulta exacta, contra la base de producción:

```sql
SELECT step_key,
       result->'value'->'response'->>'text' AS texto,
       result->'value'->'response'->>'finishReason' AS finish,
       result->'value'->'response'->'toolCalls' AS herramientas
FROM job_step_result
WHERE job_id IN ('01a2417b-ff0e-7525-bd06-9db43e5d1c19', '01a2417c-2338-7c84-b7e2-466f7b9c1432')
ORDER BY job_id, step_key;
```

  Si `texto` viene vacío y `finish` es `length` o el modelo gastó la vuelta en `toolCalls`, el texto nunca existió y el cierre tiene que informarlo. Si `texto` trae contenido, el problema está en `outcomeReply`/`readableReply`.
- Si en algún equipo queda `server/.data/pglite-torn-20261129`, no abre: no lo borres ni borres `server/.data`.

## Decisiones ya tomadas

- Greenfield: no se reutiliza el runtime de Agentitos.
- LiveKit es la sala de reunión principal. Google Meet / Workspace es complementario: Drive vinculado, no sincronización en dos direcciones.
- Cuando pidan Kimi, el model slug es `kimi-k2.7-code`.
- La copy de la UI va en castellano rioplatense. No inventes un slogan.
- Las acciones irreversibles (merge, deploy, comando de servidor, activar automatización) siempre piden aprobación humana registrada. La autonomía de la sala no saltea esa puerta.

## Prompt para el siguiente agente

```text
Seguí Ágora desde CONTINUAR.md. main y origin/main están en b4b5553. El trabajo está en main; no arranques de feature/plantillas-ai-factory ni de checkpoint/2026-11-28.

Hay cambios sin commitear de la sesión del 2026-12-10: migración 1270 (room.always_on_paused y room.autonomy_level), arreglos de typecheck, la puerta dura de AI Factory y ajustes de always-on. No los pises. Antes de desplegar, aplicá 1270 en el servidor: deploy.sh no migra si NODE_ENV no es production.

El servidor vive en /data/agora, corre como systemctl agora en 127.0.0.1:4300 y tiene el hook de deploy en 127.0.0.1:4301 (agora-deploy-hook, log en /var/log/agora-deploy.log). Verificá con curl /health, git rev-parse HEAD y systemctl status antes de tocar nada.

En server/, npm run typecheck pasa y npm test deja 7 fallos conocidos (acl, llm-routing 429, marketing 26 vs 15, tres de soul y secrets 400 vs 404). No los tapes bajando aserciones sin decidir si el test o el código está viejo.

No commitees secretos, server/node_modules, server/dist ni server/.data. Un solo PGlite: matá el proceso de 4300 antes de seed, migrate o db:reset. npm run seed deja salas vacías; la demo se carga con --demo. La UI va en castellano rioplatense. Yogurt y PPT-Master siguen en el roadmap. Si pido Kimi, usá kimi-k2.7-code.
```

## Cierre 2026-12-18: SSH Odoo ISED (Odoo 16, 104.248.131.119)

- Rama: `feat/ssh-odoo-ised` (basada en `origin/fix/respuesta-contextual`). Commit con 16 archivos SSH + migración 1310.
- PR abierto: https://github.com/sebadevlife-cmd/Agora/pull/67 (base `fix/respuesta-contextual`). NO mergeado; esperando OK del usuario tras revisar el diff.
- Validación local: `npm run typecheck` OK, `vitest run test/ssh-hosts.test.ts` 11/11 OK.
- NO se tocó producción ni se desplegó. El deploy (push/PR/merge + `./deploy.sh` en `/data/agora`) queda pendiente de OK del usuario.
- Pendiente de producción (requiere acceso que este workspace no tiene):
  1. Asignar a los agentes de la sala ISED las tools `ssh.host_list`, `ssh.host_register`, `ssh.read`.
  2. Registrar el host `odoo-ised` (`odoo.ised.es` / `104.248.131.119`, puerto 22, usuario `root`) con `ssh.host_register` (aprobación humana).
  3. Cargar la clave privada en la bóveda como secreto `ssh.odoo_ised`. La clave está en Windows como `C:\Users\Sebastian\Downloads\ssh-cazorla-odoo-ised.ppk` (formato PuTTY). Hay que exportarla a OpenSSH sin passphrase (PuTTYgen → Conversions → Export OpenSSH key, o `puttygen ... -O private-openssh`) y cargarla vía campo `⟦secret⟧` del chat o Administración → Bóveda. No pegarla en el chat.
  4. Probar con `ssh.read` los comandos de solo lectura: `docker ps`, `uptime`, `tail -n 100 /var/log/sec-monitor.log`.
- La conexión real NO se probó desde este workspace (no hay acceso al servidor ni a Rooms en producción). La tool `ssh.read` usa spawn mockeado en tests.
- Archivos tocados (16): `server/migrations/1310_ssh_hosts.sql`, `server/src/modules/ssh/{module,tools}.ts`, `server/test/ssh-hosts.test.ts`, y modificaciones en `server/src/modules/agents/{activity,config,runtime,templates,tools,turn-input}.ts`, `server/src/modules/desk/ownership.ts`, `server/src/modules/superadmin/{module,ssh-hosts}.ts`, `server/src/modules/tools/{registry,service}.ts`, `server/src/packs/ai-factory/agents.ts`.

## Cierre 2026-12-22: cierre de bypass en `ssh.read`

- `origin/main` ya contiene el trabajo SSH previo (`73961a3` y anteriores; `feat/ssh-odoo-ised` era ancestro de `main`). El PR #67 no existe; se abrió un PR nuevo desde `feat/ssh-odoo-ised` actualizado a `main`.
- Cambios en `server/src/modules/superadmin/ssh-hosts.ts`: se bloquean `grep -r`/`-R`/`--recursive`, `ls -R` y comodines sobre `/etc`, `/root`, `/home`, `/proc`, `/sys`, `/var/lib`, `/var/backups`, `/var/www`, `/srv`, `/usr/local/etc`, `/run/secrets`, `/opt` y la raíz `/`; también se rechazan rutas relativas y `grep -r` sin ruta. `redactSshSecrets` ahora tacha valores entre comillas simples o dobles aunque tengan espacios.
- Validación local: `npm run typecheck` OK; `npx vitest run test/ssh-hosts.test.ts` 16/16 OK.
- No se mergeó ni se tocó producción.

## Cierre 2026-12-24: Panel de mando por sala + decisiones serverops

- Rama: `feat/room-panel` (sale de `origin/main` en `2e1bc97`). PR #10 abierto sin mergear: https://github.com/sebadevlife-cmd/Agora/pull/10. No se tocó producción.
- Panel de mando: nueva migración `1740_room_panel.sql` (`room_panel`, `room_panel_widget`) y módulo `server/src/modules/panels/` (catálogo, plantillas por pack, servicio, rutas `/rooms/:roomId/panel`, tool `room.panel` y evento `room.panel_updated`). El backend decide el pack por slug/nombre de sala y crea la plantilla al primer acceso.
- UI: pestaña «Panel» entre Conversación y Archivos (`dist/workspace.html`, `dist/panel.js`, `dist/panel.css`, `dist/app.js`, `dist/surface.js`). Hover sobre la pestaña muestra el panel en lugar del chat (sólo puntero fino); clic la fija; en touch un tap la abre. Modo Configurar agrega/quita widgets y restablece la plantilla; la tool `room.panel` (`list|add|update|remove|reset|settings`) permite al agente lo mismo desde el chat/mesa. Detalle en `docs/panel-de-mando.md`.
- Ciberinteligencia: plantilla `servers`, `cti.findings`, `cti.rules`, `status`, `alerts`; alta de servidores en `ssh_host` desde el panel (sólo dueño con rol `manage`, sin guardar claves: referencia el secreto de bóveda `ssh.*`), toggle de vigilancia, y controles CTI (`health`, `network`, `audit`, `forensic`, in-app, email, webhook, `diskPct` 92 por defecto) que guarda `cti.rules`. El collector `serverops` todavía no existe: la UI avisa que los controles se activan en Fase 1.
- Mini-panel de la barra superior (`#top-pulse`): servicios supervisados con puntos luminosos (verde/ámbar/gris según `ssh_host` + bóveda) y sección de emergencia que sólo aparece con avisos abiertos `action` de la sala, con título, motivo y «Ver aviso» (abre Avisos). Ruta nueva `GET /rooms/:roomId/panel/pulse`; se refresca por SSE y cada 20 s; el chip de servicios abre el panel fijado cuando la sala tiene widget `servers`. Sin collector, el punto refleja registro + clave, no salud en vivo.
- Validación local: `npx tsc --noEmit` OK; `node --check` de `panel.js`, `app.js` y `surface.js` OK; `npx vitest run test/room-panel.test.ts` 9/9 OK. En navegador local se verificó el pulso con dos servidores y una emergencia, el estado sin emergencia tras resolver el aviso, el clic en servicios (abre Panel) y en «Ver aviso» (abre Avisos). En navegador (PGlite + seed demo) se verificó la plantilla CTI, hover/click, alta de servidor desde el formulario y modo Configurar. No se probó contra Postgres real ni producción.
- Serverops: decisiones cerradas en `docs/server-control-plane.md` §8 (usuario dedicado en hosts nuevos; habilitar primero odoo-ised y agora-prod; disco 92 % para todos; retención aprobada; recomendaciones de backups/PostgreSQL y notificaciones). El SQL propuesto pasa a `1750_server_control_plane.sql` para no chocar con `1730_centinela.sql` ni `1740_room_panel.sql`. Falta confirmar ruta/patrón de backup real por host y datos de PostgreSQL; luego Fase 1.
- Para probar la UI local: `cd server && SEED_PASSWORD=... npm run seed -- --demo`, `PORT=3000 npx tsx src/server.ts` y entrar con acceso rápido de desarrollo. La base PGlite local tiene datos de demo y un host de prueba; no va al commit.
