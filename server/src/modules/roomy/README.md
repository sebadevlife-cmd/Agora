# Roomy · etapas 1 y 2: contrato, lectura y panel

Roomy es la asistente personal de cada persona humana en una organización. No es un agente, no es miembro de una sala y no tiene identidad propia en Rooms. Cada lectura o escritura se hace con la identidad de su dueño y con su membresía comprobada en ese momento. La auditoría guarda que la acción la hizo Roomy en nombre de esa persona.

La etapa 1 dejó los datos, las guardas y las rutas de configuración y memoria, **sin capacidades activas**. La etapa 2 habilita sólo `read`: explicar Rooms, listar salas, agentes, tareas y chats, resumir conversaciones, mostrar estado y cuota, y atender el panel lateral. **No hay escrituras en salas, no se crean trabajos ni despertares y no se toca la bóveda ni la administración.**

## Contrato

- **Aislamiento:** cada fila pertenece a una organización y a una persona. El hilo es único por persona. Las consultas de memoria, mensajes, acciones y uso siempre filtran por dueño. La única forma de obtener un dueño es una sesión humana; un agente no puede usar estas funciones.
- **Permisos futuros:** las funciones son `read`, `create`, `room_write` y `wake`. Una función queda habilitada sólo si están prendidos el interruptor de la organización, el de la persona y el de la función en ambos niveles. Todo arranca apagado. `requireRoomyFeature` es la guarda común para las etapas siguientes.
- **Bóveda y despliegue:** fuera del catálogo. Este módulo no importa la bóveda ni el ejecutor general de herramientas de agentes.
- **Confirmaciones:** una confirmación pertenece a un dueño y tiene un hash del contenido canónico. Si cambia un dato, el hash cambia y la confirmación no sirve. No se puede usar dos veces. La ejecución de acciones llega en la etapa 3.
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
| `POST /roomy/me/messages` | dueño | Envía una pregunta o pedido de resumen (`{ text, roomId? }`) y devuelve la respuesta, herramientas usadas y costo. Exige `read`. |
| `GET /roomy/me/status` | dueño | Vista de estado: qué trabaja, qué falló o se detuvo, qué terminó y qué está trabado con dueño y acción. Exige `read`. |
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

## Archivos

- `server/migrations/1600_roomy_base.sql`
- `server/src/modules/roomy/constants.ts`
- `server/src/modules/roomy/service.ts`
- `server/src/modules/roomy/read.ts`
- `server/src/modules/roomy/model.ts`
- `server/src/modules/roomy/chat.ts`
- `server/src/modules/roomy/module.ts`
- `server/src/modules/llm/gateway.ts`
- `dist/roomy-panel.js`
- `dist/roomy-panel.css`
- `dist/workspace.html`
- `server/test/roomy-base.test.ts`
- `server/test/roomy-read.test.ts`

## Etapa 3

Crear sin efectos externos: borradores, tareas, eventos, recordatorios y documentos. Toda publicación o efecto externo pide confirmación del dueño y usa el mecanismo de confirmaciones atadas al hash y de un solo uso. Sin despertares todavía; eso queda para la etapa 4 con su permiso aparte.
