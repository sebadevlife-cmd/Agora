# Convenciones de packs y herramientas

## Herramientas base que reciben todos los agentes

El sistema entrega por defecto estas tools a toda plantilla de agente:

- `artifact.read`, `artifact.propose_revision`
- `room.post_message`
- `knowledge.search`, `memory.list`, `memory.read`, `memory.write`
- `timer.arm`, `session.deliver`
- `drive.read_spreadsheet` — lee planillas (.xls, .xlsx, .csv, .tsv) de Drive de la sala

Una plantilla que defina `toolIds` explícitamente **reemplaza** la lista base. Para conservar las herramientas base y sumar las propias del departamento, usá el helper `tools(...)` o incluí manualmente `CORE_TOOL_IDS` y agregá las especialistas:

```ts
import { CORE_TOOL_IDS } from "../../modules/agents/config.ts";

const tools = (...ids: string[]) => [...new Set([...CORE_TOOL_IDS, "mi.pack.tool", ...ids])];
```

## Optar fuera de una herramienta base

Si una plantilla no debe usar una herramienta base, definí `toolIds` a mano y omitila. Eso es la única forma de optar fuera.

## Recibir archivos

Los agentes que pueden recibir planillas (marketing, operaciones, finanzas, legal, AI factory, etc.) deben conservar `drive.read_spreadsheet` en su `toolIds`. El runtime ya precarga un preview acotado de las planillas adjuntas, pero el agente debe poder pedir otra hoja o un rango de filas con la tool.

## Leer planillas: límites y comportamiento

- Tamaño máximo: 20 MB por defecto (`DRIVE_SPREADSHEET_MAX_BYTES`).
- Filas devueltas por llamada: máximo 1 000 (`DRIVE_SPREADSHEET_MAX_ROWS`).
- Preview del turno: 50 filas como máximo.
- Si la planilla supera el límite de filas o celdas, la tool devuelve un preview truncado e indica cómo pedir el resto con `rowOffset` y `sheet`.
- La tool solo lee archivos que pertenecen a la sala (`room_id`); cualquier otro fileId responde como no encontrado.

## Skills de wondelai

Las skills vendorizadas viven en `server/skills/wondelai/<skill>/SKILL.md` y se asignan a cada sala en `room_skill` (tope 8 por sala). Los packs declaran sus defaults en `SKILLS_BY_PACK` (`src/modules/skills/assignments.ts`) y los pasan en `defineDepartment({ skills: ... })`; Marketing y AI Factory los aplican en sus seeds. El prompt recibe solo el índice (nombre y descripción recortada) y el agente lee el cuerpo con `skills.read`; si el pedido nombra una skill asignada, el cuerpo se inyecta una vez y recortado a 12 000 caracteres. Las skills son marcos de referencia: no cambian el Soul, las reglas ni las aprobaciones, y no habilitan tools.
