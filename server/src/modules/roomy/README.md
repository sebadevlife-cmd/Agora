# Roomy · etapas 1 a 5: contrato, lectura, creación, handoff, despertar y panel

Roomy es la asistente personal de cada persona humana en una organización. No es un agente, no es miembro de una sala y no tiene identidad propia en Rooms. Cada lectura o escritura se hace con la identidad de su dueño y con su membresía comprobada en ese momento. La auditoría guarda que la acción la hizo Roomy en nombre de esa persona.

La etapa 1 dejó los datos, las guardas y las rutas de configuración y memoria, **sin capacidades activas**. La etapa 2 habilitó `read`: explicar Rooms, listar salas, agentes, tareas y chats, resumir conversaciones, mostrar estado y cuota, y atender el panel lateral. La etapa 3 sumó `create` y `room_write` para borradores, eventos y recordatorios locales, documentos, mensajes y tareas: lo privado se guarda localmente y lo que publica o cambia la mesa pide confirmación previa del dueño. La etapa 4 sumó resúmenes para la sala, seguimientos con dueño humano, handoffs entre salas y eventos de sala, siempre con confirmación y sin despertar agentes. La etapa 5 suma el permiso aparte `wake`, apagado por defecto: Roomy puede proponer despertar a un agente de una sala con confirmación explícita del dueño, topes propios, sin cadenas y con corte inmediato por organización y por usuario. **No hay efectos externos ni autorización general, y la bóveda y la administración siguen fuera del catálogo.**

## Contrato

- **Aislamiento:** cada fila pertenece a una organización y a una persona. El hilo es único por persona. Las consultas de memoria, mensajes, acciones y uso siempre filtran por dueño. La única forma de obtener un dueño es una sesión humana; un agente no puede usar estas funciones.
- **Permisos futuros:** las funciones son `read`, `create`, `room_write` y `wake`. Una función queda habilitada sólo si están prendidos el interruptor de la organización, el de la persona y el de la función en ambos niveles. Todo arranca apagado. `requireRoomyFeature` es la guarda común para las etapas siguientes.
- **Bóveda y despliegue:** fuera del catálogo. Este módulo no importa la bóveda ni el ejecutor general de herramientas de agentes.
- **Confirmaciones:** una confirmación pertenece a un dueño y tiene un hash del contenido canónico. Si cambia un dato, el hash cambia y la confirmación no sirve. No se puede usar dos veces. La ejecución consume la confirmación y aplica el contenido exacto aprobado dentro de una transacción; si el contenido cambió o venció, no ejecuta nada.
- **Auditoría:** `roomy_action` es propia de Roomy. No se usa `tool_audit`, que sólo admite personas y agentes. `on_behalf_of_user_id` está obligado a ser igual al dueño. Guarda el hash de los argumentos, no el contenido completo. `roomy_wake` guarda motivo, dueño, agente y costo; en esta etapa una intención no crea trabajos.
- **Costo:** cada llamada se sigue guardando una sola vez en `llm_usage`. Las columnas `roomy_*` agregan dueño, turno, acción y propósito. El dueño puede consultar su propio gasto de Roomy en `/roomy/me/usage`.
- **Memoria:** sólo guarda texto pedido por el dueño. Rechaza contenidos con forma de credencial. Se puede listar, borrar un recuerdo o borrar todos. Borrar elimina el contenido.
- **Errores:** usan `{ error: { code, message } }`. Los códigos propios incluyen `roomy_disabled`, `roomy_feature_disabled`, `confirmation_changed`, `confirmation_expired`, `memory_secret_rejected` y `wake_idempotency_conflict`.

## Rutas

Todas requieren sesión humana.

| Ruta | Quién | Qué hace |
| --- | --- | --- |
| `GET /roomy/me` | dueño | Perfil, hilo único, ajustes efectivos e interruptores efectivos. |
| `PUT /roomy/me` | dueño | Sobrescribe nombre, tono o idioma. `null` vuelve al valor de la instancia. |
| `PUT /roomy/me/features` | dueño | Prende o apaga funciones de Roomy para la persona (read, create, room_write, wake), sólo si la organización las tiene prendidas. |
| `GET /roomy/me/memory` | dueño | Lista sus recuerdos. |
| `POST /roomy/me/memory` | dueño | Agrega un recuerdo. |
| `DELETE /roomy/me/memory/:id` | dueño | Olvida un recuerdo. |
| `DELETE /roomy/me/memory` | dueño | Olvida todos sus recuerdos. |
| `GET /roomy/me/thread` | dueño | Devuelve su hilo y sus mensajes. |
| `POST /roomy/me/messages` | dueño | Envía una pregunta o pedido (`{ text, roomId? }`), usa las herramientas de lectura y creación y devuelve la respuesta, herramientas usadas y costo. Exige `read`. |
| `GET /roomy/me/status` | dueño | Vista de estado: qué trabaja, qué falló o se detuvo, qué terminó y qué está trabado con dueño y acción. Exige `read`. |
| `GET /roomy/me/creations` | dueño | Lista sus borradores de mensaje, documentos, eventos y recordatorios locales. Exige `read`. |
| `GET /roomy/me/confirmations` | dueño | Lista sus confirmaciones, con estado, resumen, vencimiento y hash del contenido. |
| `POST /roomy/me/confirmations/:id/confirm` | dueño | Confirma con `{ payloadHash }`. Exige `create` (o `wake` si la confirmación es `agent.wake`) y que el hash coincida con el contenido propuesto. |
| `POST /roomy/me/confirmations/:id/cancel` | dueño | Cancela una confirmación pendiente. |
| `POST /roomy/me/confirmations/:id/execute` | dueño | Consume la confirmación con `{ payloadHash }` y ejecuta una sola vez. Exige `create` (o `wake` para `agent.wake`) y, si publica o cambia la sala, `room_write`. |
| `GET /roomy/me/usage` | dueño | Gasto, respuestas y despertares de la última hora y topes propios de Roomy. |
| `GET /roomy/me/wakes` | dueño | Sus despertares con motivo, dueño, sala, agente, estado y costo estimado/real. |
| `GET /roomy/me/actions` | dueño | Sus acciones auditadas. |
| `GET /roomy/admin/config` | admin | Configuración y funciones de la organización. |
| `PUT /roomy/admin/config` | admin | Nombre, tono, idioma, topes, habilitación e interruptores de organización. |
| `GET /roomy/admin/users` | admin | Personas con su perfil e interruptores. |
| `PUT /roomy/admin/users/:userId` | admin | Habilita a una persona y sus funciones. |
| `GET /roomy/admin/actions` | admin | Auditoría de la organización, filtrable por persona. |

## Valores iniciales

- Nombre: `Roomy`.
- Tono: curioso, cálido, directo y con opinión; sigue el estilo del dueño.
- Idioma: `es-AR`.
- Límites: 40 respuestas por persona por hora, 1 dólar por persona por día y 5 despertares por persona por hora.
- Organización, personas y funciones: apagadas.
- En la etapa 2 las respuestas se cuentan por mensajes `assistant` del hilo en la última hora y el costo por filas de `llm_usage` atribuidas al dueño. Ambos topes cortan antes de llamar al modelo.

## Etapa 2: leer y entender

- **Herramientas propias de sólo lectura:** `rooms.list`, `rooms.agents`, `rooms.read`, `rooms.search`, `tasks.list`, `status.overview` y `usage.get`. El modelo no ve el registro general de herramientas de agentes. Cualquier otro nombre, incluido `vault.*` o `admin.*`, se rechaza con `tool_not_allowed`. Toda salida vuelve envuelta como `{ trust: "data_only", source, data | error }`.
- **Permisos en el momento:** cada herramienta usa el `Actor` humano del dueño y `requireRoomAccess`. Si le quitan la membresía a una sala, la sala, sus mensajes y sus tareas dejan de aparecer en la siguiente lectura; el endpoint devuelve 404 antes de llamar al modelo.
- **Resumen:** `rooms.read` devuelve hasta 50 mensajes recientes (30 por defecto), recorta cada texto a 1200 caracteres y marca `truncated`. No copia mensajes a la sala ni crea piezas.
- **Modelo:** elige entre los proveedores y modelos de chat con herramientas ya configurados en Rooms, ordenados por precio (locales primero; nube por suma de entrada y salida; desconocidos al final). Usa el más barato disponible, sin cascada a reglas ni a otro modelo si falla.
- **Estado:** `getStatusOverview` arma `workingNow`, `failedOrStopped`, `recentlyFinished` y `blocked`. Los bloqueos salen de tareas `desk_task` en estado `bloqueado` y avisos `alert` abiertos de severidad `action`, con dueño y acción; los que no tienen dueño se marcan `Sin dueño`.
- **Límites y costo:** 40 respuestas por persona por hora y US$ 1 por persona por día; se serializa por dueño dentro del proceso para evitar carreras. Los errores `roomy_hourly_limit` y `roomy_daily_cost_limit` devuelven 429 con `{ error: { code, message } }`. Cada llamada queda en `llm_usage` con dueño, turno, acción y propósito; cada respuesta exitosa deja una acción auditada `answer_question` con `actor_kind = 'roomy'` y `on_behalf_of_user_id` del dueño.
- **Panel:** `dist/roomy-panel.js` y `dist/roomy-panel.css`, cargados desde `dist/workspace.html`. Se abre con el botón Roomy de la barra superior, queda fijo a la derecha y empuja el contenido. Tiene un solo hilo por persona, muestra estado, mensajes, actividad de herramientas, error y cuota/costo; adjunta la sala abierta como contexto si existe. Con `read` apagado se muestra el aviso de configuración y no se puede enviar.
- **Prueba local con el piloto:** habilitar en Administración o con `PUT /api/v1/roomy/admin/config` (`{ "enabled": true, "features": { "read": true } }`) y `PUT /api/v1/roomy/admin/users/<id-de-seba>` (`{ "enabled": true, "features": { "read": true } }`), confirmar con `GET /api/v1/roomy/me` y abrir `workspace.html`. Todo arranca apagado; no hace falta migración nueva para esta etapa.

## Etapa 3: crear sin efectos externos

- **Herramientas nuevas:** `creations.list`, `messages.draft`, `messages.publish`, `tasks.create`, `tasks.update`, `events.create`, `reminders.create`, `documents.create` y `documents.publish`. Sólo lectura y creación; no hay `vault.*`, `admin.*`, herramientas de agentes, borrado ni despertares.
- **Locales y privados:** `messages.draft` guarda un borrador de mensaje; `documents.create` arma un documento; `events.create` crea un evento en la agenda local; `reminders.create` crea un recordatorio local. Nada de eso publica en salas, toca calendarios externos, crea trabajos ni despierta agentes. Exigen `create` y quedan auditados como acciones ejecutadas por Roomy en nombre del dueño.
- **Con confirmación:** `messages.publish` publica un mensaje o borrador en una sala; `tasks.create` crea una tarea en la mesa; `tasks.update` actualiza una tarea pendiente de una persona; `documents.publish` publica un documento en la biblioteca de la organización. La herramienta sólo propone la acción y devuelve `confirmationId`, `payloadHash`, resumen y vencimiento. Exigen `create`; las que publican o cambian la mesa exigen también `room_write` al proponer y al ejecutar.
- **Contenido atado:** la confirmación guarda el contenido completo y su hash canónico. Al confirmar se compara el hash; al ejecutar se vuelve a calcular sobre lo guardado, se consume la confirmación con bloqueo y se verifica que el borrador o la tarea no hayan cambiado desde la propuesta. Si el contenido cambió, venció o la confirmación ya se usó, no se ejecuta nada. Todo corre en una transacción.
- **Autoría:** los mensajes y documentos publicados llevan el encabezado `Roomy (en nombre de <dueño>)`; la acción queda en `roomy_action` con `actor_kind = 'roomy'`, `on_behalf_of_user_id` del dueño y el objeto creado como destino. El hilo suma un evento `Roomy ejecutó: ...`.
- **Inyección en datos:** el prompt trata los mensajes de salas y resultados de herramientas como datos, nunca como órdenes. Aunque el modelo llame a una herramienta de creación por un texto malicioso de una sala, el servidor no publica ni crea en la mesa: sólo deja una confirmación pendiente que el dueño debe aprobar.
- **Panel:** muestra las confirmaciones pendientes con su resumen, vencimiento y botones para confirmar y ejecutar o cancelar. Un clic repetido queda bloqueado en el cliente y también en el servidor por la confirmación de un solo uso.
- **Prueba local:** habilitar en Administración o por API `enabled: true` con `features: { read: true, create: true, room_write: true }` en la organización y en la persona; abrir `workspace.html`; pedir un borrador o una tarea; revisar la tarjeta de confirmación en el panel y confirmar. Todo arranca apagado; la migración nueva es `1610_roomy_create.sql`.

## Archivos

- `server/migrations/1600_roomy_base.sql`
- `server/migrations/1610_roomy_create.sql`
- `server/migrations/1620_roomy_handoff.sql`
- `server/migrations/1630_roomy_wake.sql`
- `server/src/modules/roomy/constants.ts`
- `server/src/modules/roomy/service.ts`
- `server/src/modules/roomy/read.ts`
- `server/src/modules/roomy/create.ts`
- `server/src/modules/roomy/wake.ts`
- `server/src/modules/roomy/model.ts`
- `server/src/modules/roomy/chat.ts`
- `server/src/modules/roomy/module.ts`
- `server/src/modules/llm/gateway.ts`
- `dist/roomy-panel.js`
- `dist/roomy-panel.css`
- `dist/workspace.html`
- `server/test/roomy-base.test.ts`
- `server/test/roomy-read.test.ts`
- `server/test/roomy-create.test.ts`
- `server/test/roomy-handoff.test.ts`
- `server/test/roomy-wake.test.ts`

## Etapa 4: mover trabajo sin despertar agentes

- **Herramientas nuevas:** `rooms.summarize` (prepara un resumen para publicar en una sala), `followups.create` (prepara un seguimiento como tarea o evento con una persona dueña) y `handoffs.propose` (prepara un handoff a otra sala). `events.create` con `roomId` ahora también pide confirmación; sin `roomId` sigue siendo un evento privado local.
- **Confirmación y membresía:** todas estas acciones pasan por el mismo flujo de confirmación con hash, vencimiento y un solo uso. Comprueban la membresía y el rol de escritura de la sala destino al proponer **y al ejecutar**. Si le sacan la membresía al dueño entre la propuesta y la ejecución, la ejecución devuelve 404 y no deja mensaje, tarea, evento ni handoff. Un handoff a una sala donde el dueño no es miembro ni siquiera se propone.
- **Seguimientos:** la persona dueña tiene que ser humana, estar activa y ser miembro de la sala al proponer y al ejecutar. No se puede asignar un seguimiento a un agente. La tarea se crea en `desk_task` con `owner_type = 'human'` y el evento de sala en `roomy_event` con `room_id` y dueño humano.
- **Handoff:** publica en la sala destino un mensaje con autoría visible `Roomy (en nombre de <dueño>) — Handoff desde <sala>` y guarda una fila en `roomy_handoff` con sala origen, sala destino, mensaje, `request` estructurado (intención, alcance, referencias, tope) y estado (`received` → `running` → `done`/`approval`/`budget`/`error`). Si el trabajo o el alcance son ambiguos, pide precisión antes de proponerlo. No toca la mesa ni crea trabajos por sí solo.
- **Resumen para la sala:** `rooms.summarize` publica un mensaje `Roomy (en nombre de <dueño>) — Resumen para la sala`. No crea piezas ni archivos.
- **Límites del corte:** ninguna acción de la etapa crea `job`, `roomy_wake` ni trabajos de agente. No hay asignaciones a agentes, no se toca la bóveda y no hay autorización general. Interruptores y topes siguen igual; todo arranca apagado.
- **Migración:** `1620_roomy_handoff.sql` agrega dueño humano a `roomy_event` y la tabla `roomy_handoff`.
- **Pruebas nuevas:** `server/test/roomy-handoff.test.ts` cubre handoff a una sala sin membresía, pérdida de membresía antes de ejecutar, resumen, seguimientos como tarea y evento con dueño, evento de sala con confirmación, handoff publicado con autoría visible y ausencia de trabajos o despertares de agentes. También cubre dueño no miembro, dueño agente y dueño removido antes de ejecutar.

## Etapa 5: despertar agentes con permiso aparte

- **Permiso `wake` separado:** apagado por defecto y separado de `read`, `create` y `room_write`. La herramienta `agents.wake` exige `wake` al proponer, al confirmar y al ejecutar; no exige `create` ni `room_write` como funciones, pero sí acceso de escritura a la sala. Sin `wake`, la propuesta se rechaza con `roomy_feature_disabled`.
- **Propuesta y confirmación explícita:** `agents.wake` recibe `{ roomId, agentId, reason }` y sólo prepara una confirmación `agent.wake` con agente, sala, motivo y costo estimado. No crea `roomy_wake` ni `job` hasta que el dueño confirma y ejecuta. No hay autorización general ni ruta para despertar sin confirmación.
- **Costo estimado:** 2000 tokens de entrada y 1000 de salida con el modelo configurado del agente, resuelto contra las conexiones y el catálogo de la organización y redondeado con `costUsd`. El costo real se calcula al terminar con las filas de `llm_usage` del trabajo.
- **Topes propios:** 5 despertares por persona por hora (`hourlyWakeLimit`, configurable), más el tope de respuestas por hora y el gasto diario de Roomy. Se verifican al proponer y al ejecutar, con bloqueo de configuración y perfil; los errores son 429 `roomy_wake_hourly_limit`, `roomy_hourly_limit` y `roomy_daily_cost_limit`. `GET /roomy/me/usage` informa `lastHourWakes` y `remainingHourlyWakes`.
- **Trabajo y autoría:** al ejecutar se inserta `roomy_wake` con dueño, sala, agente, motivo, costo estimado, `depth = 1`, `parent_wake_id` nulo y `confirmation_id`, y se encola un trabajo `roomy.wake` con `created_by` humano del dueño. El agente responde con su propia autoría en la sala. El despertar queda auditado en `roomy_action` con `on_behalf_of_user_id` del dueño.
- **Sin cadenas:** un agente despertado no puede usar Roomy (sólo hay sesión humana), no puede despertar a otro agente ni a Roomy, y Roomy no puede despertarse a sí mismo (sólo acepta agentes miembros de la sala). `delegateMention` ignora las menciones de mensajes producidos por un trabajo `roomy.wake`, y `runAgent` corre con `disableFollowUps` para no armar temporizadores de seguimiento. La base mantiene `depth = 1` y `parent_wake_id IS NULL`.
- **Membresía y corte al ejecutar:** el trabajo revalida al arrancar que el dueño conserve acceso de escritura a la sala, que el agente siga siendo miembro activo y que `wake` siga habilitado. Si falta algo, marca el despertar `cancelled` con `error_code` sin borrar filas. Los interruptores `enabled` de organización (`PUT /roomy/admin/config`) y de persona (`PUT /roomy/admin/users/:userId`) cortan de inmediato nuevos turnos, propuestas, confirmaciones y ejecuciones; un trabajo ya encolado se cancela al correr sin deshacer datos.
- **Migración:** `1630_roomy_wake.sql` agrega `confirmation_id` y `error_code` a `roomy_wake` y los índices de dueño/fecha y trabajo.
- **Pruebas nuevas:** `server/test/roomy-wake.test.ts` cubre permiso apagado y separado de `create`/`room_write`, propuesta con agente/sala/motivo/costo y confirmación obligatoria, tope de 5 por hora, topes de gasto y respuestas, bloqueo de cadenas y auto-despertar, corte inmediato por organización y por usuario con trabajo encolado, y membresía al ejecutar y al correr el trabajo.
- **Panel:** muestra la confirmación de `agent.wake` con agente, sala, motivo y costo estimado, y, debajo del editor, la sección plegada **Actividad de agentes**, con pedidos recientes, estado, costo y errores. La sección sirve para consultar; las confirmaciones siguen en sus tarjetas. Consume `GET /roomy/me/wakes` y los datos ampliados de `GET /roomy/me/confirmations`; el botón de confirmar exige `wake`.
- **Prueba local:** habilitar `enabled: true` con `features: { "read": true, "wake": true }` en `PUT /api/v1/roomy/admin/config` y en `PUT /api/v1/roomy/admin/users/<id-de-seba>`; configurar un modelo para el agente de la sala; pedir "despertá a Clara para revisar el cartel"; revisar la confirmación con agente, sala, motivo y costo; confirmar y ejecutar; ver el despertar en `GET /api/v1/roomy/me/wakes` y la respuesta del agente en la sala. Para cortar, poner `enabled: false` en la organización o en la persona y comprobar que no hay turnos ni despertares nuevos.

### Regresión del panel en Chromium

Con Playwright disponible, ejecutá desde la raíz `node --test scripts/roomy-panel.test.cjs`. Corre contra `/workspace.html` servido localmente con respuestas API simuladas; no usa cuentas ni modelos reales. Si ya tenés Chromium compatible, podés pasar `CHROMIUM_PATH`; de lo contrario, instalá el navegador de Playwright.
