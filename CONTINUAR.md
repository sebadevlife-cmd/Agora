# Continuar Ágora

Handoff del 2026-11-28. El snapshot recuperable de todo el árbol (incluido lo incompleto) es la rama `checkpoint/2026-11-28`. No arranques de cero el trabajo que quedó a medias: seguí desde esa rama o desde el PR borrador que corresponda.

## Hecho y estable

- Prototipo de la mesa (`dist` original) y fase 0 del backend, ya en `main` (`c6de749`): esquema, auth, salas, mensajes, piezas versionadas y SSE. El commit del prototipo es `1f527de`.
- Superficie de sala Soul / Drive / Meet básico: migraciones `0100_soul_manifesto`, `0200_drive_files`, `0600_meet_presence`.
- Runtime de agentes: jobs, tools, bóveda y workflows (`0301`, `0302`, `0401`, `0501`, `0502`). Antes del trabajo en paralelo, esa tanda tenía 86 tests en verde.
- Frontend cableado al API: `dist/api.js`, `dist/surface.js`, `dist/surface.css`, `dist/meet-call.js`, `dist/meet.css`, `dist/invitado.html`, más cambios en `dist/app.js`, `dist/dialogs.js`, `dist/index.html`, `dist/media.js` y `dist/vendor/`.

## Hecho pero aún no en main / posiblemente incompleto

- Conectores LLM, incluido Z.ai, Kimi/Moonshot, DeepSeek e Inception (`0303`, `0304`, `src/modules/llm`). Están escritos y tienen tests de adaptadores y ruteo; no los trates como un rediseño.
- Pack Marketing (`0700`, `src/packs/marketing`).
- AI Factory (`0800`, `0801`, `src/packs/ai-factory`).
- Packs livianos de departamento (`0900`, el resto de `src/packs`).
- Google Workspace (`1000`, `1001`, `1002`, `src/integrations/google`, `src/modules/google`). 32 tests pasaron en modo mock. Google real no está verificado.
- LiveKit, rutinas y permisos (`1100`, `1110`, `1120`, `voice-agent/`). Este agente se abortó a mitad de camino: es WIP. El worker de voz tiene esqueleto de STT/TTS, pero no lo des por cerrado.
- `server/src/modules/meet` mezcla el Meet básico (presencia, Jitsi) con LiveKit (webhooks, scribe, despacho, worker, tokens, invitados) y además importa `schedules`. No lo partas a ciegas: el árbol completo está en el checkpoint y hace falta un split cuidadoso para no pisar el PR de salas.
- `server/test/zz-scratch-aif.test.ts` es scratch. Quedó solo en el checkpoint. No lo subas a un PR.

## Falta del plan

- Internacionalizar la interfaz con inglés (`en`), español neutro (`es`) y español argentino (`es-AR`). Extraer las cadenas a catálogos y localizar fechas y números. Mantener en inglés las etiquetas de producto del menú de sala, como Soul, Meet, Workflows, Tools, Agents y Drive, y el estado Live.

- Renderers de packs en la mesa (`dist/`).
- Terminar de verdad el worker de voz LiveKit, si sigue en WIP: STT/TTS contra un servidor real, scribe, entrada del especialista, consentimiento y webhooks.
- Semilla del scheduler con los crons legados, si quedó incompleta (`server/src/modules/schedules`).
- Matriz de permisos granular, si quedó incompleta (`server/src/modules/permissions`, `1120`).
- Tests de aceptación de la fase 4: dos sesiones, reanudación de SSE, idempotencia ante caída de un job, restore, y 404 entre organizaciones.
- Deploy en Hetzner: Coolify, dos servidores (API + LiveKit), MinIO, backups y CI.

## Ampliación del roadmap (2026-11-28): Yogurt y PPT-Master

Únicas incorporaciones de la lista propuesta por producto. Son capacidades planificadas, no implementadas. Antes de incorporar código externo, identificar los repositorios upstream exactos, revisar licencias, dependencias, seguridad y compatibilidad; no asumir que sus APIs o licencias permiten integración directa.

### Yogurt: notas de reuniones local-first
- Evaluar captura de audio y transcripción local sin bot participante, con consentimiento explícito, indicador de grabación y controles de retención/borrado.
- Integrar con Meet/LiveKit y el scribe existente sin duplicar el worker de voz; evaluar cliente local para captura/transcripción cuando el navegador no sea suficiente.
- Generar resumen, acuerdos y tareas revisables; guardar resultados autorizados como piezas versionadas de la sala y respetar permisos por organización.
- Aceptación: reunión de prueba sin bot, transcripción local verificable, sin envío de audio a terceros por defecto, revisión humana y aislamiento entre organizaciones.

### PPT-Master: presentaciones nativas editables
- Evaluar generación de PPTX desde documentos, piezas versionadas y conversaciones autorizadas de la sala.
- Integrar como herramienta/job del runtime existente, con selección de fuentes, plantilla, revisión y exportación al Drive de la sala.
- Exigir formas, textos, tablas y gráficos editables cuando corresponda, no diapositivas rasterizadas; validar apertura en PowerPoint y trazabilidad de fuentes.
- Aceptación: generar un PPTX válido desde una pieza de proyecto, editar sus elementos y descargarlo con permisos correctos.

### Secuencia propuesta
Primero estabilizar los WIP de LiveKit, scribe, runtime y permisos; después hacer spikes de ambos upstreams y abrir PRs independientes contra main, sin alterar los PRs en curso. Añadir tests de aceptación y documentar requisitos locales y licencias. No incorporar los otros seis proyectos de la lista.

## Decisiones ya tomadas

- Greenfield: no se reutiliza el runtime de Agentitos.
- LiveKit es la sala de reunión principal.
- Google Meet / Workspace es complementario: Drive vinculado, no sincronización en dos direcciones.
- Cuando pidan Kimi, los próximos agentes usan el model slug `kimi-k2.7-code`.

## Cómo correr

Un solo proceso a la vez. Sin `DATABASE_URL` usa PGlite en `server/.data/pglite` (una conexión por proceso: parar `dev` antes de `seed`, `migrate` o `db:reset`).

```powershell
cd server
npm install
npm run seed
npm run dev
```

API y mesa: http://127.0.0.1:4300

En `server/`: `npm run typecheck` y `npm test`. No commitees secretos (`.env`, claves, `server/node_modules`, `server/dist`, `server/.data`). La UI va en castellano.

## Prompt para Codex

```text
Seguí Ágora desde CONTINUAR.md en la raíz del repo (C:\Users\Usuario\Desktop\Aumenta\agora). La rama checkpoint/2026-11-28 es el snapshot de todo el trabajo en curso; main tiene la fase 0 y este handoff.

No reinicies desde cero el trabajo abortado (LiveKit, rutinas, permisos, voice-agent). Terminá esas tajadas WIP sobre sus ramas, sin borrar archivos ajenos. El módulo server/src/modules/meet está mezclado con LiveKit: partilo con cuidado contra el checkpoint, no lo copies entero encima de otro PR. No commitees server/test/zz-scratch-aif.test.ts.

Abrí o actualizá los PRs contra main (no existe master). Los archivos compartidos (server/package.json, package-lock.json, .env.example, README.md, src/app.ts, src/lib/modules.ts, src/seed/demo.ts) viven en el PR de runtime; el resto se rebasea encima. Corré npm run typecheck y npm test en server/. No commitees secretos. La copy de la UI va en castellano rioplatense. Incorporá al roadmap Yogurt y PPT-Master según la sección Ampliación del roadmap; no los des por implementados ni interrumpas los WIP existentes. Si pido Kimi, usá el model slug kimi-k2.7-code.
```
