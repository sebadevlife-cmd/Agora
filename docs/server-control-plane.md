# SSH Control Plane + Controles de Ciberinteligencia y Rendimiento (Rooms)

**Estado:** arquitectura aprobada y decisiones de §8 cerradas (2026-12-24). El SQL sigue sin aplicar; no se tocó producción, ni `ssh_host`, ni migraciones, ni scripts de los servidores. El panel de mando por sala ya integra la configuración CTI (ver [`docs/panel-de-mando.md`](panel-de-mando.md)).
**SQL completo:** [`docs/proposals/server-control-plane.sql`](proposals/server-control-plane.sql) (borrador; al aprobarse pasa a `server/migrations/1750_server_control_plane.sql`; `1730` y `1740` las ocupan `centinela` y `room_panel`).
**Fecha:** 2026-12-24.

---

## 1. Principios

1. **Una sola fuente de verdad:** `ssh_host` + `vault_secret` (bóveda). La clave privada se lee de la bóveda en memoria, se escribe en un archivo temporal `0600` dentro de un directorio temporal, se usa y se borra. Nunca se guarda en tablas, logs, respuestas HTTP ni en el repo.
2. **Huella estricta siempre:** `BatchMode=yes`, `StrictHostKeyChecking=yes`, `IdentitiesOnly=yes`, `UserKnownHostsFile` con el `known_hosts` del host (columna `ssh_host.known_hosts`), `GlobalKnownHostsFile=/dev/null`. Un cambio de huella es `host_key_mismatch` y corta sin ejecutar nada.
3. **El collector no acepta comandos libres:** los comandos son plantillas fijas del código con parámetros tipados y validados (números, slugs, rutas de una allowlist). Ni el modelo ni la API pueden inyectar texto de shell. `ssh.read` (herramienta de agentes) queda como está, separado.
4. **Solo lectura:** el collector nunca mata procesos, no borra archivos, no hace `prune`, no cambia reglas de firewall. Las acciones de contención son otro flujo, con aprobación humana (sección 6).
5. **Sin ruido:** un hallazgo activo por `dedupe_key`; aviso inicial, recordatorio con cooldown, escalada si empeora y `[RESOLVED]` al normalizarse. Un fallo de SSH no resuelve hallazgos ni genera avalancha.
6. **Reutilizar lo que ya existe:** cola con lease Postgres (`FOR UPDATE SKIP LOCKED`, patrón de Prospección/Jobs), parser cron (`modules/schedules/cron.ts`), bóveda (`modules/vault`), transporte SSH de `superadmin/ssh-hosts.ts`, outbox de entregas, API Fastify por módulo y UI de Rooms.

---

## 2. Arquitectura

```
┌───────────────────────────── Rooms API (Fastify, server/src/server.ts) ─────────────────────────────┐
│  modules/serverops [nuevo] (onStart / onStop, patrón prospecting/queue.ts)                          │
│                                                                                                     │
│  ┌─ Scheduler (tick 30 s) ─────────────────────────────────────────────────────────────────────┐    │
│  │ lee ssh_host (monitoring_enabled) + server_monitor_config.schedule (cron por grupo)         │    │
│  │ inserta server_check_runs(status=queued, schedule_slot único)  → idempotente entre réplicas │    │
│  └──────────────────────────────────────────────────────────────────────────────────────────────┘    │
│  ┌─ Worker (claim SKIP LOCKED, lease 60 s, concurrencia 2) ───────────────────────────────────┐    │
│  │                                                                                             │    │
│  │  Collector ──► commands.ts (registro fijo de plantillas de solo lectura)                    │    │
│  │      │            │                                                                         │    │
│  │      │            ▼                                                                         │    │
│  │      │        transport.ts (ssh, known_hosts estricto, timeout corto, reintentos, backoff) │    │
│  │      │            │  clave: vault.reveal(secret_name) → archivo 0600 → se borra             │    │
│  │      │            ▼                                                                         │    │
│  │      │        ssh_host (conectividad, last_seen_at, latency) + server_command_audit          │    │
│  │      │                                                                                      │    │
│  │      ▼                                                                                      │    │
│  │  checks/{health,network,audit}.ts  →  metrics + observations (JSON, sin texto crudo)        │    │
│  │      │                                                                                      │    │
│  │      ├──► server_health_snapshots                                                           │    │
│  │      ├──► rules.ts  ──► security_findings (dedupe, cooldown, escalada, resolución)         │    │
│  │      │        └──► notify.ts ──► server_alert_delivery (in_app | webhook | email)          │    │
│  │      ├──► incidents.ts ──► security_incident + incident_evidence + incident_action(prop.)   │    │
│  │      └──► digest.ts (06:30 org) ──► server_daily_report                                    │    │
│  └──────────────────────────────────────────────────────────────────────────────────────────────┘    │
│                                                                                                     │
│  routes.ts  /api/v1/serverops/...   (UI: hosts, findings, incidentes, reglas, canales, resumen)    │
└─────────────────────────────────────────────────────────────────────────────────────────────────────┘
          │ SSH (solo salida, puerto del host)                     │ HTTPS saliente
          ▼                                                        ▼
   Servidores registrados                              webhook HMAC / API email (Brevo, patrón gtm.brevo)
   (odoo-*, agora-prod, ISED, etc.)
```

### 2.1 Componentes y archivos

| Archivo nuevo | Responsabilidad |
|---|---|
| `server/src/modules/serverops/module.ts` | `defineModule({ name: "serverops" })`; rutas + `rt.onStart(startScheduler)` / `rt.onStop`. |
| `serverops/transport.ts` | Ejecuta SSH contra un `RegisteredSshHost`. Timeout de conexión 5 s, de comando 20 s (30 s en auditoría diaria), 1 reintento con backoff (1 s + jitter) **solo** ante fallo de red; sin reintento en `auth_error` ni `host_key_mismatch`. Clasifica resultado en `online/unreachable/auth_error/host_key_mismatch`. Semáforo de concurrencia (máx. 2 conexiones simultáneas por worker, 1 por host). Devuelve salida ya tachada con `redactSshSecrets`. |
| `serverops/commands.ts` | Registro `COMMANDS` por `command_key`: plantilla, validación de parámetros, timeout y forma esperada. Es el único lugar con strings de shell. |
| `serverops/collector.ts` | Corre un grupo (`health`/`network`/`audit`/`forensic`) para un host: ejecuta comandos, tacha y recorta salida, audita cada comando en `server_command_audit`, parsea a métricas/observaciones, escribe snapshot y actualiza `ssh_host`. |
| `serverops/checks/health.ts` · `network.ts` · `audit.ts` | Parsers puros: salida de comandos → métricas y `Observation[]` (`rule_key`, `dedupe_key`, `resource`, `metric_value`, `evidence`). Sin acceso a red ni DB. Fáciles de testear con fixtures. |
| `serverops/rules.ts` | Motor de reglas: combina `alert_rules` (host > org) + `server_monitor_config.thresholds`, upsert de `security_findings`, cooldown/escalada, resolución de hallazgos ausentes en corridas exitosas. |
| `serverops/incidents.ts` | Playbook: ante `malware`/intrusión crea incidente, lanza grupo `forensic` (solo lectura), guarda evidencia con hash y propone acciones de contención. Nunca ejecuta contención. |
| `serverops/notify.ts` | Outbox: inserta entregas `in_app`/`webhook`/`email` con dedupe; worker de reintentos (máx. 5, backoff exponencial). Webhook con firma HMAC-SHA256 (secreto de bóveda), HTTPS obligatorio, sin redirecciones, sin IP privadas/loopback/link-local (anti-SSRF). Email con patrón existente de Brevo (`serverops.email` en bóveda: `{apiKey, senderEmail, senderName, baseUrl}`). |
| `serverops/digest.ts` | Genera y entrega un único resumen diario por organización (`server_daily_report`) con estado `OK` o hallazgos por host. |
| `serverops/detectors.ts` | Catálogo de reglas por defecto + `ensureServerAlertRules(db, orgId)` (semilla idempotente). |
| `serverops/routes.ts` | REST autenticado: ver sección 2.4. |
| `server/src/test/serverops-*.test.ts` | Tests de parsers, allowlist de comandos, reglas/cooldown y transporte mockeado (sin SSH real). |

**Cambios mínimos en archivos existentes (Fase 1):**

- `server/src/modules/superadmin/ssh-hosts.ts`: extraer el `spawn` de SSH a una función exportada con opciones (timeout, args fijos) para reutilizarla sin romper `ssh.read`, `sshRun`, `sshRunRegistered`. Agregar helper `classifySshFailure(output, exitCode)`.
- `server/migrations/`: agregar `1750_server_control_plane.sql` (el borrador aprobado).
- `server/src/seed` o `server.ts`: nada obligatorio; la semilla de reglas se hace en `module.ts` al primer uso.

### 2.2 Flujo de un chequeo

1. **Scheduler** (cada 30 s, `unref()`), dentro de una transacción corta: para cada host con `monitoring_enabled`, calcula si el cron del grupo tiene una ventana vencida desde su `last_checked_at`; inserta `server_check_runs(queued, schedule_slot)` con `ON CONFLICT DO NOTHING` sobre el índice único del slot. Varias réplicas no duplican corridas.
2. **Worker**: `UPDATE server_check_runs SET status='running', locked_by=$worker, locked_until=now()+60s, attempts=attempts+1 WHERE id = (SELECT id FROM server_check_runs WHERE status='queued' AND schedule_slot <= now() ORDER BY schedule_slot LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`. Al arrancar rescata corridas `running` con `locked_until < now()` y `attempts < max_attempts`.
3. **Collector**: resuelve `ssh_host` + `server_monitor_config` + secreto de bóveda. Ejecuta los comandos del grupo (secuenciales; los independientes pueden ir en paralelo con tope 3). Cada comando deja una fila en `server_command_audit`.
4. **Parseo** a `metrics` y `observations`. Snapshot en `server_health_snapshots`. `ssh_host` se actualiza: `connectivity='online'`, `last_seen_at=now()`, `last_latency_ms`, `last_error_code=null`. Si SSH falla: `unreachable` o `auth_error`, `last_error_code`, corrida `failed`/`timeout`, **sin** resolver hallazgos.
5. **Reglas**: upsert/resolución de hallazgos y decisión de notificar (sección 4).
6. **Incidentes**: si alguna observación es de categoría `malware`/intrusión con severidad `high`/`critical` y no hay incidente abierto para ese `dedupe_key`, se crea incidente y se lanza el grupo `forensic` en una corrida `triggered_by='incident'`.
7. **Notificaciones**: `notify.ts` entrega in-app al instante (visible en la UI) y webhook/email según canal, severidad mínima y regla.
8. **Cierre**: la corrida queda `ok`/`partial`/`failed` con duración. `last_checked_at` se actualiza.

### 2.3 Límites de seguridad

| Riesgo | Control |
|---|---|
| Fuga de clave privada | Solo bóveda; archivo temporal `0600` en `mkdtemp`; borrado en `finally`; nunca se loguea ni se devuelve. |
| Host falso / MITM | `known_hosts` propio por host, `StrictHostKeyChecking=yes`, sin `accept-new`; huella distinta = `host_key_mismatch` y no se ejecuta nada. |
| Inyección de comandos | Plantillas fijas en `commands.ts`; parámetros validados por regex (slug `^[a-z0-9][a-z0-9._-]{0,63}$`, entero, ruta absoluta de allowlist); se ejecuta con `spawn("ssh", args, {shell:false})`, el comando remoto va como un único argumento. |
| Fuga por salida | `redactSshSecrets` a toda salida antes de guardar/auditar; `output_preview` ≤ 4000 chars; nunca se guarda la salida completa. Para integridad se guarda solo `sha256`, no el contenido de `authorized_keys` ni de crontabs. |
| Borrado de evidencia | Collector 100% lectura; `incident_evidence` con FK `ON DELETE RESTRICT`; la app no expone DELETE de incidentes ni de evidencia. `snapshot_before_delete` es una acción propuesta que exige aprobación. |
| Escaneo masivo / bucle | `monitoring_enabled` por host (default `false`); concurrencia 1 por host; timeout corto; 1 reintento solo de red; backoff del scheduler. |
| Acceso a la API | Mismas sesiones/roles de Rooms; escritura (reglas, config, aprobar baseline, acciones) solo `owner`/admin de la organización; lectura para miembros autorizados. Todo con `org_id` de la sesión. |
| SSRF en webhook | Solo `https://`, sin redirecciones, bloqueo de rangos privados/loopback/link-local/metadata tras resolver DNS; firma HMAC con secreto de bóveda. |

### 2.4 API (borrador)

Base: `/api/v1/serverops`. Todas requieren sesión; escritura solo owner/admin.

- `GET /hosts` — hosts + conectividad + último snapshot + hallazgos abiertos.
- `GET /hosts/:id` — detalle, historial de corridas, snapshots, baselines, config.
- `PUT /hosts/:id/config` — schedule, probes, thresholds, whitelists, `monitoring_enabled`.
- `POST /hosts/:id/run` — dispara corrida manual (`{group}`), auditada con actor humano; no acepta comandos.
- `GET /findings?status=open&severity=` · `POST /findings/:id/ack` · `POST /findings/:id/suppress` (con vencimiento).
- `GET /incidents` · `GET /incidents/:id` (evidencia + acciones) · `POST /incidents/:id/actions/:actionId/approve` · `POST /incidents/:id/status`.
- `GET/PUT /rules` (org y override por host).
- `GET/POST/PUT/DELETE /channels` · `POST /channels/:id/test`.
- `GET /baselines?status=pending` · `POST /baselines/:id/approve` · `POST /baselines/:id/reject`.
- `GET /notifications` (bandeja in-app) · `POST /notifications/:id/read`.
- `GET /digest?date=` · `POST /digest/run` (prueba manual).

Opcional (Fase 3): tools de agente `serverops.status` y `serverops.findings` (solo lectura) para que un agente de operaciones consulte sin usar `ssh.read` libre.

---

## 3. Modelo de datos

El DDL completo comentado está en [`docs/proposals/server-control-plane.sql`](proposals/server-control-plane.sql). Resumen:

| Tabla | Rol | Claves / índices importantes |
|---|---|---|
| `ssh_host` (+ columnas) | Registro único; se agregan `monitoring_enabled`, `connectivity`, `last_seen_at`, `last_checked_at`, `last_latency_ms`, `last_error_code`, `last_error_at`. | PK `(org_id, id)` existente. |
| `server_monitor_config` | Config por host: `timezone`, `schedule` (cron health/network/audit), `probes`, `thresholds`, `whitelists`. | PK `(org_id, host_id)`, FK a `ssh_host` con cascade. |
| `alert_rules` | Reglas por org (`host_id NULL`) u override por host. Umbral, comparador, ventana, severidad, cooldown, recordatorio, escalada, canales, params. | Únicos parciales por org y por host+org. |
| `server_check_runs` | Cola + historial de corridas; lease y auditoría de quién disparó. | Único `(org_id, host_id, check_group, schedule_slot)`; índice de claim `(status, schedule_slot)`. |
| `server_command_audit` | Cada comando SSH: clave, texto renderizado, hash de plantilla, parámetros, exit code, duración, tamaño, sha256 y preview tachado. | Índice por host/fecha y por run. |
| `server_health_snapshots` | Métricas históricas por grupo. | Índice `(org_id, host_id, check_group, captured_at DESC)`; retención por worker. |
| `security_findings` | Hallazgo con estado (`open/acknowledged/resolved/suppressed`), dedupe, conteo, escalada, cooldown y resolución. | Único parcial activo `(org_id, host_id, dedupe_key)`; índice de recordatorios. |
| `server_baselines` | Baseline aprobado vs candidato `pending` por tipo (hashes, puertos, roles PG, peers salientes, backup esperado). | Único parcial `approved` y único parcial `pending` por fingerprint. |
| `security_incident` | Incidente con playbook, estado y evidencia completa sí/no. | Índice de abiertos por org. |
| `incident_evidence` | Contexto forense capturado (JSON tachado/recortado + sha256). | FK `RESTRICT` al incidente. |
| `incident_action` | Acciones de contención propuestas y su aprobación/ejecución. | FK `RESTRICT`. |
| `server_alert_channel` | Canales `webhook`/`email`; el secreto vive en la bóveda (`secret_name`). | — |
| `server_alert_delivery` | Outbox + bandeja in-app (`read_at`), reintentos y dedupe. | Único `(org_id, dedupe_key)`; índice pending. |
| `server_digest_config` / `server_daily_report` | Hora/zona/canales del resumen diario y reporte generado. | Único `(org_id, report_date)`. |

### Reglas por defecto (semilla por org, `ensureServerAlertRules`)

| Grupo | `rule_key` | Condición por defecto | Severidad | Cooldown / recordatorio |
|---|---|---|---|---|
| health | `disk_used_pct` | `>= 92` en todos los hosts (override opcional por host más adelante) | high | 6 h / 24 h |
| health | `mem_available_pct` | `< 10` / `< 5` | high / critical | 30 min / 2 h |
| health | `swap_used_pct` | `>= 50` | medium | 1 h / 6 h |
| health | `load_per_core` | `>= 1.5` sostenido 2 muestras / `>= 3` | medium / high | 30 min / 2 h |
| health | `cpu_anomalous_process` | `pcpu > 170` o `> 85` por core sostenido 3 muestras, fuera de whitelist | high | 30 min / 2 h |
| health | `malware_process_name` | `comm`/`args` coincide con `sysd`, `xmrig`, `monero`, `kdevtmpfsi`, `kinsing`, `watch.sh` | critical | 0 / 1 h; abre incidente |
| health | `hidden_exec_tmp` | nuevo ejecutable/oculto en `/tmp`, `/var/tmp`, `/dev/shm` o ruta persistente crítica | high | 30 min / 6 h |
| health | `container_restarting` | contenedor `Restarting` o `Exited` fuera de la lista esperada | high | 15 min / 1 h |
| health | `http_5xx_count` | `> 50` en 5 min (nginx/traefik) | high | 15 min / 1 h |
| health | `pg_recovery_event` | `entering recovery`, `database system was interrupted`, `FATAL:` | critical | 0 / 30 min |
| health | `oom_kill_event` | `Out of memory`, `Killed process`, `oom-kill` en kernel | high | 5 min / 1 h |
| network | `outbound_mining_port` | conexión establecida a puerto `3333, 4444, 5555, 7777, 10128, 14444` | critical | 0 / 1 h; abre incidente |
| network | `outbound_new_peer` | IP destino fuera del conjunto habitual (baseline) | medium | 6 h / 24 h |
| network | `ssh_auth_failures` | `> 20` fallos en 10 min (por IP o total) | medium | 1 h / 12 h |
| network | `web_auth_burst` | `> 50` respuestas 401/403/404 en 10 min sobre `/web/login`, `/xmlrpc`, `/jsonrpc` | medium | 1 h / 12 h |
| network | `fail2ban_inactive` | servicio fail2ban inactivo o jail caído | medium | 1 h / 6 h |
| audit | `db_port_exposed` | puerto `5432, 57432, 58432, 3306, 6379` escuchando en `0.0.0.0`/`[::]` fuera de whitelist | critical | 0 / 30 min; notificación inmediata |
| audit | `listening_port_unexpected` | puerto público fuera de la whitelist del host | medium | 6 h / 24 h |
| audit | `pg_new_superuser` | rol `rolsuper` fuera de whitelist | critical | 0 / 1 h |
| audit | `pg_new_login_role` | rol `rolcanlogin` nuevo fuera de whitelist | high | 1 h / 12 h |
| audit | `authorized_keys_changed` | sha256 de `/root/.ssh/authorized_keys` distinto del baseline aprobado | critical | 0 / 1 h; baseline candidato `pending` |
| audit | `crontab_changed` | sha256 de `/etc/crontab` o `crontab -l -u root` distinto del baseline | critical | 0 / 1 h; baseline candidato `pending` |
| audit | `backup_missing` | sin backup en la ventana esperada (por defecto 26 h) | high | 4 h / 12 h |
| audit | `backup_too_small` | último backup `< min_bytes` configurado | high | 4 h / 12 h |
| availability | `host_unreachable` | 3 corridas seguidas sin conexión (`unreachable`/`auth_error`) | medium | 1 h / 6 h |

Las listas blancas viven en `server_monitor_config.whitelists`: procesos permitidos, contenedores esperados, puertos públicos permitidos, roles PG permitidos, IPs/puertos salientes esperados. Defaults de procesos: `postgres`, `odoo`, `python3`, `nginx`, `traefik`, `dockerd`, `containerd`, `node`, `php`, `php-fpm`, `redis-server`, `sshd`, `systemd`, `journald`, `fail2ban-server`, `cron`, `bash`, `sh`, `ps`, `ss`, `top`, `collector`. Se puede ajustar por host.

---

## 4. Motor de alertas (dedupe, cooldown, escalada, resolución)

Estados de `security_findings`: `open → acknowledged → resolved` (o `suppressed` con vencimiento). Único hallazgo activo por `(org_id, host_id, dedupe_key)`.

1. **Detección:** el parser emite una observación con `rule_key`, `dedupe_key`, `resource`, `metric_value`, `evidence`. `rules.ts` evalúa la regla efectiva.
2. **Upsert:** `INSERT ... ON CONFLICT (org_id, host_id, dedupe_key) WHERE status IN ('open','acknowledged') DO UPDATE SET last_seen_at=now(), occurrence_count=occurrence_count+1, metric_value=..., last_run_id=...`.
3. **Aviso inicial:** si el hallazgo es nuevo (o pasó de `resolved` a nuevo) y la severidad ≥ `min_severity` del canal → entrega `initial`; `last_notified_at=now()`, `next_notify_at=now() + cooldown_seconds`.
4. **Recordatorio:** si sigue activo y `now() >= next_notify_at` y el estado es `open` → entrega `reminder`; `next_notify_at=now() + remind_after_seconds` (con tope para no repetir cada 5 min).
5. **Escalada:** si empeora (sube severidad, o el valor supera `worsen_delta`/umbral crítico, o `escalation_level` sube) → entrega `escalation` inmediata aunque esté en cooldown o `acknowledged`; actualiza `escalation_level` y severidad.
6. **Resolución:** cuando una corrida del grupo termina con los checks necesarios en `ok` y el hallazgo **no** se repite → `status='resolved'`, `resolved_at=now()`, `resolved_by_type='system'`, y una única entrega `resolved` con prefijo `[RESOLVED]`. Si la corrida falló por SSH, no se evalúa ni se resuelve nada (solo cuenta para `host_unreachable`).
7. **Reconocimiento (`ack`):** silencia recordatorios hasta que haya escalada; sigue abierto y se resuelve solo cuando corresponde. `suppress` es temporal y auditado.
8. **Evidencia adjunta:** cada hallazgo guarda solo el contexto mínimo que lo justifica (nombre y PID del proceso, puerto, IP, partición, valor), tachado y acotado.
9. **Digest diario:** `digest.ts` arma un único reporte por organización (zona horaria de `server_digest_config`, por defecto 06:30 `Europe/Madrid`) con cada host en estado `OK` o con sus hallazgos abiertos agrupados por severidad y el resumen de incidentes; se guarda en `server_daily_report` y se entrega por los canales configurados.

**Canales:** in-app en Rooms (bandeja consultable y contador en la UI; opcionalmente espejo a una sala de operaciones usando el pipeline de mensajes existente), webhook JSON firmado (HMAC-SHA256, `X-Rooms-Timestamp`, `X-Rooms-Signature`), email vía Brevo con credencial en bóveda. Cada entrega es una fila en `server_alert_delivery` con reintentos (máx. 5, backoff exponencial, timeout 5 s).

---

## 5. Comandos exactos de solo lectura

Todos se ejecutan como el usuario de `ssh_host.username` (hoy `root` en los servidores registrados). Para un usuario no-root se agrega `sudo -n` y una lista `NOPASSWD` en sudoers que contiene **solo** estos comandos (se entrega como snippet aparte en la Fase 1). Las plantillas viven en `commands.ts`; `{{param}}` se valida antes de renderizar. `2>/dev/null`, pipes y `|| true` son parte fija de la plantilla (no vienen del usuario). `grep` con exit 1 se trata como "sin coincidencias".

### 5.1 Linux base — grupo `health` (cada 5 min)

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `health.loadavg` | `cat /proc/loadavg` | Carga 1/5/15 min. |
| `health.cpu_count` | `nproc` | Núcleos para normalizar carga y CPU. |
| `health.cpu_stat` | `head -n 1 /proc/stat` | Jiffies totales/idle; % CPU entre muestras. |
| `health.meminfo` | `cat /proc/meminfo` | RAM disponible (%) y swap usada (%). |
| `health.disk` | `df -P -k -x tmpfs -x devtmpfs -x squashfs -x overlay` | Disco usado (%) e inodos por partición. |
| `health.uptime` | `cat /proc/uptime` | Detecta reinicios inesperados. |
| `health.ps_top` | `LC_ALL=C ps -eo pid=,ppid=,user=,pcpu=,pmem=,rss=,etimes=,comm=,args= --sort=-pcpu \| head -n 200` | CPU por proceso y detección de mineros. |
| `health.proc_deleted_exe` | `ls -l /proc/[0-9]*/exe 2>/dev/null \| grep -F '(deleted)' \| head -n 50` | Binario borrado aún en ejecución. |
| `health.proc_unauth` | `ps -eo pid=,ppid=,user=,pcpu=,comm=,args= --sort=-pcpu \| awk '$4+0 > 85' \| head -n 50` | Procesos por encima de 85% de un core (el parser aplica whitelist y sostenido). |
| `health.tmp_recent` | `find /tmp /var/tmp /dev/shm -xdev -mmin -10 -printf '%T@\t%y\t%m\t%u\t%s\t%p\n' 2>/dev/null \| head -n 200` | Archivos/directorios nuevos u ocultos. |
| `health.tmp_hidden` | `find /tmp /var/tmp /dev/shm -xdev \( -name '.*' -o -perm -111 -type f \) -printf '%T@\t%y\t%m\t%u\t%s\t%p\n' 2>/dev/null \| head -n 200` | Ejecutables y ocultos en temporales. |
| `health.persistent_new` | `find {{path}} -xdev -mmin -10 \( -type f -o -type d \) -printf '%T@\t%y\t%m\t%u\t%s\t%p\n' 2>/dev/null \| head -n 200` | `{{path}}` ∈ allowlist de `probes.persistent_paths` (ej. `/var/lib/postgresql`, `/root/odoo12`, `/opt`). |

### 5.2 Docker — grupo `health` (si `probes.docker` está configurado)

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `health.docker_ps` | `docker ps -a --no-trunc --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}'` | Estado `Up`/`Exited`/`Restarting` por contenedor. |
| `health.docker_stats` | `docker stats --no-stream --format '{{.Container}}\t{{.CPUPerc}}\t{{.MemUsage}}'` | CPU/memoria por contenedor (opcional, timeout 15 s). |
| `health.docker_events` | `docker events --since 10m --until 0s --filter type=container --filter event=die --filter event=restart --filter event=oom --format '{{.Time}}\t{{.Actor.Attributes.name}}\t{{.Action}}'` | Reinicios/muertes/OOM recientes (solo lectura, ventana acotada). |
| `health.docker_process_exe` | `docker ps -q \| head -n 50 \| xargs -r -n1 docker top {} -eo pid,user,pcpu,comm,args 2>/dev/null \| head -n 200` | Procesos dentro de contenedores. |

### 5.3 Nginx / Traefik — grupo `health`

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `health.nginx_5xx` | `tail -n 5000 {{access_log}} \| awk '$9 ~ /^5[0-9][0-9]$/ {c++} END {print c+0}'` | `{{access_log}}` ∈ allowlist (`/var/log/nginx/access.log`, etc.). Formato combinado (status en campo 9). |
| `health.nginx_error` | `tail -n 200 {{error_log}}` | Errores recientes del proxy. |
| `health.traefik_5xx` | `docker logs --tail 5000 {{container}} 2>&1 \| grep -Eo '"DownstreamStatus":[0-9]+' \| sort \| uniq -c` | `{{container}}` slug validado; logs JSON de acceso de Traefik. |
| `health.traefik_error` | `docker logs --tail 200 {{container}} 2>&1 \| tail -n 100` | Errores recientes. |

### 5.4 PostgreSQL — grupo `health` (logs) y `audit` (roles)

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `health.pg_log_journal` | `journalctl -u {{unit}} -n 500 --no-pager` | `{{unit}}` validado (`postgresql`, `postgresql@15-main`). Busca `entering recovery`, `database system was interrupted`, `FATAL:`. |
| `health.pg_log_docker` | `docker logs --tail 500 {{container}} 2>&1` | Igual, cuando PostgreSQL corre en Docker. |
| `health.oom_kernel` | `journalctl -k -n 500 --no-pager \| grep -Ei 'oom-kill\|killed process\|out of memory' \| tail -n 50` | Eventos del OOM killer. |
| `audit.pg_roles` | `docker exec {{container}} psql -X -A -t -U {{user}} -d {{database}} -c "SELECT rolname, rolsuper, rolcanlogin, rolvaliduntil FROM pg_roles ORDER BY rolname"` | Roles de PostgreSQL (modo Docker, sin contraseña: auth local/peer). Alternativa local: `sudo -n -u postgres psql -X -A -t -d {{database}} -c "..."`. Solo `SELECT`. |

### 5.5 Red, fuerza bruta y firewall — grupo `network` (cada hora)

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `network.ss_established` | `ss -Htupn state established` | Conexiones salientes/entrantes con proceso (como root). Salida de `ss` sin `-p` si el usuario no es root: `ss -Htun state established`. |
| `network.ssh_failures_journal` | `journalctl -u {{ssh_unit}} -n 2000 --no-pager \| grep -Ei 'failed password\|invalid user\|authentication failure' \| tail -n 500` | `{{ssh_unit}}` ∈ `ssh`, `sshd`. |
| `network.ssh_failures_file` | `tail -n 2000 {{auth_log}} \| grep -Ei 'failed password\|invalid user\|authentication failure' \| tail -n 500` | `{{auth_log}}` = `/var/log/auth.log` o `/var/log/secure`. |
| `network.web_abuse` | `tail -n 20000 {{access_log}} \| awk '$9 ~ /^(401\|403\|404)$/ && $7 ~ /^\/(web\/login\|xmlrpc\|jsonrpc)/ {print $1, $9, $7}' \| sort \| uniq -c \| sort -rn \| head -n 50` | Ráfagas 401/403/404 sobre rutas Odoo sensibles (formato combinado). |
| `network.fail2ban_status` | `fail2ban-client status` | Lista de jails. |
| `network.fail2ban_jail` | `fail2ban-client status {{jail}}` | `{{jail}}` slug validado; detalle de jail configurado. |
| `network.fail2ban_unit` | `systemctl is-active fail2ban` | Estado del servicio. |
| `network.firewall_ufw` | `ufw status verbose` (o `sudo -n ufw status verbose`) | Reglas y estado de UFW, si aplica. |
| `network.firewall_iptables` | `iptables -S` (o `sudo -n iptables -S`) | Reglas de iptables, si aplica. |

### 5.6 Auditoría diaria — grupo `audit` (06:00 local del host)

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `audit.listen_tcp` | `ss -H -l -t -n` | Puertos escuchando; el parser filtra `0.0.0.0`, `*`, `[::]`, `:::` y compara con whitelist. Alerta inmediata para `5432, 57432, 58432, 3306, 6379`. |
| `audit.listen_udp` | `ss -H -l -u -n` | Opcional; misma lógica. |
| `audit.authorized_keys_hash` | `sha256sum /root/.ssh/authorized_keys` (o `sudo -n sha256sum /root/.ssh/authorized_keys`) | Solo hash; nunca se transfiere el contenido. |
| `audit.etc_crontab_hash` | `sha256sum /etc/crontab` | Hash de `/etc/crontab`. |
| `audit.root_crontab_hash` | `crontab -l -u root 2>/dev/null \| sha256sum` (o `sudo -n crontab -l -u root 2>/dev/null \| sha256sum`) | Hash del crontab de root. |
| `audit.backup_latest` | `find {{backup_dir}} -maxdepth 2 -type f -name {{backup_name}} -printf '%T@\t%s\t%p\n' 2>/dev/null \| sort -rn \| head -n 5` | `{{backup_dir}}` ruta absoluta de allowlist (ej. `/var/backups/odoo`); `{{backup_name}}` patrón sin `/` (`*.sql.gz`). Valida existencia, antigüedad y tamaño mínimo. |
| `audit.journal_usage` | `journalctl --disk-usage` | Uso de journal (verifica retención de logs). |
| `audit.docker_df` | `docker system df` | Imágenes/contenedores/volúmenes y espacio recuperable (verifica acumulación). |
| `audit.docker_images` | `docker images --format '{{.Repository}}:{{.Tag}}\t{{.CreatedSince}}\t{{.Size}}' \| head -n 100` | Imágenes presentes para detectar drift o retención rota. |

> `docker image prune` y `journalctl --vacuum-time=7d` **no** los ejecuta el collector (escriben). El collector verifica sus indicadores; el `prune`/`vacuum` sigue en el cron del host o, en Fase 3, pasa a una tarea de mantenimiento aprobada y auditada.

### 5.7 Forense — grupo `forensic` (solo ante incidente, solo lectura)

| `command_key` | Comando exacto | Uso |
|---|---|---|
| `forensic.ps` | `ps -eo pid,ppid,user,lstart,pcpu,pmem,rss,stat,comm,args --forest` | Árbol de procesos. |
| `forensic.ss` | `ss -Htupna` | Conexiones y sockets. |
| `forensic.lsof_pid` | `lsof -nP -p {{pid}} 2>/dev/null \| head -n 300` | `{{pid}}` entero; si `lsof` no está, se registra "no disponible". |
| `forensic.lsof_net` | `lsof -nP -i 2>/dev/null \| head -n 300` | Sockets con proceso. |
| `forensic.exe` | `ls -l /proc/{{pid}}/exe; readlink /proc/{{pid}}/exe; sha256sum /proc/{{pid}}/exe 2>&1` | Binario, ruta real (incluye `(deleted)`) y hash. |
| `forensic.cmdline` | `tr '\0' ' ' < /proc/{{pid}}/cmdline; echo` | Línea de comando del proceso (no se captura `environ` para no volcar secretos). |
| `forensic.auth_logs` | `journalctl -u {{ssh_unit}} -n 200 --no-pager` o `tail -n 200 {{auth_log}}` | Últimos accesos SSH. |
| `forensic.web_logs` | `tail -n 200 {{access_log}}; tail -n 200 {{error_log}}` | Tráfico web reciente relacionado. |
| `forensic.recent_files` | `find /tmp /var/tmp /dev/shm {{persistent_paths}} -xdev -mmin -120 -printf '%T@\t%y\t%m\t%u\t%s\t%p\n' 2>/dev/null \| head -n 300` | Archivos recientes. |
| `forensic.cron` | `crontab -l -u root 2>&1; cat /etc/crontab` | Persistencia programada. |
| `forensic.containers` | `docker ps -a --no-trunc; docker inspect {{container}} 2>/dev/null \| head -c 200000` | Contenedor sospechoso (slug validado) o listado. |

Cada salida forense: tachada con `redactSshSecrets`, recortada (máx. 64 KB por evidencia), con `sha256` del contenido guardado y fila en `incident_evidence`.

---

## 6. Playbook de respuesta y preservación de evidencia

**Disparadores:** `malware_process_name`, `outbound_mining_port`, `authorized_keys_changed`, `crontab_changed`, `pg_new_superuser`, `db_port_exposed` (estos dos últimos abren incidente de exposición, sin captura forense pesada) y cualquier observación con categoría `malware` y severidad `high`/`critical`.

1. **No borrar nada.** El collector es solo lectura. No se mata el proceso, no se borra el archivo, no se reinicia el contenedor, no se hace `prune`.
2. **Capturar primero.** Se crea `security_incident` (`status='open'`, `playbook_key`, `evidence_complete=false`) y se ejecuta el grupo `forensic` en solo lectura. Se guardan `incident_evidence` con hash. Si un comando forense falla, queda registrado y `evidence_complete` sigue `false`; se puede reintentar desde la UI antes de contener.
3. **Resumen para el operador.** `security_incident.summary` + notificación `incident` (in-app + canales) con: host, regla disparada, proceso/IP/puerto, hora y enlace al incidente. En la UI se ven las evidencias.
4. **Acciones guiadas (propuestas, nunca automáticas).** Se crean filas `incident_action` con `requires_approval=true`:
   - `snapshot_before_delete`: snapshot/export de disco o copia del binario/logs antes de tocar nada (obligatoria antes de cualquier acción destructiva).
   - `isolate_port`: cerrar puerto público con firewall (comando exacto con parámetros IP/puerto).
   - `block_ip`: bloquear IP en `iptables`/`ufw` o `fail2ban`.
   - `disable_role` / `disable_user`: `ALTER ROLE ... NOLOGIN` o `usermod -L` (propuesta con SQL/comando exacto).
   - `kill_process`: `kill -STOP <pid>` primero (preserva memoria para forense), luego `kill <pid>` si se aprueba.
   - `restart_container_clean`: recrear el contenedor desde imagen limpia con el compose del host.
   - `rotate_credentials`: rotar claves SSH de la bóveda, contraseñas de DB y tokens afectados; checklist manual asistida.
5. **Aprobación y ejecución (Fase 3).** Cada acción se aprueba por una persona con rol owner/admin; la ejecución deja `executed_by`, `executed_at` y `result`/`error`. Hasta que esa fase exista, las acciones se muestran con el comando/cambio sugerido y se ejecutan manualmente; el incidente se actualiza a `contained` / `resolved` / `false_positive` con auditoría.
6. **Cierre.** `resolved` exige motivo; la evidencia se conserva (no se borra) y el incidente queda vinculado al hallazgo.

---

## 7. Plan por fases

### Fase 1 — Modelo de datos + collector SSH (solo lectura)
- Migración `1750_server_control_plane.sql` (el borrador aprobado; `1730` y `1740` las ocupan `centinela` y `room_panel`) y seed `ensureServerAlertRules`.
- `serverops/transport.ts`, `commands.ts`, `collector.ts`, parser de `health` (rendimiento, procesos, Docker, logs web/DB, OOM, archivos nuevos).
- Refactor mínimo de `ssh-hosts.ts` para reutilizar el `spawn` con timeouts y clasificación de errores, sin cambiar el comportamiento de `ssh.read`.
- Scheduler + worker con lease para `health` cada 5 min (solo hosts con `monitoring_enabled=true`).
- `server_command_audit` + `server_health_snapshots` + actualización de `ssh_host.connectivity/last_seen_at`.
- Endpoints de lectura: `GET /hosts`, `GET /hosts/:id`, `POST /hosts/:id/run` (manual), `PUT /hosts/:id/config`.
- Los widgets `servers` y `cti.rules` del panel de mando (`docs/panel-de-mando.md`) pasan a mostrar estado y controles reales del collector; el alta de servidores ya existe en el panel.
- Pruebas: unitarias de parsers y allowlist; integración con SSH mockeado; prueba manual contra un host de staging/odoo con `monitoring_enabled=false` hasta activarlo.
- **Aceptación:** 3 corridas consecutivas de `health` en un host, snapshot y auditoría completos, sin claves en logs; `npx tsc --noEmit` y tests verdes.

### Fase 2 — Reglas 5m / 1h / 24h + cooldown + alertas
- Parsers `network` y `audit` (ss, auth/logs, fail2ban/ufw, puertos, pg_roles, hashes, backups, uso de journal/Docker).
- `rules.ts` completo: umbrales por host, dedupe, aviso inicial, recordatorio, escalada, resolución y `ack`.
- `incidents.ts` + grupo `forensic` + evidencia + acciones propuestas (sin ejecución).
- `notify.ts`: in-app + webhook + email, con outbox, reintentos y firma.
- `digest.ts` + `server_daily_report`; retención de snapshots (limpieza diaria).
- Scheduler con las tres frecuencias configurables y zona horaria; `host_unreachable` por 3 fallos.
- **Aceptación:** prueba con escenarios simulados (fixtures): disco 92→normal (initial, `[RESOLVED]`), webhook firmado entregado, digest único por org; cero alertas duplicadas en 5 min.

### Fase 3 — UI, canales, acciones aprobadas y migración de `sec-monitor.sh`
- El **panel de mando** por sala (`docs/panel-de-mando.md`, migración `1740_room_panel.sql`) ya existe con widgets contextuales, alta de servidores y tool `room.panel`; en esta fase los widgets `servers`, `cti.findings` y `cti.rules` consumen el collector real y suman gráficos, detalle de incidentes y editor de reglas/whitelists.
- UI en Rooms: panel de servidores con estado (online/unreachable/auth_error), snapshots y gráficos simples, lista de hallazgos con `ack`/`suppress`, detalle de incidente con evidencias y acciones guiadas, editor de reglas/umbrales/whitelists, canales con botón "Probar", bandeja in-app y visor de baselines pendientes.
- Ejecución aprobada de acciones de contención (con aprobación humana, auditoría y `snapshot_before_delete` obligatorio antes de borrar/matar/reiniciar).
- Tools de agente de solo lectura (`serverops.status`, `serverops.findings`) y contexto para la sala de operaciones.
- **Migración de `/usr/local/sbin/sec-monitor.sh` (odoo-ised y demás hosts):**
  1. Leer el script actual en el host (no está en este workspace) y mapear cada chequeo a una regla/plantilla de `commands.ts`.
  2. Configurar el host en `server_monitor_config` (rutas de backup, contenedor PG/Odoo, logs, whitelists) y habilitar el collector en modo observación.
  3. Correr ambos en paralelo 7 días: el script sigue en cron pero solo escribe log; el collector guarda `server_check_runs` y findings. Comparar resultados diarios.
  4. Cuando haya paridad de detección, quitar el cron del script y dejar el script en el host como referencia de solo lectura; documentar en `CONTINUAR.md`.
  5. Las acciones de `prune`/rotación del script pasan a mantenimiento aprobado o quedan en cron del host, verificadas por `audit.journal_usage`/`audit.docker_df`.

---

## 8. Decisiones cerradas (2026-12-24)

1. **Usuario SSH:** hosts nuevos con usuario dedicado `rooms-collector` y `sudo -n` limitado a las plantillas de §5. En `odoo-ised` y `agora-prod` (ya registrados con `root`) se mantiene `root` por ahora.
2. **Hosts iniciales:** habilitar primero `odoo-ised` (donde vive `sec-monitor.sh`) y `agora-prod`; `monitoring_enabled=true` recién después de una corrida manual OK.
3. **Backups (recomendación):** antes de activar hay que confirmar por host la ruta real y el patrón (por ejemplo `backup.glob` o `backup.dir`, más `backup.min_bytes`); no se hardcodean rutas. `audit.backup_missing` usa una ventana de 26 h y `audit.backup_too_small` el mínimo configurado. En Fase 2 el patrón se valida contra la allowlist de `commands.ts`.
4. **PostgreSQL (recomendación):** preferir `psql` local con `sudo -n -u postgres psql -X -A -t` (peer auth, sin contraseña) y un rol de solo lectura con `pg_monitor`/`pg_read_all_stats`, nunca superusuario. Si Odoo corre en Docker y no hay cliente local, usar `docker exec <contenedor> psql -U <usuario> -d <base>` con contenedor, usuario y base en `probes.postgres`. Si hiciera falta contraseña, va en la bóveda; `ssh_host` no guarda secretos.
5. **Canales de alerta (recomendación):**
   - **In-app:** el panel de mando de la sala muestra los avisos (widget `alerts`) y los hallazgos (widget `cti.findings`). Además se espeja a la sala Ciberinteligencia un mensaje por hallazgo `high`/`critical` nuevo o escalado y el `[RESOLVED]`; `medium`/`low` solo en panel y digest.
   - **Webhook:** opcional y firmado HMAC-SHA256, solo si hay un destino real (Slack, n8n u otro); si no hay destino queda apagado. El secreto vive en la bóveda (`serverops.webhook`).
   - **Email:** vía Brevo con secreto `serverops.email`; solo `critical` inmediato y el digest diario, no cada recordatorio.
6. **Umbral de disco:** 92 % para todos los hosts (sin split 85/92). El widget `cti.rules` ya guarda `diskPct: 92` por defecto; un override por host queda como opción futura.
7. **Retención (aprobada):** snapshots 5m → 30 días; 1h/24h → 180 días; hallazgos resueltos → 180 días; evidencia de incidentes → sin borrado automático. Limpieza diaria desde el worker.

**Pendiente de confirmar antes de Fase 2:** ruta y patrón de backup real por host y, si aplica, contenedor/usuario/base de PostgreSQL. Con eso y el OK al SQL, Fase 1 arranca en rama nueva.

**Avance de UI ya hecho:** migración `1740_room_panel.sql`, módulo `server/src/modules/panels/`, pestaña y panel en `dist/panel.js`, tool `room.panel` y alta de servidores en `ssh_host` desde el panel (sin guardar claves; solo referencia `vault_secret`). `cti.rules` guarda controles y canales por sala; los ejecuta el collector de Fase 1. Detalle en [`docs/panel-de-mando.md`](panel-de-mando.md).
