# Paridad de capacidades: proyecto de Code → Consola Superadmin / AI Factory, y proyecto ISED → sala ISED

Documento de sólo lectura: mide qué se puede hacer hoy desde Rooms sin el proyecto de Code.

- Base: `main` en `c32abdc`.
- Código leído: `server/src/packs/ai-factory/tools/`, `server/src/modules/superadmin/tools.ts`, `server/src/packs/marketing/connectors/`, más conectores, registro de tools, bóveda y pantallas de `dist/`.
- No se cambió código, no se tocó producción ni la bóveda.

## Objetivo del dueño del producto

> Todo lo que podemos hacer desde el proyecto Rooms se debería poder hacer desde la Consola Superadmin y/o la AI Factory de Rooms. Todo lo que podemos hacer desde el proyecto ISED se debe poder hacer desde la sala ISED de Rooms, con capacidades, tools, accesos y credenciales.

## Cómo leer las tablas

| Estado | Significado |
| --- | --- |
| **cubierta** | La tool existe y puede usarse hoy con lo que hay en la bóveda; cubre la acción completa. |
| **parcial** | Hay una tool que hace una parte, o el mecanismo existe pero le falta credencial, host o configuración. |
| **falta** | No hay ninguna tool ni pantalla que haga esa acción. |

Riesgos según `server/src/modules/tools/registry.ts:8`: `read`, `write`, `external`, `publish`. Por defecto, `read` y `write` quedan habilitadas (`registry.ts:66`) y `external` y `publish` piden aprobación (`registry.ts:68`). La puerta dura de AI Factory exige además una aprobación humana registrada para merge, deploy, activar automatizaciones y comandos de escritura en servidores (`server/src/packs/ai-factory/mode.ts:61`).

---

## 1. Rooms: lo que hoy se hace desde el proyecto de Code

| # | Acción en el proyecto de Code | Qué la cubre hoy en Rooms | Archivo:línea | Estado |
| --- | --- | --- | --- | --- |
| 1 | Abrir un shell en la PC de Sebastián | Nada ejecuta shell libre. `local.check` sólo corre typecheck o la suite del checkout; `sandbox.run` corre en un directorio temporal aislado, sin red y con lista cerrada de comandos. | `local.ts:210`, `runners.ts:58`, `sandbox/runner.ts:29` | **falta** |
| 2 | Ver el árbol del repo | `github.read_tree`, `local.read_tree`, `admin.checkout_read`. | `github.ts:105`, `local.ts:76`, `superadmin/tools.ts:169` | cubierta |
| 3 | Leer un archivo | `github.read_file`, `local.read_file`, `admin.checkout_read` (con bloqueo de `.env`, `.git`, `.data` y claves). | `github.ts:122`, `local.ts:99`, `superadmin/tools.ts:169` | cubierta |
| 4 | Buscar texto en el código (grep con archivo y línea) | Sólo existe el mapa de código de la propia app. No hay búsqueda de texto libre sobre el repo. | `modules/graphify/module.ts:33` | **parcial** |
| 5 | Editar archivos | `github.commit_files`, `git.push_branch`, `admin.checkout_write`. | `github.ts:172`, `github.ts:424`, `superadmin/tools.ts:195` | cubierta |
| 6 | `git status`, ramas y log | `admin.checkout_status` (checkout del servidor, no el de la PC). | `superadmin/tools.ts:148` | cubierta |
| 7 | Crear una rama | `github.create_branch`, `git.push_branch`. Nunca en ramas protegidas. | `github.ts:152`, `github.ts:424` | cubierta |
| 8 | Commitear | `github.commit_files`, `admin.checkout_git` con `commit`. | `github.ts:172`, `superadmin/tools.ts:214` | cubierta |
| 9 | Push | `git.push_branch` (rama de trabajo); `admin.checkout_git` sólo empuja `origin/main`. | `github.ts:424`, `superadmin/tools.ts:214` | cubierta |
| 10 | Actualizar la rama (`pull --rebase`, fetch) | `admin.checkout_git` con `pull_rebase`, sólo sobre `main` en el servidor. | `superadmin/tools.ts:214` | **parcial** |
| 11 | Abrir un PR | `github.open_pr`. | `github.ts:194` | cubierta |
| 12 | Comentar un PR | `github.comment`. | `github.ts:234` | cubierta |
| 13 | Revisar y aprobar un PR (review) | No hay tool de review ni de approve. Sólo existe el merge con aprobación humana. | `github.ts:252` | **falta** |
| 14 | Ver el CI del PR | `github.read_checks`. | `github.ts:218` | cubierta |
| 15 | Correr los tests de la app | `local.check` con `test` (vitest, en el checkout local). `sandbox.run` usa el perfil `node-test` con `node --test`, no vitest. | `local.ts:210`, `runners.ts:58` | **parcial** |
| 16 | Typecheck | `local.check`, `admin.checkout_git` con `typecheck`, y `ops.deploy` lo corre antes de reiniciar. | `local.ts:210`, `superadmin/tools.ts:214`, `deploy-run.ts:101` | cubierta |
| 17 | Build (`npm run build`) | Ninguna tool. `server/package.json` tiene el script, pero no hay tool que lo invoque. | — | **falta** |
| 18 | Desplegar a producción | `ops.deploy` (respaldo, typecheck, migraciones, reinicio, health y rollback) y `deploy.trigger` por hook. | `deploy-run.ts:101`, `integrations.ts:197` | cubierta |
| 19 | Ver logs del servicio | `ops.server_read` tiene sondas fijas y ninguna lee `journalctl`; `admin.remote_read` acepta `tail` pero sólo en la Consola Superadmin. | `connectors/ops.ts:40`, `superadmin/tools.ts:361` | **parcial** |
| 20 | Respaldos (listar y restaurar) | Sólo el respaldo que `ops.deploy` hace antes de desplegar (base y código). No hay tool para listar ni restaurar. | `connectors/agora-deploy.ts` (`deployScript`) | **parcial** |
| 21 | Migraciones | `admin.checkout_git` con `migrate`; `ops.deploy` migra con rollback si falla. | `superadmin/tools.ts:214`, `deploy-run.ts:101` | cubierta |
| 22 | Variables de entorno y `.env` | Bloqueado a propósito en `local`, en `admin.checkout_*` y en el deploy. No hay tool para leer ni cambiar variables de entorno. | `local.ts:15`, `superadmin/tools.ts:14` | **falta** |
| 23 | Reiniciar el servicio | `ops.restart_agora` (sólo dentro de un trabajo y sólo en el host de Rooms), `ops.server_command` con `restart_service`, `admin.checkout_git` con `restart_service`. | `restart.ts:13`, `integrations.ts:172`, `superadmin/tools.ts:214` | cubierta |
| 24 | Instalar o actualizar dependencias | Sólo ocurre dentro de `ops.deploy`. No hay tool de `npm install` suelta. | `deploy-run.ts:101` | **parcial** |
| 25 | Habilitar tools y configurar agentes en una sala | `admin.manage_agent`, `admin.self_grant_tools`, y la pantalla «Herramientas de la sala». | `superadmin/tools.ts:57`, `superadmin/tools.ts:99`, `dist/surface.js:61` | cubierta |
| 26 | Seguir las tareas del proyecto | `desk.find_tasks`, `desk.add_task`, `desk.update_task`, `desk.move_task`. | `modules/desk/tools.ts:11`, `:106`, `:152`, `:33` | cubierta |
| 27 | Levantar un servidor de desarrollo o preview | Nada. No hay preview ni proceso de desarrollo por sala. | — | **falta** |
| 28 | Ver qué credenciales hay cargadas | `tools.discover`, `admin.system_overview` (sólo nombres) y Administración → Conectores / Bóveda. | `modules/agents/tools.ts:68`, `superadmin/tools.ts:36`, `dist/admin.js:4` | cubierta |

**Resumen Rooms:** 17 cubiertas, 6 parciales, 5 faltan (28 acciones).

---

## 2. ISED: lo que hoy se hace desde el proyecto ISED

| # | Acción en el proyecto ISED | Qué la cubre hoy en Rooms | Archivo:línea | Estado |
| --- | --- | --- | --- | --- |
| 1 | SSH `ubuntu@13.36.157.245` con `web-ised.ppk` (root, sudo NOPASSWD ALL) | `admin.remote_exec` puede correr un comando libre en cualquier host, pero toma la clave de una lista cerrada (`ssh.aws_ised`, `ssh.private_key`, `ssh.agora_read`) y no tiene hosts permitidos ni `known_hosts` propio: usa `StrictHostKeyChecking=accept-new`. | `superadmin/tools.ts:387`, `superadmin/tools.ts:330` | **parcial** |
| 2 | SSH `agentised@13.36.157.245` con clave dedicada y sudo acotado | No hay tool con usuario `agentised` ni clave dedicada. El usuario es un campo libre, pero la clave no existe en la bóveda. | `superadmin/tools.ts:330` | **falta** |
| 3 | WP-CLI (`sudo -n php /opt/plesk/php/8.3/bin/php /usr/local/bin/wp …`) | No hay tool de WP-CLI. `admin.remote_read` acepta `wp option|post|plugin|theme|core get|list|version`, pero sin `--path`, sin `--allow-root` y sólo en la Consola Superadmin. | `superadmin/tools.ts:361` | **falta** |
| 4 | WordPress: leer ajustes, páginas y entradas | `wp.read` por REST API con `wordpress_ised`. | `superadmin/tools.ts:276` | cubierta |
| 5 | WordPress: actualizar un ajuste o una página | `wp.update`, con aprobación humana. | `superadmin/tools.ts:301` | cubierta |
| 6 | WordPress: plugins, temas, core y actualizaciones | Nada. `wp.read`/`wp.update` sólo tocan `settings`, `pages` y `posts`. | `superadmin/tools.ts:276` | **falta** |
| 7 | WordPress: base de datos (`db export`, `search-replace`, SQL) | Nada. Además `.env` y claves están bloqueados por diseño. | `local.ts:15` | **falta** |
| 8 | WordPress: cron y colas (`wp cron event run`) | Nada. | — | **falta** |
| 9 | PM2: estado del proceso `ruleta` | `ops.server_read` no tiene sonda de PM2 y `admin.remote_read` no permite `pm2`. | `connectors/ops.ts:40`, `superadmin/tools.ts:361` | **falta** |
| 10 | PM2: reiniciar el proceso y ver sus logs | Nada. `restart_service` reinicia unidades de systemd, no procesos de PM2. | `integrations.ts:172` | **falta** |
| 11 | LiteSpeed y lsphp: estado y reinicio | `ops.server_read` con `survey` mira `mysql`, `apache2` y `nginx`, no `lsws` ni `lsphp`. `admin.remote_read` sí acepta `systemctl status`. | `connectors/ops.ts:40`, `superadmin/tools.ts:361` | **parcial** |
| 12 | Plesk `:8443` | Nada: no hay tool, ni clave, ni host habilitado. | — | **falta** |
| 13 | Odoo (`odoo.ised.es`): leads, etapas, notas y actividades | `odoo.search_leads`, `odoo.read_lead`, `odoo.update_leads`, `odoo.create_activity`, `odoo.create_lead` por JSON-RPC. La credencial `odoo.credentials` no figura cargada: hoy responde simulado. | `connectors/odoo.ts:154`, `:200`, `:226`, `:273`, `:314` | **parcial** |
| 14 | Odoo: administración del servidor (módulos, respaldos, reinicio) | Nada. Sólo hay API de negocio. | `connectors/odoo.ts:154` | **falta** |
| 15 | n8n: ver ejecuciones | `n8n.monitor_executions` y `n8n.list_executions`, con `n8n.credentials`. | `connectors/automation.ts:58`, `integrations.ts:94` | cubierta |
| 16 | n8n: listar, leer y editar workflows | `n8n.save_workflow`, `n8n.activate_workflow`, `n8n.trigger_workflow`. No hay listado ni lectura de un workflow. | `integrations.ts:57`, `:76`, `automation.ts:30` | **parcial** |
| 17 | n8n: reiniciar el servicio y ver sus credenciales internas | Nada. | — | **falta** |
| 18 | Docker en Hetzner `159.69.44.204` (usuario `agentitos`, sin grupo docker) | Sólo `ops.server_command` con `docker_prune`, que necesita `sudo -n`, un host en `allowedHosts` y una clave que hoy no apunta a ese host. No hay `docker ps`, `logs` ni `restart`. | `integrations.ts:172`, `connectors/ops.ts:31` | **falta** |
| 19 | Respaldos de ISED (base de WordPress, `uploads`, `tar`) | Nada. El respaldo de `ops.deploy` es sólo de Rooms. | `deploy-run.ts:101` | **falta** |
| 20 | DNS (`ised.es`, `odoo.ised.es`, `appn8n…`) | Nada: no hay tool de DNS ni credencial del proveedor. | — | **falta** |
| 21 | Certificados TLS y renovación | Sólo `admin.remote_read` con `curl -I` para mirar la respuesta. No hay tool de certificados. | `superadmin/tools.ts:361` | **falta** |
| 22 | Logs del sitio (lsphp, depuración de WordPress) | `admin.remote_read` con `tail`, sólo en la Consola Superadmin. | `superadmin/tools.ts:361` | **parcial** |
| 23 | Salud del servidor de WordPress (carga 9,47, procesos lsphp al 242 %) | `ops.server_health` da disco, carga, memoria y uptime. No hay lectura por proceso ni de CPU por servicio. | `integrations.ts:126`, `connectors/ops.ts:40` | **parcial** |
| 24 | Desplegar código o plugins en ISED | Nada. | — | **falta** |
| 25 | Respaldo previo antes de tocar ISED | Nada. | — | **falta** |

**Resumen ISED:** 3 cubiertas, 6 parciales, 16 faltan (25 acciones).

**Total: 20 cubiertas, 12 parciales y 21 capacidades faltan.**

---

## 3. Credenciales

La bóveda es por organización y sólo la carga una persona administradora (`server/src/modules/vault/service.ts:34`). Los agentes las leen por nombre y nunca ven el valor. Las pantallas son Administración → Conectores y Administración → Bóveda (`dist/admin.js:4`); el catálogo de conectores está en `server/src/modules/vault/connectors.ts:20`.

| Credencial | Nombre de bóveda | Quién la carga | Tool que la usa | Estado según la lista de Sebastián |
| --- | --- | --- | --- | --- |
| Token de GitHub | `github.token` | Sebastián (Administración → Conectores → GitHub, o `github.connect`) | `github.*`, `sandbox.run`, `sast.scan`, `deps.audit` | cargada |
| Token de un Git que no es GitHub | `git.token` | Sebastián | `git.read_repo`, `git.push_branch` | no figura |
| n8n de la fábrica | `n8n.api_key` | Sebastián | `n8n.test_workflow`, `n8n.save_workflow`, `n8n.activate_workflow`, `n8n.list_executions` | no figura |
| n8n de marketing | `n8n.credentials` (JSON `baseUrl`, `apiKey`, `webhookBaseUrl`) | Sebastián | `n8n.trigger_workflow`, `n8n.monitor_executions` | cargada |
| Hook de deploy | `deploy.hook_url` y `deploy.token` | Sebastián | `deploy.trigger` | no figura |
| Clave SSH genérica | `ssh.private_key` | Sebastián | `ops.server_health`, `ops.server_read`, `ops.server_command`; respaldo de `admin.remote_*` | cargada (dos entradas con el mismo nombre) |
| Clave SSH de lectura de Rooms | `ssh.agora_read` | Sebastián | `ops.server_read` con identidad `agora-read`; respaldo de `admin.remote_*` | cargada |
| Clave SSH de deploy de Rooms | `ssh.agora_deploy` | Sebastián | `ops.deploy` | cargada |
| SSH root de ISED (`ubuntu@13.36.157.245`) | `ssh.aws_ised` (nombre que espera el código) | Sebastián | `admin.remote_read`, `admin.remote_exec` | no figura |
| SSH acotado de ISED (`agentised@…`, sudo limitado) | **falta**: `ssh.ised_agent` | Sebastián | ninguna todavía; la usará `ssh.ised_read` | falta |
| WordPress de ISED | `wordpress_ised` (JSON `url`, `user`, `appPassword`) | Sebastián | `wp.read`, `wp.update` | cargada |
| Odoo | `odoo.credentials` (JSON `url`, `db`, `login`, `apiKey`) | Sebastián | `odoo.*` | no figura |
| n8n de ISED (`appn8n.institutoraimongaja.com`) | **falta**: `n8n.ised` (JSON `baseUrl`, `apiKey`) | Sebastián | `n8n.*` contra esa instancia | falta |
| Plesk | **falta**: `plesk.credentials` (usuario y contraseña de `:8443`) | Sebastián | ninguna todavía; la usará `plesk.status` | falta |
| Passbolt | **falta**: `passbolt.credentials` (clave privada y passphrase) | Sebastián | ninguna todavía | falta |
| Docker en Hetzner | **falta**: `ssh.hetzner_agentitos` (clave de `agentitos@159.69.44.204`) | Sebastián | `docker.ps`, `docker.logs` (a construir) | falta |
| DNS | **falta**: `dns.credentials` (token del proveedor de `ised.es`) | Sebastián | `dns.list_records`, `dns.update_record` (a construir) | falta |
| OpenAI Ads | `openai-ads-api-key` | Sebastián | `openai_ads.*` | cargada |
| AWS | `aws_acces_key` y `aws_secret_access_key` | Sebastián | **ninguna tool las usa hoy** | cargadas, sin uso |
| Typeform | `typeform.webhook` | Sebastián | webhooks del pack de marketing | cargada |
| Proveedores de modelos | `llm-<nombre>` | Sebastián (Modelos) | gateway de modelos | cargadas |

Notas:

- `ssh.private_key` aparece dos veces en la lista. La tabla de la bóveda tiene nombre único por organización (`vault.service.ts:78`), así que una de las dos entradas es un duplicado de la pantalla, no dos claves distintas.
- `aws_acces_key` tiene un error de tipeo (`acces`). Ninguna tool la lee: no hace falta renombrarla, pero tampoco sirve hoy.
- Hay seis credenciales que no existen en el catálogo: `ssh.ised_agent`, `n8n.ised`, `plesk.credentials`, `passbolt.credentials`, `ssh.hetzner_agentitos` y `dns.credentials`.
- Cuatro que el código ya espera no figuran cargadas: `git.token`, `n8n.api_key`, `odoo.credentials`, `deploy.hook_url`.

---

## 4. Qué construir, en orden

Cada grupo es un PR. El PR de este documento es el PR-0 (sólo documentación).

### PR-1 — Registro de hosts y credenciales, y lectura SSH de ISED

Base para todo lo demás. Hoy `admin.remote_read` y `admin.remote_exec` aceptan cualquier host, eligen la clave por prueba y error y no verifican `known_hosts` (`superadmin/tools.ts:330`). Primero se ordena eso.

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `ssh.ised_read` (sondas fijas: `wp core version`, `wp plugin list`, `pm2 list`, `systemctl status lsws`, `df`, `loadavg`) | read | no | ISED 1, 2, 11, 22, 23 |
| `ssh.host_list` (hosts y claves habilitadas, sin valores) | read | no | Rooms 28 |
| Registro `host_credential` (host, usuario, clave, `known_hosts`) y `allowedHosts` por tool | — | — | habilita el resto |

Depende de una credencial: **sí**. Sin `ssh.ised_agent` (o `ssh.aws_ised`) cargadas, `ssh.ised_read` no puede salir en vivo.

### PR-2 — WordPress de ISED

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `wordpress.wp_info` (versión, plugins, temas, estado de actualizaciones, `wp option get` de una lista blanca) | read | no | ISED 3, 6 |
| `wordpress.wp_cli` (lista cerrada: `plugin update`, `core update`, `cache flush`, `cron event run`, `db export` a respaldo) | write | sí | ISED 3, 6, 7, 8 |

Depende de una credencial: **no**. Usa `ssh.ised_read` y `ssh.ised_agent` del PR-1; `wordpress_ised` ya está cargada para el REST.

### PR-3 — PM2 y LiteSpeed

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `pm2.status` | read | no | ISED 9 |
| `pm2.logs` (últimas N líneas de `ruleta`) | read | no | ISED 10 |
| `pm2.restart` (sólo `ruleta`) | write | sí | ISED 10 |
| `litespeed.status` | read | no | ISED 11 |
| `litespeed.restart` | write | sí | ISED 11 |

Depende de una credencial: **no**, si el PR-1 ya cargó `ssh.ised_agent` con sudo acotado.

### PR-4 — n8n completo

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `n8n.list_workflows` | read | no | ISED 16 |
| `n8n.get_workflow` | read | no | ISED 16 |
| `n8n.disable_workflow` (desactivar es seguro; activar ya existe con aprobación) | write | sí | ISED 16 |

Depende de una credencial: **sí**, para la instancia de ISED (`n8n.ised`). Con `n8n.credentials` ya se puede contra la instancia de marketing.

### PR-5 — Respaldos y restauración

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `backup.create` (`agora`, `ised`, `odoo`, `n8n`) | write | sí | ISED 19, 25; Rooms 20 |
| `backup.list` | read | no | ISED 19; Rooms 20 |
| `backup.restore` (exige nombrar el respaldo y una segunda confirmación) | publish | sí, doble | ISED 25; Rooms 20 |

Depende de una credencial: **parcial**. Rooms funciona con `ssh.agora_deploy`; ISED necesita `ssh.ised_agent`.

### PR-6 — DNS y TLS

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `dns.list_records` | read | no | ISED 20 |
| `tls.status` (vencimiento y cadena de `ised.es`, `odoo.ised.es`, `appn8n…`) | read | no | ISED 21 |
| `dns.update_record` | publish | sí | ISED 20 |
| `tls.renew` | write | sí | ISED 21 |

Depende de una credencial: **sí** (`dns.credentials`). Sin ella, sólo se puede construir `tls.status` con `openssl s_client` por lectura.

### PR-7 — Huecos de Rooms y Docker en Hetzner

| Tool | Riesgo | Aprobación | Cierra |
| --- | --- | --- | --- |
| `repo.search` (texto en el checkout, con archivo y línea) | read | no | Rooms 4 |
| `repo.build` (en sandbox, sin red) | external | no | Rooms 17 |
| `env.read` y `env.set` (lista blanca de claves, nunca `.env` completo) | write | sí | Rooms 22 |
| `service.logs` (sondas fijas por servicio: `agora`, `lsws`, `lsphp`, `pm2`) | read | no | Rooms 19; ISED 22 |
| `github.review_pr` | external | sí | Rooms 13 |
| `docker.ps` y `docker.logs` | read | no | ISED 18 |
| `docker.restart` | write | sí | ISED 18 |
| `odoo.server_status` (Odoo de ISED por SSH) | read | no | ISED 14 |

Depende de una credencial: **sí** para Docker (`ssh.hetzner_agentitos`) y para Odoo de servidor (`ssh.aws_ised`).

### Lo que no depende de código

Estas cinco cosas se destraban sólo con que Sebastián cargue la credencial:

1. `odoo.credentials` → los cinco `odoo.*` ya escritos pasan de simulado a vivo.
2. `ssh.aws_ised` → `admin.remote_read` y `admin.remote_exec` llegan a `13.36.157.245`.
3. `n8n.ised` → los `n8n.*` existentes apuntan a la instancia de ISED.
4. `git.token` → `git.read_repo` y `git.push_branch` dejan de simular.
5. `deploy.hook_url` → `deploy.trigger` deja de simular.

### Orden recomendado

1. PR-1 y las claves de ISED.
2. PR-2 (WordPress) y PR-3 (PM2 y LiteSpeed).
3. PR-4 (n8n), PR-5 (respaldos), PR-6 (DNS y TLS).
4. PR-7 (huecos de Rooms y Docker).

---

## 5. Conclusión

**Faltan 21 capacidades** (5 de Rooms y 16 de ISED) y otras 12 están parciales.

La Consola Superadmin cubre bien el ciclo de Rooms: leer, editar, commitear, abrir PR, fusionar con aprobación, typecheck, migrar, desplegar, reiniciar y ver salud. Lo que le falta es lo que rodea al código: shell y entorno local, build, búsqueda de texto, review de PR, logs y variables de entorno.

La sala ISED casi no existe hoy. Tiene tres capacidades cubiertas (ajustes y páginas de WordPress por REST, y ver ejecuciones de n8n) y depende de la Consola Superadmin para todo lo demás, que además es un acceso libre por SSH con la clave equivocada. El orden natural es credencial y lectura SSH acotada primero, después WP-CLI, PM2 y LiteSpeed. Sin `ssh.ised_agent`, todo lo de ISED queda en el aire.

Las tres primeras que conviene construir:

1. **`ssh.ised_read`** (read, sin aprobación), junto con el registro de hosts y la clave `agentised`. Es la base de casi todo lo de ISED y hoy el acceso libre por SSH es el mayor riesgo.
2. **`wordpress.wp_info` y `wordpress.wp_cli`** (read, y write con aprobación). Es lo que más se usa en ISED y hoy sólo hay REST para páginas y ajustes.
3. **`pm2.status` y `pm2.restart`** (read, y write con aprobación). Cierra el proceso `ruleta`, que hoy no se puede mirar ni reiniciar desde Rooms.
