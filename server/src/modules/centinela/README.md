# Centinela de bloqueos

Centinela proactivo de Rooms. Revisa los avisos abiertos con acceso amplio de lectura, intenta resolver
solo lo razonable y deja activos únicamente los avisos que necesitan a una persona.

- Revisa al aparecer un aviso (con una espera corta de 60 s para agrupar) y luego cada 4 horas
  (configurable con `PUT /centinela/config`).
- Arranca en **modo simulación**: calcula y audita lo que haría, sin aplicar cambios.
- No lee `vault_secret.ciphertext` ni el valor de ninguna clave. Trabaja con metadatos y pruebas de estado
  (existe / está habilitada / está asignada).
- Todo pasa por `sanitize.ts`, que redacta claves pegadas por error en avisos o tareas.

## Catálogo de causas

| Causa | Qué es | ¿Solo? | Qué hace el centinela |
| --- | --- | --- | --- |
| `credencial_sin_asignar` | La credencial está en la bóveda pero la herramienta que la usa no está habilitada en la sala o no está asignada al agente. | Sí | Habilita la herramienta en la sala, la asigna al agente, reintenta la tarea y despierta al agente. |
| `credencial_faltante` | La credencial no existe en la bóveda. | No | Pedido corto a una persona: cargar la clave en la Bóveda (campo secreto). |
| `herramienta_no_asignada` | La herramienta existe en el catálogo pero no está habilitada en la sala o no está asignada al agente. | Sí (si no es sensible) | Habilita, asigna, reintenta y despierta. Si tiene capacidad sensible, pide decisión. |
| `sala_sin_repo` | La sala no tiene repositorio montado (`localRoot`/`allowedRepos`) o GitHub está en modo simulado. | Sí, si el destino es único y seguro | Mueve la tarea a la sala con repo y a su proyecto del mismo título; si no, pide decisión. |
| `conector_no_implementado` | Hay credencial y conector, pero ninguna herramienta registrada los usa. | No | Pedido a una persona: implementar o habilitar la herramienta del conector. |
| `falta_dato_persona` | Falta host, usuario, contraseña, un reemplazo de ruta local o una decisión. | No | Pedido corto (1 a 3 campos o sí/no) y pausa el aviso mientras espera. |
| `duplicado_obsoleto` | Tarea marcada como duplicada, o repetida en otra sala. | Sí | Cierra o descarta el aviso duplicado. |
| `proyecto_ejemplo` | Cierre de un proyecto de ejemplo, demo o prueba (por ejemplo `T-202`). | Sí | Agrupa los repetidos, cierra los avisos y no vuelve a generar cierres de proyectos de ejemplo. |
| `requiere_revision` | El centinela no reconoce la causa con seguridad. | No | Pedido de decisión a una persona; no adivina. |

## Acciones autónomas permitidas

Sólo cuando son razonables y de bajo riesgo, y sólo si están dentro de los topes de la pasada:

- `habilitar_herramienta_sala`: prende `room_tool_setting.enabled` para una herramienta del catálogo.
  No toca `requires_approval` (publicar, fusionar y desplegar siguen pidiendo aprobación humana).
- `asignar_herramienta_agente`: agrega la herramienta concreta a `toolIds` del agente en la sala
  (`room_agent_config.overrides`). No asigna herramientas con capacidad sensible (`deploy.production`,
  `ads.publish`, `billing.manage`, `email.send`, `code.merge`).
- `reintentar_tarea`: pasa la tarea de `bloqueado` a `en curso` cuando la condición de salida ya se cumplió.
- `reemplazar_ruta_local_por_credencial`: reemplaza en el detalle de la tarea una ruta local de Windows
  (`.ppk`) por el nombre de la credencial SSH de la bóveda.
- `mover_tarea_a_sala_con_repo`: mueve la tarea al proyecto del mismo título en una sala con repositorio.
- `despertar_agente`: deja en la bandeja (`agent_inbox`) un mensaje «Tarea concreta» con la tarea que debe
  completar. Idempotente por aviso y agente.
- `archivar_proyecto`: pasa a `archivado` el proyecto de ejemplo o prueba (por ejemplo `T-202`) sin borrarlo.
- `cerrar_aviso` / `agrupar_avisos`: cierra duplicados u obsoletos; agrupa avisos con la misma huella
  sumando el contador (`occurrences`).

Topes por defecto: 15 acciones y 5 despertares por pasada, intervalo de 4 horas y tope diario de
costo de US$ 1 (el centinela no usa modelo: el costo real es US$ 0).

## Acciones que siempre son humanas

Crear una clave o secreto, borrar un proyecto, publicar o desplegar en producción, gastar dinero o aprobar
un permiso sensible. En esos casos queda un `centinela_request` (1 a 3 campos o sí/no), el aviso pasa a
`state = 'esperando_persona'` y `assigned_to` con la persona responsable (por defecto, el owner de la sala).
Mientras espera, el aviso no se repite y no recibe recordatorio (`remindAlerts` los excluye).
El owner o editor de la sala ve los pedidos de su sala en `GET /centinela/pedidos` y los responde
con `POST /centinela/pedidos/:requestId/responder` (o desde el botón Avisos). Al responder, el pedido
queda resuelto y el aviso se cierra: resuelto si acepta, descartado si rechaza.

## Integración con avisos

- `raiseAlert` / `insertAlert` escriben `fingerprint`, `occurrences` y `last_seen_at`. Si existe un aviso
  abierto con la misma huella, se actualiza el contador en vez de crear otro.
- `closeFinishedProjects` no genera aviso de cierre para proyectos de ejemplo o prueba.
- El barrido existente (`sweepAlerts`) se mantiene igual.

## Rutas

Las rutas de administración requieren sesión humana con rol `admin` de la organización.
Las de pedidos también admiten al owner o editor de la sala del pedido.

| Ruta | Quién | Qué hace |
| --- | --- | --- |
| `GET /centinela/config` | admin | Configuración (modo, intervalo, topes). |
| `PUT /centinela/config` | admin | Cambia modo (`simulacion`/`real`), intervalo, topes de acciones y despertares, tope diario de costo. |
| `GET /centinela/inventario` | admin | Inventario completo sin secretos: herramientas, credenciales (metadatos), conectores, salas, agentes/personas, tareas/proyectos, avisos, hosts SSH. |
| `GET /centinela/avisos` | admin | Avisos abiertos con causa, huella, estado, contador y pedido humano. |
| `GET /centinela/auditoria` | admin | Acciones auditadas (`centinela_action`) y pasadas (`centinela_run`). |
| `POST /centinela/run` | admin | Corre una pasada (`{ mode?, trigger? }`). |
| `GET /centinela/pedidos` | admin, owner/editor | Pedidos pendientes: la administración ve todos y el owner/editor ve los de su sala. |
| `POST /centinela/pedidos/:requestId/responder` | admin, owner/editor | Responde un pedido (`{ decision }`): lo marca resuelto y cierra el aviso. |

## Script de primera pasada

```
cd server
npm run centinela:pasada                 # simulación sobre el fixture de los 22 avisos reales
npm run centinela:pasada -- --real       # idem, aplicando cambios
npm run centinela:pasada -- --db         # sobre la base configurada (DATABASE_URL o PGlite), simulación
npm run centinela:pasada -- --db --real  # sobre la base configurada, aplicando cambios
```

## Tablas nuevas (migración `1730_centinela.sql`)

- `alert`: `fingerprint`, `occurrences`, `last_seen_at`, `cause`, `state`, `human_request`, `assigned_to`.
- `centinela_run`: una fila por pasada (modo, trigger, tiempos, acciones, costo, resumen).
- `centinela_action`: auditoría de qué vio, qué decidió y qué cambió (antes/después sanitizados).
- `centinela_request`: pedido corto a una persona.
- `centinela_config`: configuración por organización (arranca en `simulacion`).
