# Panel de mando por sala

Cada sala tiene un tablero contextual que reemplaza al chat cuando se hace hover en la pestaña **Panel** (entre Conversación y Archivos) y queda fijo al hacer clic. En pantallas táctiles, un tap abre la pestaña. La vista previa al pasar el puntero se puede desactivar desde `room.panel` (`settings`).

- **Migración:** `server/migrations/1740_room_panel.sql` (`room_panel` y `room_panel_widget`).
- **Backend:** `server/src/modules/panels/` (`catalog.ts`, `service.ts`, `routes.ts`, `tools.ts`, `summary.ts`, `events.ts`, `module.ts`).
- **Frontend:** `dist/panel.js`, `dist/panel.css`, más la pestaña y el hover en `dist/app.js` / `dist/workspace.html`.
- **Tool de agente:** `room.panel` (riesgo `write`, incluida en `CORE_TOOL_IDS`); emite `room.panel_updated`.

## Plantillas por sala

El pack se deduce del slug o del nombre de la sala. Al primer acceso se crea el tablero con la plantilla del pack; después se puede cambiar sin tocar el código.

| Pack | Widgets por defecto |
|---|---|
| Ciberinteligencia | `servers` (lg), `cti.findings`, `cti.rules`, `status` (lg), `alerts` |
| Marketing | `status`, `prospecting`, `artifacts`, `usage`, `alerts`, `tasks` |
| Ventas | `status`, `prospecting`, `tasks`, `approvals` |
| Dirección y Operaciones/Finanzas | `usage`, `status`, `tasks`, `alerts`, `approvals` |
| AI Factory | `status`, `agents`, `tasks`, `artifacts`, `approvals` |
| Producto, Soporte, Legal, Talento | `status`, `tasks`, `artifacts`/`approvals`/`alerts`/`agents`/`activity` según el caso |
| Resto (default) | `status` (lg), `tasks`, `artifacts`, `activity` |

Widgets disponibles en todas las salas: `status`, `tasks`, `alerts`, `approvals`, `artifacts`, `activity`, `agents`, `usage`. Por pack: `servers` (Ciberinteligencia, AI Factory, Operaciones/Finanzas), `cti.findings` y `cti.rules` (solo Ciberinteligencia), `prospecting` (Marketing y Ventas).

Los datos de cada widget se calculan en vivo; el panel solo guarda configuración (título, tamaño, posición, `config`).

## Configurar desde la UI o desde el chat

- En el panel, **Configurar** permite agregar widgets del catálogo, quitar los presentes y restablecer la plantilla.
- Desde el chat o la mesa, un agente con `room.panel` puede usar `list`, `add`, `update`, `remove`, `reset` y `settings`. Ejemplos: «agregá un widget de servidores», «quitá tareas», «poné el umbral de disco en 92».

Rutas HTTP (bajo `/api/v1`, requieren membresía; editar requiere rol de escritura):

- `GET /rooms/:roomId/panel`, `PUT /rooms/:roomId/panel`
- `POST /rooms/:roomId/panel/widgets`, `PUT|DELETE /rooms/:roomId/panel/widgets/:widgetId`
- `POST /rooms/:roomId/panel/reset`
- `POST /rooms/:roomId/panel/servers`, `PUT /rooms/:roomId/panel/servers/:hostId`
- `GET /rooms/:roomId/panel/pulse` (pulso liviano para la barra superior)

## Mini-panel de la barra superior

La cabecera de la sala muestra un pulso compacto (`#top-pulse`) sin abrir el panel:

- **Servicios supervisados:** un chip luminoso con un punto por servidor de `ssh_host` de la organización. Verde = habilitado y con clave en bóveda; ámbar = habilitado sin clave; gris = vigilancia pausada. Si la sala admite el widget `servers`, hacer clic en el chip fija la pestaña Panel; si no, solo informa con tooltip. Muestra hasta 4 nombres y «+N».
- **Emergencias:** solo se renderiza cuando la sala tiene avisos abiertos con severidad `action` (los `info` no salen). Muestra beacon rojo, etiqueta «Emergencia» con el total, título, motivo y botón **Ver aviso**, que abre el diálogo de Avisos. Si hay más de uno, indica «+N».
- Se actualiza por SSE (`alert.*`, `tool.approval_*`, `desk.updated`, `room.panel_updated`, `snapshot`) y con un sondeo liviano cada 20 s. Si la sala no tiene servicios ni emergencias, el pulso queda oculto.

**Límite actual:** sin collector, el estado de cada servicio refleja registro + clave en bóveda, no una sonda en vivo. Cuando exista serverops (Fase 1), `connectivity` y los hallazgos alimentan este mismo pulso y las emergencias críticas se espejan como avisos `action`.

## Panel de Ciberinteligencia

- **Servidores vigilados:** lista los `ssh_host` de la organización con su clave en bóveda (`keyStored`), permite agregar servidores y habilitar/deshabilitar la vigilancia. El alta valida con las mismas reglas que `ssh.host_register` y toma `known_hosts` con `ssh-keyscan` si no se pega la huella. Solo un dueño con rol `manage` puede dar de alta; nunca se guarda una clave privada en el panel: se referencia el secreto de la bóveda (`ssh.*`), que se carga en Administración → Bóveda.
- **Hallazgos CTI:** muestra hallazgos, decisiones pendientes y líneas base reales de la sala.
- **Controles y alertas:** guarda chequeos (`health`, `network`, `audit`, `forensic`), canales (`inApp`, `email`, `webhook`) y `diskPct` (50–99, por defecto 92) en `cti.rules`.

**Límite actual:** el collector `serverops` todavía no está implementado (es la Fase 1 de [`server-control-plane.md`](server-control-plane.md)). Por eso el widget de controles guarda la configuración y la UI avisa que los chequeos se activan en esa fase; el estado de servidores es el registro real de `ssh_host`, no una sonda en vivo.

## Pruebas

`server/test/room-panel.test.ts` cubre plantillas, aislamiento por organización y membresía, alta/baja/edición de widgets, la tool `room.panel`, alta de servidor con bóveda y permisos.
