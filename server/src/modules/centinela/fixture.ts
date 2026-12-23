import type { Db } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";

/**
 * Fixture de la primera pasada: reproduce los 22 avisos reales del 22/12/2026 y los
 * casos concretos por sala (ISED, Consola Superadmin, OpenAI Ads, Tecnología/Moodle,
 * Ciberinteligencia, iRG). Las credenciales son valores falsos de prueba: el centinela
 * sólo ve sus nombres y nunca el valor.
 */

export interface FixtureResult {
  orgId: string;
  adminId: string;
  rooms: Record<string, string>;
  agents: Record<string, string>;
  secrets: string[];
  projects: { t202: string; ised: string };
}

type Q = Pick<Db, "query">;

export async function seedCentinelaFixture(q: Q): Promise<FixtureResult> {
  const orgId = newId();
  const spaceId = newId();
  await q.query("INSERT INTO organization (id, slug, name) VALUES ($1, $2, $3)", [orgId, `centinela-${orgId.slice(0, 8)}`, "Centinela Fixture"]);
  await q.query("INSERT INTO space (id, org_id, slug, name) VALUES ($1, $2, 'oficina', 'Oficina')", [spaceId, orgId]);

  const adminId = newId();
  await q.query(
    `INSERT INTO app_user (id, org_id, email, name, title, initials, org_role)
     VALUES ($1, $2, $3, 'Sebastian', 'Dirección', 'S', 'admin')`,
    [adminId, orgId, `sebastian+${orgId.slice(0, 6)}@centinela.test`]
  );

  const roomNames: Array<[key: string, name: string, kind: "department" | "project"]> = [
    ["ised", "ISED", "project"],
    ["tecnologia", "Tecnología", "department"],
    ["ciber", "Ciberinteligencia", "department"],
    ["consola", "Consola Superadmin", "project"],
    ["soporte", "Soporte & Atención", "department"],
    ["irg", "iRG", "project"]
  ];
  const rooms: Record<string, string> = {};
  for (const [key, name, kind] of roomNames) {
    const id = newId();
    rooms[key] = id;
    await q.query(
      `INSERT INTO room (id, org_id, space_id, slug, kind, name, description, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, '', 'human', $7)`,
      [id, orgId, spaceId, `r-${key}`, kind, name, adminId]
    );
    await q.query(
      "INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id) VALUES ($1, 'human', $2, 'owner', 'human', $2)",
      [id, adminId]
    );
  }

  const agentDefs: Array<[key: string, name: string, role: string, roomKeys: string[]]> = [
    ["tomas", "Tomás", "Tech lead", ["ised"]],
    ["nina", "Nina", "Automatizaciones", ["ised"]],
    ["gonzalo", "Gonzalo", "Desarrollo", ["ised"]],
    ["nico", "Nico", "Soporte ISED", ["ised", "irg"]],
    ["teo", "Teo", "Tecnología", ["tecnologia"]],
    ["sofia", "Sofía", "Seguridad", ["ciber"]],
    ["consola_bot", "Consola Bot", "Operaciones", ["consola"]],
    ["soporte_bot", "Soporte Bot", "Atención", ["soporte"]],
    ["irg_bot", "IRG Bot", "Operaciones iRG", ["irg"]]
  ];
  const agents: Record<string, string> = {};
  for (const [key, name, role, roomKeys] of agentDefs) {
    const id = newId();
    agents[key] = id;
    await q.query(
      `INSERT INTO agent (id, org_id, slug, name, role, department, initials) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, orgId, `a-${key}`, name, role, name, name[0]]
    );
    // Perfil vacío: las herramientas efectivas salen de la capa de sala o del perfil.
    await q.query(
      "INSERT INTO agent_profile (agent_id, org_id, config) VALUES ($1, $2, '{\"toolIds\":[]}'::jsonb)",
      [id, orgId]
    );
    for (const roomKey of roomKeys) {
      await q.query(
        "INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id) VALUES ($1, 'agent', $2, 'agent', 'human', $3)",
        [rooms[roomKey], id, adminId]
      );
    }
  }

  // Herramientas habilitadas en la sala (el agente todavía no las tiene asignadas).
  const enableTool = async (roomKey: string, toolId: string, config: Record<string, unknown> = {}) => {
    await q.query(
      `INSERT INTO room_tool_setting (room_id, tool_id, enabled, requires_approval, config, updated_by_type, updated_by_id)
       VALUES ($1, $2, true, NULL, $3::jsonb, 'human', $4)
       ON CONFLICT (room_id, tool_id) DO UPDATE SET enabled = true, config = EXCLUDED.config`,
      [rooms[roomKey], toolId, JSON.stringify(config), adminId]
    );
  };
  // ISED: GitHub, Typeform y n8n habilitados en la sala; el agente no los tiene.
  await enableTool("ised", "github.read_tree", { mode: "live", allowedRepos: ["ised/web"] });
  await enableTool("ised", "github.commit_files", { mode: "live", allowedRepos: ["ised/web"] });
  await enableTool("ised", "typeform.read_responses");
  await enableTool("ised", "n8n.trigger_workflow");
  await enableTool("ised", "desk.find_tasks");
  // Consola Superadmin: GitHub en modo simulado y sin repo montado.
  await enableTool("consola", "github.read_tree", { mode: "mock" });
  await enableTool("consola", "local.read_tree", {});
  // Tecnología: GitHub en modo simulado.
  await enableTool("tecnologia", "github.read_tree", { mode: "mock" });
  // AI Factory / Tecnología tiene repo real: candidata para mover.
  await enableTool("tecnologia", "local.read_tree", { localRoot: "/srv/agora", repo: "ised/web" });

  // --- Bóveda: nombres y valores falsos (nunca el valor en el inventario) ---
  const secretValues: Array<[string, string, string]> = [
    ["github.token", "ghp_fixtureFakeToken1234567890abcdef", "Token de GitHub"],
    ["typeform.webhook", "fixture-typeform-webhook-secret", "Secreto de webhook Typeform"],
    ["n8n.credentials", "fixture-n8n-credentials-json", "Credencial n8n de marketing"],
    ["deploy.hook_url", "https://deploy.invalid/hook/fixture", "URL del hook de deploy"],
    ["ssh.private_key", "-----BEGIN OPENSSH PRIVATE KEY-----\nFIXTUREKEYNOUSAR\n-----END OPENSSH PRIVATE KEY-----", "Clave SSH general"],
    ["ssh.agora_read", "-----BEGIN OPENSSH PRIVATE KEY-----\nFIXTUREAGORAREAD\n-----END OPENSSH PRIVATE KEY-----", "Clave SSH de lectura de Ágora"],
    ["ssh.odoo_irg", "-----BEGIN OPENSSH PRIVATE KEY-----\nFIXTUREODOOIRG\n-----END OPENSSH PRIVATE KEY-----", "Clave SSH de iRG"],
    ["openai_ads.credentials", "sk-fixtureOpenAiAdsFakeKey1234567890", "API key de OpenAI Ads"]
  ];
  for (const [name, value, description] of secretValues) {
    await q.query(
      `INSERT INTO vault_secret (id, org_id, name, description, ciphertext, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, 'human', $6)`,
      [newId(), orgId, name, description, `fixture:${value}`, adminId]
    );
  }

  // --- Hosts SSH registrados ---
  await q.query(
    `INSERT INTO ssh_host (id, org_id, label, address, username, secret_name, known_hosts, created_by_type, created_by_id)
     VALUES ('agora', $1, 'Ágora', '10.0.0.10', 'ubuntu', 'ssh.agora_read', 'ssh-ed25519 AAAAfixture', 'human', $2)`,
    [orgId, adminId]
  );

  // --- Proyectos y tareas ---
  const project = async (roomKey: string, title: string, coordinatorId: string, status = "activo"): Promise<string> => {
    const id = newId();
    await q.query(
      `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
       VALUES ($1, $2, $3, $4, 'agent', $5, $6)`,
      [id, orgId, rooms[roomKey], title, coordinatorId, status]
    );
    return id;
  };
  const task = async (
    projectId: string, roomKey: string, title: string, status: string, ownerId: string,
    extra: { details?: string; blockKind?: string; blockReason?: string; tookAt?: string } = {}
  ): Promise<string> => {
    const id = newId();
    const stem = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${id.slice(0, 6)}`;
    await q.query(
      `INSERT INTO desk_task (id, project_id, room_id, title, stem, status, owner_type, owner_id, details, block_kind, block_reason, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'agent', $7, $8, $9, $10, ${extra.tookAt ? `$11::timestamptz` : "now() - interval '10 minutes'"})`,
      [id, projectId, rooms[roomKey], title, stem, status, ownerId, extra.details ?? "", extra.blockKind ?? null, extra.blockReason ?? "", ...(extra.tookAt ? [extra.tookAt] : [])]
    );
    return id;
  };
  const alert = async (input: {
    roomKey: string; kind: "missing_means" | "stuck" | "project_done"; taskId?: string; projectId?: string;
    agentId: string; title: string; reason: string; needed: string; means?: string; dedupeKey: string;
    createdAt?: string; severity?: "action" | "info";
  }): Promise<string> => {
    const id = newId();
    await q.query(
      `INSERT INTO alert (id, org_id, room_id, kind, severity, task_id, project_id, agent_id, title, reason, needed, means, dedupe_key, status, notified_at, created_at, fingerprint, occurrences, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'open', now(), coalesce($14::timestamptz, now()), $13, 1, now())`,
      [id, orgId, rooms[input.roomKey], input.kind, input.severity ?? "action", input.taskId ?? null, input.projectId ?? null,
        input.agentId, input.title, input.reason, input.needed, input.means ?? null, input.dedupeKey, input.createdAt ?? null]
    );
    return id;
  };

  // ISED: proyecto con tareas bloqueadas (SSH, GitHub, Typeform, n8n).
  const isedProject = await project("ised", "Sitio ISED", agents.tomas!);
  const isedSsh = await task(isedProject, "ised", "Leer el servidor de ISED", "bloqueado", agents.tomas!, {
    details: "Bloqueo: falta lectura SSH válida para ubuntu@13.36.157.245.\nPróximo paso: cargar la clave SSH de lectura.",
    blockKind: "missing_means", blockReason: "Falta lectura SSH válida para ubuntu@13.36.157.245."
  });
  const isedGithub = await task(isedProject, "ised", "Abrir PR con el arreglo de la portada", "bloqueado", agents.gonzalo!, {
    details: "Bloqueo: github.read_tree no está asignada a este agente.",
    blockKind: "missing_means", blockReason: "github.read_tree no está asignada a este agente."
  });
  const isedTypeform = await task(isedProject, "ised", "Exportar respuestas de admisión", "bloqueado", agents.nina!, {
    details: "Bloqueo: typeform.read_responses no está asignada a este agente.",
    blockKind: "missing_means", blockReason: "typeform.read_responses no está asignada a este agente."
  });
  const isedN8n = await task(isedProject, "ised", "Conectar el flujo de n8n", "bloqueado", agents.nina!, {
    details: "Bloqueo: n8n.trigger_workflow no está asignada a este agente.",
    blockKind: "missing_means", blockReason: "n8n.trigger_workflow no está asignada a este agente."
  });
  const isedWp = await task(isedProject, "ised", "Arreglar URL de WordPress", "en curso", agents.tomas!);
  // ISED: 5 faltan medios (una es wp-admin sin contraseña).
  await alert({ roomKey: "ised", kind: "missing_means", taskId: isedSsh, projectId: isedProject, agentId: agents.tomas!, title: "Leer el servidor de ISED", reason: "Falta lectura SSH válida para ubuntu@13.36.157.245.", needed: "Cargá una clave SSH de lectura válida para ubuntu@13.36.157.245.", means: "tool:ssh.read", dedupeKey: `missing_means:${isedSsh}`, createdAt: "2026-12-12T10:00:00Z" });
  await alert({ roomKey: "ised", kind: "missing_means", taskId: isedGithub, projectId: isedProject, agentId: agents.gonzalo!, title: "Abrir PR con el arreglo de la portada", reason: "GitHub no está asignado al agente (github.read_tree).", needed: "Dale github.read_tree a este agente.", means: "tool:github.read_tree", dedupeKey: `missing_means:${isedGithub}`, createdAt: "2026-12-13T10:00:00Z" });
  await alert({ roomKey: "ised", kind: "missing_means", taskId: isedTypeform, projectId: isedProject, agentId: agents.nina!, title: "Exportar respuestas de admisión", reason: "Typeform no está asignado al agente (typeform.read_responses).", needed: "Dale Typeform a este agente.", means: "tool:typeform.read_responses", dedupeKey: `missing_means:${isedTypeform}`, createdAt: "2026-12-14T10:00:00Z" });
  await alert({ roomKey: "ised", kind: "missing_means", taskId: isedN8n, projectId: isedProject, agentId: agents.nina!, title: "Conectar el flujo de n8n", reason: "n8n no está asignado al agente (n8n.trigger_workflow).", needed: "Dale n8n a este agente.", means: "tool:n8n.trigger_workflow", dedupeKey: `missing_means:${isedN8n}`, createdAt: "2026-12-15T10:00:00Z" });
  await alert({ roomKey: "ised", kind: "missing_means", projectId: isedProject, agentId: agents.nico!, title: "Acceso wp-admin de ISED", reason: "El público wp-admin (usuario soporteit) no tiene contraseña.", needed: "Cargá la contraseña de wp-admin.", dedupeKey: `missing_means:ised:wpadmin`, createdAt: "2026-12-16T10:00:00Z" });
  // ISED: 2 tareas atascadas.
  await alert({ roomKey: "ised", kind: "stuck", taskId: isedWp, projectId: isedProject, agentId: agents.tomas!, title: "Arreglar URL de WordPress", reason: "La tarea no avanza hace días.", needed: "Revisá la tarea: Reintentar o reasignar.", dedupeKey: `stuck:${isedWp}`, createdAt: "2026-12-17T10:00:00Z" });
  await alert({ roomKey: "ised", kind: "stuck", projectId: isedProject, agentId: agents.nico!, title: "Proyecto sin avance: Sitio ISED", reason: "El proyecto no tiene avances nuevos.", needed: "Revisá el proyecto.", dedupeKey: "stuck:project:ised", createdAt: "2026-12-18T10:00:00Z" });

  // Tecnología: Moodle (faltan host, usuario SSH y known_hosts) + 1 atascada.
  const tecProject = await project("tecnologia", "Moodle", agents.teo!);
  const moodle = await task(tecProject, "tecnologia", "Conectar Moodle por SSH", "bloqueado", agents.teo!, {
    details: "Bloqueo: faltan host o IP, usuario SSH y known_hosts.\nPróximo paso: cargar los datos del servidor.",
    blockKind: "missing_means", blockReason: "Faltan host o IP, usuario SSH y known_hosts."
  });
  await alert({ roomKey: "tecnologia", kind: "missing_means", taskId: moodle, projectId: tecProject, agentId: agents.teo!, title: "Conectar Moodle por SSH", reason: "Faltan host o IP, usuario SSH y known_hosts.", needed: "Cargá los datos SSH de Moodle.", means: "tool:ssh.read", dedupeKey: `missing_means:${moodle}`, createdAt: "2026-12-14T10:00:00Z" });
  await alert({ roomKey: "tecnologia", kind: "stuck", projectId: tecProject, agentId: agents.teo!, title: "Moodle: revisar backups", reason: "La tarea no avanza.", needed: "Revisá la tarea.", dedupeKey: "stuck:moodle:backup", createdAt: "2026-12-19T10:00:00Z" });

  // Ciberinteligencia: ssh_unconfigured ("Servidor: salud y disco").
  const ciberProject = await project("ciber", "Monitoreo de servidores", agents.sofia!);
  const ciberTask = await task(ciberProject, "ciber", "Servidor: salud y disco", "bloqueado", agents.sofia!, {
    details: "Bloqueo: ssh_unconfigured. La herramienta «Servidor: salud y disco» respondió ssh_unconfigured.",
    blockKind: "missing_means", blockReason: "ssh_unconfigured"
  });
  await alert({ roomKey: "ciber", kind: "missing_means", taskId: ciberTask, projectId: ciberProject, agentId: agents.sofia!, title: "Servidor: salud y disco", reason: "La herramienta respondió ssh_unconfigured.", needed: "Configurá el host SSH de la sala.", means: "tool:ssh.read", dedupeKey: `missing_means:${ciberTask}`, createdAt: "2026-12-15T10:00:00Z" });

  // Consola Superadmin: sin repo montado, GitHub simulado, tarea duplicada con ISED y "[Duplicada]", 22 tareas sin cerrar.
  const consolaProject = await project("consola", "Arreglo WordPress", agents.consola_bot!);
  const consolaDup = await task(consolaProject, "consola", "Arreglar URL de WordPress", "en curso", agents.consola_bot!, {
    details: "Bloqueo: la sala no tiene el repo montado (local.read_tree: forbidden) y las escrituras de GitHub están en modo simulado.",
    blockReason: "Sala sin repo montado y GitHub en modo simulado."
  });
  const consolaMarcada = await task(consolaProject, "consola", "[Duplicada] Arreglo de URL de WordPress", "bloqueado", agents.consola_bot!, {
    details: "Bloqueo: tarea marcada como duplicada.", blockKind: "missing_means", blockReason: "Tarea [Duplicada]."
  });
  for (let i = 1; i <= 20; i += 1) {
    await task(consolaProject, "consola", `Tarea pendiente ${i}`, "pendiente", agents.consola_bot!);
  }
  await alert({ roomKey: "consola", kind: "missing_means", taskId: consolaDup, projectId: consolaProject, agentId: agents.consola_bot!, title: "Arreglo WordPress sin repo", reason: "La sala no tiene el repo montado (local.read_tree: forbidden) y las escrituras de GitHub están en modo simulado.", needed: "Montá el repositorio en la sala o mové el trabajo.", means: "tool:local.read_tree", dedupeKey: `missing_means:${consolaDup}`, createdAt: "2026-12-20T10:00:00Z" });
  await alert({ roomKey: "consola", kind: "stuck", taskId: consolaMarcada, projectId: consolaProject, agentId: agents.consola_bot!, title: "[Duplicada] Arreglo de URL de WordPress", reason: "La tarea está marcada como [Duplicada].", needed: "Cerrá la tarea duplicada.", dedupeKey: `stuck:${consolaMarcada}`, createdAt: "2026-12-21T10:00:00Z" });
  await alert({ roomKey: "consola", kind: "stuck", projectId: consolaProject, agentId: agents.consola_bot!, title: "Proyecto sin avance: Arreglo WordPress", reason: "22 tareas sin cerrar.", needed: "Revisá el proyecto.", dedupeKey: "stuck:project:consola", createdAt: "2026-12-21T11:00:00Z" });

  // Soporte & Atención: 1 atascada.
  const soporteProject = await project("soporte", "Bandeja de soporte", agents.soporte_bot!);
  const soporteTask = await task(soporteProject, "soporte", "Responder reclamos viejos", "bloqueado", agents.soporte_bot!, {
    details: "Bloqueo: esperando una persona.", blockKind: "stuck", blockReason: "El agente no avanza."
  });
  await alert({ roomKey: "soporte", kind: "stuck", taskId: soporteTask, projectId: soporteProject, agentId: agents.soporte_bot!, title: "Responder reclamos viejos", reason: "La tarea no avanza.", needed: "Revisá la tarea.", dedupeKey: `stuck:${soporteTask}`, createdAt: "2026-12-18T10:00:00Z" });

  // iRG: tarea con ruta local .ppk; hay ssh.odoo_irg en la bóveda; espera salida de Seba y Nico bloqueado.
  const irgProject = await project("irg", "Migración Odoo iRG", agents.irg_bot!);
  const irgTask = await task(irgProject, "irg", "Conectar Odoo de iRG", "bloqueado", agents.irg_bot!, {
    details: "Bloqueo: la tarea usa C:\\Users\\Sebastian\\Downloads\\ssh-cazorla-odoo-ised.ppk (ruta local de Windows).\nNota: espera salida de Seba.",
    blockKind: "missing_means", blockReason: "Ruta local .ppk inútil para un agente en la nube."
  });
  await alert({ roomKey: "irg", kind: "stuck", taskId: irgTask, projectId: irgProject, agentId: agents.irg_bot!, title: "Conectar Odoo de iRG", reason: "La tarea cita C:\\Users\\Sebastian\\Downloads\\ssh-cazorla-odoo-ised.ppk.", needed: "Reemplazá la ruta local por la credencial de la bóveda.", dedupeKey: `stuck:${irgTask}`, createdAt: "2026-12-19T10:00:00Z" });

  // Nota: OpenAI Ads (openai_ads.credentials en la bóveda, conector sin herramienta) es un
  // caso de conector no implementado que el centinela pide a una persona cuando aparece.

  // Proyecto de prueba T-202 repetido 7 veces (11/12, 11:16 a 14:38).
  const t202 = await project("tecnologia", "T-202", agents.teo!, "listo");
  const t202Task = await task(t202, "tecnologia", "Prueba de humo", "listo", agents.teo!);
  const times = ["11:16", "11:40", "12:05", "12:31", "13:02", "13:28", "14:38"];
  for (let i = 0; i < times.length; i += 1) {
    await alert({
      roomKey: "tecnologia", kind: "project_done", projectId: t202, agentId: agents.teo!, title: "T-202",
      reason: `Quedaron listas 1 tarea:\n· ${t202Task ? "Prueba de humo" : ""}`,
      needed: "Revisá el resultado.", severity: "info", dedupeKey: `project_done:${t202}:${i}`, createdAt: `2026-12-11T${times[i]}:00Z`
    });
  }

  return { orgId, adminId, rooms, agents, secrets: secretValues.map(([name]) => name), projects: { t202, ised: isedProject } };
}

/** Borra el fixture creado (para pruebas que comparten base). */
export async function dropCentinelaFixture(q: Q, orgId: string): Promise<void> {
  await q.query("DELETE FROM organization WHERE id = $1", [orgId]);
}
