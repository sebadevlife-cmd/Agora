# Roomy · etapas 1 a 4: contrato, lectura, creación, handoff y panel

Roomy es la asistente personal de cada persona humana en una organización. No es un agente, no es miembro de una sala y no tiene identidad propia en Rooms. Cada lectura o escritura se hace con la identidad de su dueño y con su membresía comprobada en ese momento. La auditoría guarda que la acción la hizo Roomy en nombre de esa persona.

La etapa 1 dejó los datos, las guardas y las rutas de configuración y memoria, **sin capacidades activas**. La etapa 2 habilitó `read`: explicar Rooms, listar salas, agentes, tareas y chats, resumir conversaciones, mostrar estado y cuota, y atender el panel lateral. La etapa 3 sumó `create` y `room_write` para borradores, eventos y recordatorios locales, documentos, mensajes y tareas: lo privado se guarda localmente y lo que publica o cambia la mesa pide confirmación previa del dueño. La etapa 4 suma resúmenes para la sala, seguimientos con dueño humano, handoffs entre salas y eventos de sala, siempre con confirmación y sin despertar agentes. **No hay efectos externos, despertares ni autorización general, no se crean trabajos para agentes y la bóveda y la administración siguen fuera del catálogo.**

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
| `GET /roomy/me/memory` | dueño | Lista sus recuerdos. |
| `POST /roomy/me/memory` | dueño | Agrega un recuerdo. |
| `DELETE /roomy/me/memory/:id` | dueño | Olvida un recuerdo. |
| `DELETE /roomy/me/memory` | dueño | Olvida todos sus recuerdos. |
| `GET /roomy/me/thread` | dueño | Devuelve su hilo y sus mensajes. |
| `POST /roomy/me/messages` | dueño | Envía una pregunta o pedido (`{ text, roomId? }`), usa las herramientas de lectura y creación y devuelve la respuesta, herramientas usadas y costo. Exige `read`. |
| `GET /roomy/me/status` | dueño | Vista de estado: qué trabaja, qué falló o se detuvo, qué terminó y qué está trabado con dueño y acción. Exige `read`. |
| `GET /roomy/me/creations` | dueño | Lista sus borradores de mensaje, documentos, eventos y recordatorios locales. Exige `read`. |
| `GET /roomy/me/confirmations` | dueño | Lista sus confirmaciones, con estado, resumen, vencimiento y hash del contenido. |
| `POST /roomy/me/confirmations/:id/confirm` | dueño | Confirma con `{ payloadHash }`. Exige `create` y que el hash coincida con el contenido propuesto. |
| `POST /roomy/me/confirmations/:id/cancel` | dueño | Cancela una confirmación pendiente. |
| `POST /roomy/me/confirmations/:id/execute` | dueño | Consume la confirmación con `{ payloadHash }` y ejecuta una sola vez. Exige `create` y, si publica o cambia la sala, `room_write`. |
| `GET /roomy/me/usage` | dueño | Gasto, respuestas de la última hora y topes propios de Roomy. |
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
- `server/src/modules/roomy/constants.ts`
- `server/src/modules/roomy/service.ts`
- `server/src/modules/roomy/read.ts`
- `server/src/modules/roomy/create.ts`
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

## Etapa 4: mover trabajo sin despertar agentes

- **Herramientas nuevas:** `rooms.summarize` (prepara un resumen para publicar en una sala), `followups.create` (prepara un seguimiento como tarea o evento con una persona dueña) y `handoffs.propose` (prepara un handoff a otra sala). `events.create` con `roomId` ahora también pide confirmación; sin `roomId` sigue siendo un evento privado local.
- **Confirmación y membresía:** todas estas acciones pasan por el mismo flujo de confirmación con hash, vencimiento y un solo uso. Comprueban la membresía y el rol de escritura de la sala destino al proponer **y al ejecutar**. Si le sacan la membresía al dueño entre la propuesta y la ejecución, la ejecución devuelve 404 y no deja mensaje, tarea, evento ni handoff. Un handoff a una sala donde el dueño no es miembro ni siquiera se propone.
- **Seguimientos:** la persona dueña tiene que ser humana, estar activa y ser miembro de la sala al proponer y al ejecutar. No se puede asignar un seguimiento a un agente. La tarea se crea en `desk_task` con `owner_type = 'human'` y el evento de sala en `roomy_event` con `room_id` y dueño humano.
- **Handoff:** publica en la sala destino un mensaje con autoría visible `Roomy (en nombre de <dueño>) — Handoff desde <sala>` y guarda una fila en `roomy_handoff` con sala origen, sala destino y mensaje. No toca la mesa ni crea trabajos.
- **Resumen para la sala:** `rooms.summarize` publica un mensaje `Roomy (en nombre de <dueño>) — Resumen para la sala`. No crea piezas ni archivos.
- **Límites del corte:** ninguna acción de la etapa crea `job`, `roomy_wake` ni trabajos de agente. No hay asignaciones a agentes, no se toca la bóveda y no hay autorización general. Interruptores y topes siguen igual; todo arranca apagado.
- **Migración:** `1620_roomy_handoff.sql` agrega dueño humano a `roomy_event` y la tabla `roomy_handoff`.
- **Pruebas nuevas:** `server/test/roomy-handoff.test.ts` cubre handoff a una sala sin membresía, pérdida de membresía antes de ejecutar, resumen, seguimientos como tarea y evento con dueño, evento de sala con confirmación, handoff publicado con autoría visible y ausencia de trabajos o despertares de agentes. También cubre dueño no miembro, dueño agente y dueño removido antes de ejecutar.

## Etapa 5

Despertar agentes con permiso aparte (`wake`), topes propios y sin cadenas: una intención de Roomy podrá crear un trabajo para un agente de una sala respetando la membresía y la autoría. Queda fuera de este corte, junto con la autorización general y cualquier efecto externo.
