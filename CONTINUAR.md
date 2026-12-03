# Continuar Ágora

## Estado verificado el 3 de diciembre de 2026

El dominio público `agora.agentitosai.com` llega al proxy de Coolify en `159.69.44.204`. La aplicación
corre en `116.203.134.115` como servicio systemd `agora`, con código en `/data/agora/server` y PostgreSQL
en el contenedor `agora-postgres`. El origen está accesible desde el proxy por WireGuard.
Las notas de infraestructura y despliegue más abajo describen el estado anterior.

El despliegue activo incluye parches de Savant, Snap, visión, GHL e inventario que hay que conservar
al integrar Git con Hetzner. Se incorporó el descubrimiento de herramientas de `9dd7848` sobre el
runtime activo, usando la tabla `vault_secret` y reusando los permisos por sala. La consulta en Marketing
y el servicio por HTTPS quedaron verificados. El respaldo previo está en
`/root/agora-pre-tools-discover.rJ6kSQpb/source.tar`. Quedan pendientes las nuevas asignaciones con
efectos externos de ese commit y consolidar en Git una versión que reproduzca el despliegue.

Handoff del 2026-11-30. El trabajo usable está en `feature/plantillas-ai-factory`, ya pusheada. `main` y `origin/main` están en `1b84b4f`. No arranques de `checkpoint/2026-11-28`: `main` ya recuperó LiveKit en `8a09f5a` y mezclar el checkpoint remezcla el árbol viejo.

## Dónde está cada cosa

- Rama de trabajo: `feature/plantillas-ai-factory`, encima de `469fa39`. Va 4 commits adelante de `main` (`1b84b4f`) y 0 atrás. Los tres de antes más el que cierra Empresa, el Soul de semilla y el «Listo.» vacío:
  - `6a8fd34` Recupera las plantillas de sala y prepara la oficina AI Factory
  - `348bdc5` Deja la oficina usable: objetivos con seguimiento, aprendizaje confirmado y la portada de Ágora
  - `469fa39` Muestra la fábrica en la mesa y cuenta qué es Ágora en la home
- Snapshots, sin mover los viejos: `backup/20261129-oficina-verificada` sigue en `348bdc5`. `backup/20261130-0955/pre-soul-listo` es `469fa39` (lo que ya estaba en origin). `backup/20261130-0955/soul-listo` es este HEAD. Para volver atrás, checkout del tag; no hagas reset duro ni force-push salvo pedido explícito.
- Ya dentro de `main` (no volver a mergear): `pr/core-runtime`, `pr/room-surface`, `pr/frontend-connected`, `pr/google-workspace`, `pr/department-packs`, `pr/livekit-crons-permissions`.
- `checkpoint/2026-11-28` (`3ce0104`, con upstream) no está en `main`. No la mergees.
- Working tree limpio después de este commit. El JavaScript del tab Empresa (cargar, guardar Soul completo, pegar texto, subir archivo, listar y quitar) y el estilo de la lista entran acá. Verificado en el navegador con la sesión de Seba. El módulo de servidor ya estaba en `469fa39`.

## Hecho en la rama y pusheado

- Oficina usable: objetivos con seguimiento, aprendizaje confirmado que escribe una regla en el Soul de la sala, portada, carrusel, sidebar (logo, salas, y abajo guía / buscar / ÁGORA / perfil), markdown de piezas sin `#` ni `*`, modal «Cómo usar Ágora» con tres pasos, compositor (pegar imagen, micrófono `es-AR`, lectura en voz alta).
- Home: sección «Una oficina, no un montón de apps» debajo del hero. «cheatear» quedó como «chatear».
- Fábrica en la mesa. En la base fresca no hay una sala llamada AI Factory: el pipeline vive en Tecnología (`slug` `tecnologia`). Si hay al menos dos piezas de tipo `spec`, `adr`, `code_change`, `test_report`, `security_report`, `runbook`, `incident_postmortem` o `automation_flow`, la mesa muestra el tablero. El documento de departamento sigue siendo la pieza principal para el editor y el historial.
- Empresa cerrada en el uso: migración `1140`, módulo de organización, test que pasó, y el formulario que guarda.
- Semilla del Soul (`server/src/modules/soul/seed.ts`) con la definición de oficina agéntica y el perfil de cliente (10 a 50 personas; no freelancer ni corporación de más de 500). El Soul vivo de la base local es la versión 3, cargada por la API; un reseed nuevo toma la semilla, la base que ya corre no se reescribe sola.
- Un agente que usa herramientas y no escribe texto ya no publica «Listo.». Conserva lo último que escribió o, si no escribió nada, el resumen de cada herramienta. Test en `server/test/agents.test.ts`.

## Despliegue

No hay despliegue. El repo no tiene Coolify, Hetzner ni Vercel. La única instancia es local: http://127.0.0.1:4300, proceso único sobre PGlite en `server/.data/pglite`. Los estáticos salen de `dist/` en cada request. El API es el TypeScript cargado al arrancar: el proceso vigente ya incluye el arreglo del «Listo.».

El inventario de modelos responde: Gemini está en la bóveda y lista modelos; la conexión OpenAI de entorno no devuelve listado. No inventes una clave.

## Cómo se carga el conocimiento

- Soul de la organización (`PUT /soul/default`, solo admin): lo heredan las salas hasta que guardan el propio.
- Soul de la sala: es lo que recibe el agente, más la pieza actual y los últimos 20 mensajes.
- Conocimiento del agente, por sala: texto, URL o id de Drive, máximo 200. Las URL no se bajan y un archivo de Drive no se lee si el texto no está pegado.
- Documentos de la organización: los busca el provider `org-knowledge` por palabras. Un PDF guarda el archivo; para que lo citen hay que pegar el texto.
- `agora_knowledge_base.md` (fuera del repo, en el escritorio) no se carga en el Soul. No lo reescribas salvo que lo pidan.

## Próximos pasos

1. Si piden mergear, mergear `feature/plantillas-ai-factory` entera a `main`. No mergear `checkpoint/2026-11-28` ni las ramas `pr/*`.
2. La fábrica todavía no puede trabajar el desarrollo de esta app de punta a punta. Diagnóstico, sin implementar: el chat sí dispara `agent.reply`; el always-on es otra vía (bandeja y temporizadores) y no estaba apagado. Dani se gastó los turnos en `local.read_file`, no escribió conclusión, y el chat mostró los resúmenes. `sandbox.run` no corre este checkout: corre un code change o un repo de GitHub, y el remoto está simulado, sin token. El prompt les prohíbe escribir el working tree local. La solución propuesta es reservar el último turno para una respuesta escrita, no publicar la pared de lecturas como si fuera la conclusión, decirles en el prompt que las pruebas de esta app son `npm test` en `server/`, y recién después una vía de cambio con aprobación (rama y PR cuando haya token, no edición del árbol que está sirviendo).
3. No arrancar el split de Meet, Yogurt, PPT-Master ni un admin más grande (Uso, Permisos, Auditoría, Bóveda) antes de ese cierre.

## Todavía abierto, no reabrir de cero

- `server/src/modules/meet` mezcla presencia Jitsi con LiveKit. No lo partas a ciegas.
- El worker de voz (`voice-agent/`) no está cerrado: STT/TTS contra un servidor real, scribe, consentimiento y webhooks siguen pendientes.
- `server/test/zz-scratch-aif.test.ts` es scratch. No lo commitees.
- `server/.data/pglite-torn-20261129` no abre. No lo borres ni borres `server/.data`.
- Yogurt (notas de reunión local-first) y PPT-Master (PPTX editable) están en el roadmap, no implementados. Antes de incorporar código externo, identificar el upstream, la licencia y si la API se puede usar. No des por hecho que se integran directo.
- Internacionalización (`en`, `es`, `es-AR`) no está hecha. Las etiquetas Soul, Meet, Workflows, Tools, Agents, Drive y Live se quedan en inglés.
- Tests de aceptación de fase 4 (dos sesiones, reanudación de SSE, idempotencia, restore, 404 entre organizaciones) no están cerrados.

## Decisiones ya tomadas

- Greenfield: no se reutiliza el runtime de Agentitos.
- LiveKit es la sala de reunión principal. Google Meet / Workspace es complementario: Drive vinculado, no sincronización en dos direcciones.
- Cuando pidan Kimi, el model slug es `kimi-k2.7-code`.
- La copy de la UI va en castellano rioplatense. No inventes un slogan.

## Cómo correr

Un solo proceso a la vez. Sin `DATABASE_URL` hay un solo PGlite en `server/.data/pglite`: pará el proceso de 4300 antes de `seed`, `migrate` o `db:reset`, y confirmá que el puerto no está en LISTEN.

```powershell
cd server
npm install
npm run seed
npm run dev
```

API y mesa: http://127.0.0.1:4300

Login de dev: `POST /api/v1/auth/dev-login` con `seba@estudionorte.test` (también `julia` y `vale` en ese dominio, y `ana@tallersur.test`), password `SEED_PASSWORD_REPLACE_ME`, cookie `agora_session`.

En `server/`: `npm run typecheck` y `npm test`. No commitees secretos (`.env`, claves, `server/node_modules`, `server/dist`, `server/.data`). PowerShell 5: no uses `&&`, ni `??`, ni `head`.

## Prompt para el siguiente agente

```text
Seguí Ágora desde CONTINUAR.md en C:\Users\Usuario\Desktop\Aumenta\agora. La rama de trabajo es feature/plantillas-ai-factory, encima de 469fa39, 4 commits adelante de main (1b84b4f). No mergees checkpoint/2026-11-28 ni las ramas pr/*. El tag backup/20261129-oficina-verificada sigue en 348bdc5. Los snapshots backup/20261130-0955/pre-soul-listo (469fa39) y backup/20261130-0955/soul-listo (este HEAD) son los puntos de rollback: no los muevas.

Sin un pedido explícito no commitees, no pushees y no mergees. El tab Empresa ya guarda. El Soul de semilla y el arreglo del «Listo.» vacío están en este commit; el Soul vivo de la base local es la versión 3 y no viaja con git. No implementes el trabajo de la fábrica sobre esta app salvo que lo pidan: el diagnóstico está en Próximos pasos.

No abras de cero LiveKit, rutinas, permisos ni voice-agent. No partas server/src/modules/meet a ciegas. No commitees server/test/zz-scratch-aif.test.ts ni secretos. No borres server/.data ni server/.data/pglite-torn-20261129. Un solo PGlite: matá el proceso de 4300 antes de seed, migrate o de levantar otro server. La UI va en castellano rioplatense. Yogurt y PPT-Master siguen en el roadmap, no implementados. Si pido Kimi, usá el model slug kimi-k2.7-code.
```
