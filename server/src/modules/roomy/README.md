# Roomy · etapa 1: contrato y datos base

Roomy es la asistente personal de cada persona humana en una organización. No es un agente, no es miembro de una sala y no tiene identidad propia en Rooms. Cada lectura o escritura futura se hará con la identidad de su dueño y con su membresía comprobada en ese momento. La auditoría guarda que la acción la hizo Roomy en nombre de esa persona.

**Esta etapa no activa capacidades.** No hay herramientas de Roomy, no se llama a ningún modelo, no se leen salas y no se crean trabajos ni despertares. Sólo existen los datos, las guardas y las rutas de configuración y memoria personal.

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
| `GET /roomy/me/usage` | dueño | Gasto y topes propios de Roomy. |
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
- En la etapa 1 los límites se guardan y se muestran, pero todavía no cortan llamadas.

## Archivos

- `server/migrations/1600_roomy_base.sql`
- `server/src/modules/roomy/constants.ts`
- `server/src/modules/roomy/service.ts`
- `server/src/modules/roomy/module.ts`
- `server/test/roomy-base.test.ts`

## Etapa 2

Leer y entender: explicar Rooms, listar y resumir con permisos del dueño, armar la vista de estado, sumar el panel lateral y mostrar cuota y costo. Ahí se consumen estas tablas y guardas, sin agregar todavía escrituras en salas.
