# Prospección en la sala de Marketing

## Prueba sin servicios externos

En una instancia de desarrollo con las migraciones aplicadas, iniciá sesión como propietario o editor del departamento `marketing`. Abrí **Marketing → Prospección → Cargar ejemplo → Crear campaña → Ejemplo ficticio → Importar y puntuar**. Si ya hay campañas, usá **+ Nueva**. Los tres correos de ejemplo usan `example.org`. No los verifiques ni los envíes.

Editá un borrador y guardalo. En **Registrar respuesta** pegá «Me interesa una demo». Comprobá el cambio en **Respuestas** y **Resultados**. Podés copiar el mensaje, exportar la lista o preparar una propuesta de contacto en GHL si está conectado. La propuesta requiere una decisión aparte en el panel GHL.

## Qué se pudo reconstruir

Relevamiento funcional del 18/12/2026 a partir del [producto público](https://explee.com/), la [redirección de AutoGTM](https://explee.com/auto-gtm) y la [referencia pública de la API](https://api.explee.com/public/api/docs). Implementación propia. Sin acceso al panel autenticado, datos privados, algoritmos de ranking, infraestructura ni código fuente de Explee. La columna central describe las decisiones de Rooms.

| Función de referencia | Implementación en Rooms | Alcance |
|---|---|---|
| Producto, web y estrategia comercial | Portada HTTPS o descripción, hasta tres hipótesis de perfil mediante el modelo configurado, revisión y creación de campañas independientes | HTML de portada, sin ejecutar JavaScript. No investiga páginas internas ni competidores automáticamente |
| Segmentos, empresas y decisores | Segmento y mercado en Discover, perfiles personales por dominio, coincidencia de cargo y señales, alternativa CSV/TSV | Requiere Hunter para buscar y verificar. Sin base propia de contactos |
| Listas y exclusiones | Hasta 500 filas por lote y 1.000 contactos por campaña. Dedupe de emails normalizados, exclusión de campañas ya contactadas y bajas de la organización en este módulo | Sin enriquecimiento de teléfonos ni sincronización global de bajas de otros productos |
| Secuencias y personalización | Dos aperturas, mensajes editables, IA opcional, hasta dos seguimientos, revisión humana por paso o secuencia | La variante inicial se asigna al crear el borrador |
| Reparto entre estrategias | Tras 20 destinatarios con comunicación inicial aceptada por el proveedor en cada grupo y 10 puntos de diferencia en interés, se asignan 3 de cada 4 nuevos borradores a la variante con mejor tasa | Heurística descriptiva, sin significación estadística garantizada ni reasignación de presupuesto entre campañas |
| Piloto automático | El propietario autoriza de 0 a 7 lotes, uno cada 24 horas como máximo por campaña. El primero vence al activar la cola. Verifica al mejor contacto nuevo y opcionalmente personaliza la apertura si el correo es válido | Descubrir genera borradores. Un error de búsqueda o verificación detiene el plan. Revisá Actividad |
| Envío | Cola de pasos autorizados, ventana UTC, máximo diario de intentos y coste estimado por correo aceptado | Solo contactos con permiso. Sin dominios precalentados, rotación de buzones ni facturación interna. Aceptación del proveedor no garantiza entrega |
| Respuestas y reuniones | Registro manual, webhook y revisión puntual en Gmail. Borrador de respuesta en Gmail, disponibilidad e invitación en Calendar con aprobación | Sin vigilancia continua del buzón, negociación desatendida, adjuntos ni traducción de hilos |
| Control | Permisos por especialista y campaña, pausa y reanudación, archivo reversible, historial, métricas A/B y auditoría de herramientas | Los permisos cubren las herramientas de Prospección. Actualizá con ↻ para ver actividad externa |

## Datos e integración

Aplicá `server/migrations/1320_prospecting.sql` y `server/migrations/1330_gtm_skills.sql` mediante `npm run migrate` en `server/` antes de activar la versión del servidor. Se reservó 1310 para el PR de Work. El servidor descubre el módulo en `server/src/modules/prospecting/`. La interfaz en `dist/prospecting.js` se monta desde `workspace.html` y `surface.js`. No requiere dependencias nuevas.

La organización administra los siguientes secretos en la bóveda de Rooms. Usá claves específicas de prueba antes del uso real.

| Secreto | Valor | Cuándo se usa |
|---|---|---|
| `gtm.hunter` | Clave de [Hunter](https://hunter.io/api-documentation/v2) | Búsqueda y verificación manual o plan autorizado. Un lote usa hasta una búsqueda, cinco consultas por dominio y una verificación automática. La paginación puede requerir un plan pago |
| `gtm.brevo` | Objeto JSON con `apiKey`, `senderEmail` y `senderName` | [Correo de Brevo](https://developers.brevo.com/reference/sendtransacemail). Remitente verificado y con recepción de respuestas. La bóveda separa esta autorización del mailing general |
| `gtm.inbound` | Token aleatorio de al menos 32 caracteres | Integración del buzón y calendario. Debe estar probada antes de habilitar los seguimientos automáticos |

El gateway de Rooms procesa la oferta y los textos que el usuario elige enviar al modelo configurado. Se solicita seudonimización. Evitá incluir información sensible en el brief y las señales. El modo manual funciona sin modelo. `MARKETING_CONNECTORS_MODE=mock` bloquea Hunter y Brevo. `AGENTS_AUTORUN=false` desactiva el worker. La consulta de la portada y el modelo tienen controles independientes.

El CSV acepta `email,nombre,empresa,cargo,sector,pais,señal` y equivalentes ingleses. Solo email y empresa son obligatorios. El puntaje suma 30 por coincidencia de sector, 30 por cargo, 15 por mercado, 15 por señal aportada y 10 por verificación. Un campo vacío no suma. Confirmá que la señal sea cierta antes de usarla.

## Especialistas de Marketing

El catálogo del pack asigna nueve habilidades a siete plantillas. El servidor comprueba la identidad del agente, su plantilla y su configuración efectiva en la sala. Conservá el pack Marketing con sus especialistas y la cola de trabajos activa. Las listas de herramientas personalizadas de agente o sala pueden restringir la asignación. Solo se ofrecen las operaciones GTM en tareas afines. En una petición explícita de «GTM», «prospección» o «Hunter» el especialista usa las herramientas GTM y el cierre de sesión. El contexto solicita seudonimización.

| Especialista | Habilidad | Herramientas, además de `gtm.pipeline` y `gtm.contact` |
|---|---|---|
| Agustina | Investigación de mercado | `gtm.site` |
| Axel | Búsqueda, calificación y citas | `gtm.discover`, `gtm.qualify`, `gtm.slots`, `gtm.book`, `gtm.crm` |
| Rocío | Enriquecimiento y verificación | `gtm.site`, `gtm.evidence`, `gtm.verify`, `gtm.crm` |
| Joaquín | Redacción | `gtm.draft` |
| Emilia | Entregabilidad | `gtm.health` |
| Tomás | Coordinación | `gtm.plan` |
| Lucía | Conversaciones | `gtm.sync_replies`, `gtm.reply_draft`, `gtm.slots` |

### Cómo probarlo

1. Abrí **Marketing → Prospección → Configuración → Especialistas de Marketing** como propietario. Para una primera prueba elegí el nivel 1. Guardá los permisos. Configurá Hunter solo si vas a hacer una búsqueda o verificación real con gasto.
2. En la ficha de un borrador elegí **Preparar con el equipo**. El flujo `gtm_prepare_lead` usa el motor de Flujos de Rooms. Rocío reutiliza una verificación válida o consulta Hunter. Si la dirección es válida, Axel asigna prioridad alta desde 60 puntos y envía el resto a revisión. Joaquín usa la plantilla del perfil y conserva el contenido editado. Tomás agrupa las próximas tareas. Una verificación inválida o incierta salta la redacción. Los descartes previos se conservan. Revisá las solicitudes pendientes en la sala y el progreso en Flujos. El propietario mantiene la decisión de contactar.
3. Para pedir investigación adicional escribí «Rocío, en Prospección comprobá una señal pública de la empresa y guardá la cita literal con su fuente». Se comprueba la portada HTTPS del dominio del contacto. El historial conserva verificaciones, prioridades y citas de la misma dirección en la sala. El sistema comprueba la presencia literal de la cita. La persona responsable evalúa su contexto y si el dominio representa a la empresa.
4. Tras un envío real desde la dirección vinculada, usá **Revisar en Gmail** para iniciar `gtm_sync_replies`. Lucía puede preparar un borrador de respuesta en el hilo. Pedile a Axel horarios para el contacto interesado, con zona y duración. Cuando el contacto acepte, revisá el horario y la cita textual en la solicitud de Calendar antes de aprobar. Tras la reserva pedí una propuesta de alta y confirmala en la tarjeta de GHL. Se deduplican propuestas activas para la misma conexión. Una baja cancela las tarjetas pendientes generadas por el agente.

### Niveles y límites

| Nivel | Autorización |
|---|---|
| 0, inicial | Consulta de la ficha y el estado. No permite cambios ni consultas a Hunter, Gmail o Calendar |
| 1 | Cada modificación y consulta externa del agente pasa por una solicitud de aprobación. El diagnóstico DNS es de lectura |
| 2 | Permite investigar portadas, guardar evidencia, calificar y preparar borradores locales o tarjetas. Hunter sigue requiriendo aprobación |
| 3 | Además habilita Hunter hasta el presupuesto de la campaña. Una búsqueda reserva seis consultas y una verificación reserva una. Los intentos fallidos cuentan. Reinicio diario a las 00:00 UTC |

El propietario puede restringir las herramientas de la sala. El nivel 3 no autoriza a enviar. El límite cuenta solicitudes potenciales, no créditos facturados. Las operaciones manuales y el plan de investigación programada se controlan por separado. Pausar la cola detiene el envío y el plan. Para impedir nuevos cambios a pedido de agentes seleccioná el nivel 0. La pérdida del rol del propietario que autorizó el nivel bloquea operaciones nuevas hasta que se renueve la configuración.

### Integraciones y límites operativos

- Conectá la cuenta Google del titular en Rooms. Cada paso de Google necesita aprobación de esa misma persona con permisos de edición. Gmail usa `gmail_read` y `gmail_compose`. Consulta hasta diez hilos por pedido y comprueba remitente, destinatario, asunto, cuenta de envío y fecha. No procesa todas las variantes posibles de citas o cambios de asunto. Solo crea borradores para envío manual. El adaptador de respuestas sigue siendo necesario para seguimientos automáticos.
- Calendar usa `calendar_read` y `calendar_write`. Los intervalos son de 15, 30, 45 o 60 minutos, de lunes a viernes de 9 a 18 en la zona solicitada. El sistema compara una cita literal con la última respuesta. El titular comprueba que exprese conformidad con la fecha. Se vuelve a consultar disponibilidad antes de invitar solo a ese contacto. Se guarda el identificador de Calendar. Si la respuesta del proveedor es incierta, conciliá con Google antes de intervenir. Los registros `pending` o `uncertain` en `gtm_action` impiden reintentos ciegos.
- El alta de contacto en GHL usa el conector existente y necesita aprobación aparte. No sincroniza el embudo completo ni registra automáticamente una oportunidad. Los proveedores de búsqueda adicionales y la rotación de buzones quedan pendientes.
- El arranque gradual opcional limita la cola a cinco intentos iniciales y suma cinco por cada 24 horas hasta el máximo configurado. El diagnóstico DNS comprueba la presencia de SPF, DMARC y DKIM si indicás el selector. No valida firmas, alineación ni llegada al buzón.
- Para reproducir las pruebas aisladas usá `npm test -- test/gtm-skills.test.ts` en `server/` sin `TEST_DATABASE_URL`. Las pruebas usan datos ficticios, adaptadores simulados y la cola de Rooms.

## Adaptador de respuestas

Conectá desde n8n u otro servicio de confianza la casilla de entrada y el calendario. Verificá el origen en ese adaptador y usá la ruta que muestra **Configuración**. No envíes la clave al navegador del destinatario.

```http
POST /api/v1/rooms/{roomId}/prospecting/{campaignId}/inbound
Authorization: Bearer <gtm.inbound>
Content-Type: application/json

{"receipt":"id-unico-evento","email":"persona@example.org","kind":"message","text":"Me interesa una demo"}
```

El campo `receipt` identifica un evento único por campaña. Usá `message` para respuestas, `booked` para una reserva confirmada y `blocked` para bajas, `hard_bounce` para rebotes definitivos y `complaint` para quejas. Una queja o tres rebotes definitivos en 24 horas pausan la campaña. Un intento repetido con el mismo identificador se ignora. Una respuesta cancela los pasos pendientes del contacto. Una baja suprime la dirección en todas las campañas de Prospección de la organización. La presencia del token no demuestra que el adaptador esté conectado. Verificá el circuito con una cuenta de prueba.

## Operación

- Solo el propietario activa la cola y autoriza mensajes. Se exige verificación válida y confirmación de permiso. El correo incorpora instrucciones de baja. Por defecto se aprueba un único paso. Los seguimientos automáticos se calculan a 3 y 5 días desde el envío anterior, respetando la franja configurada.
- La cola toma un paso por ciclo de 15 segundos por proceso. Los límites se serializan en la base. Una pausa impide nuevas tomas. Un envío ya iniciado puede completarse. Archivar retira los pendientes y conserva los datos.
- Si Brevo no confirma la aceptación o el proceso se interrumpe, el estado pasa a **Por confirmar** y no se reenvía solo. Revisá el historial y conciliá con el proveedor. Los intentos fallidos requieren una nueva aprobación. Los costes de búsqueda, IA e infraestructura quedan fuera del cálculo.
- Las tablas conservan datos de contacto, textos y decisiones. Limitá el acceso y definí la retención antes de importar información real. La interfaz muestra hasta 300 eventos recientes y los últimos 100 por contacto.
- Para detener el uso, pausá las campañas, frená los planes y retirá los envíos pendientes. Para volver a la versión anterior, conservá las tablas y su copia de seguridad. No se requiere eliminar datos.


## Verificación reproducible

Desde `server/` en un entorno de desarrollo aislado y sin `TEST_DATABASE_URL`, ejecutá `npm run typecheck` y `npm test -- --maxWorkers=3`. Para repetir el recorrido visual instalá Playwright en desarrollo con `npm install --no-save --package-lock=false playwright` y `npx playwright install chromium`. Ejecutá `node --import tsx test/prospecting.browser.mjs`. Podés indicar un binario de Chromium ya instalado con `CHROMIUM_PATH`. El recorrido usa PGlite en memoria, servidor local y contactos ficticios. El verificador responde de forma simulada y la campaña permanece en pausa.
