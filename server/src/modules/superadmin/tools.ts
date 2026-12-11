import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { serverRoot } from "../../lib/config.ts";
import { badRequest, forbidden } from "../../lib/errors.ts";
import { listTools, registerTool } from "../tools/registry.ts";
import { readOnHost, SSH_HOST_IDS } from "./ssh-hosts.ts";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(serverRoot, "..");

const FORBIDDEN_PATHS = /(^|[\\/])(\.env(\.|$)|\.git([\\/]|$)|server[\\/]\.data([\\/]|$)|.*\.pem$|.*\.key$)/i;

function safeRepoPath(relPath: string): string {
  const full = resolve(repoRoot, relPath);
  const rel = relative(repoRoot, full);
  if (!rel || rel.startsWith("..") || FORBIDDEN_PATHS.test(rel)) {
    throw forbidden(`Ruta prohibida por seguridad: ${relPath}`);
  }
  return full;
}

async function runCmd(cmd: string, args: string[], cwd = repoRoot, timeout = 30_000) {
  const { stdout, stderr } = await execFileAsync(cmd, args, { cwd, timeout, windowsHide: true });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function requireSuperadminRoom(ctx: { db: any; roomId: string }) {
  const [room] = await ctx.db.query("SELECT is_superadmin FROM room WHERE id = $1", [ctx.roomId]);
  if (!room?.is_superadmin) throw forbidden("Esta herramienta sólo puede ejecutarse en la Consola Superadmin.");
}

registerTool({
  id: "admin.system_overview",
  name: "Superadmin: resumen global del sistema",
  description: "Lista salas, agentes, herramientas habilitadas y nombres de secretos en bóveda (sin valores).",
  category: "superadmin",
  risk: "read",
  input: z.object({}),
  async handler(_input, ctx) {
    await requireSuperadminRoom(ctx);
    const [rooms, agents, secrets] = await Promise.all([
      ctx.db.query("SELECT id, name, kind, is_superadmin, archived_at FROM room WHERE org_id = $1 ORDER BY created_at DESC LIMIT 40", [ctx.actor.orgId]),
      ctx.db.query("SELECT id, slug, name, role, department FROM agent WHERE org_id = $1 ORDER BY name ASC", [ctx.actor.orgId]),
      ctx.db.query("SELECT DISTINCT name FROM vault_secret WHERE org_id = $1 ORDER BY name ASC", [ctx.actor.orgId])
    ]);
    return {
      data: { rooms, agents, secretNames: secrets },
      summary: `${rooms.length} sala(s), ${agents.length} agente(s), ${secrets.length} secreto(s) registrados (sólo nombres).`
    };
  }
});

registerTool({
  id: "admin.manage_agent",
  name: "Superadmin: configurar agente o herramienta en sala",
  description: "Actualiza model, toolIds o systemPrompt de un agente en cualquier sala, o habilita herramientas en una sala. Requiere aprobación.",
  category: "superadmin",
  risk: "write",
  input: z.object({
    targetRoomId: z.string().uuid(),
    agentId: z.string().uuid(),
    model: z.string().max(120).optional(),
    toolIds: z.array(z.string().max(100)).max(120).optional(),
    enableTools: z.array(z.string().max(100)).max(60).optional()
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const [existing] = await ctx.db.query(
      "SELECT config FROM room_agent_config WHERE agent_id = $1 AND room_id = $2",
      [input.agentId, input.targetRoomId]
    );
    const nextConfig = {
      ...((existing?.config as Record<string, unknown>) ?? {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.toolIds !== undefined ? { toolIds: input.toolIds } : {})
    };
    await ctx.db.query(
      `INSERT INTO room_agent_config (agent_id, room_id, config, updated_by_type, updated_by_id)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (agent_id, room_id) DO UPDATE SET config = EXCLUDED.config, updated_at = now()`,
      [input.agentId, input.targetRoomId, JSON.stringify(nextConfig), ctx.actor.principal.type, ctx.actor.principal.id]
    );
    for (const toolId of input.enableTools ?? []) {
      await ctx.db.query(
        `INSERT INTO room_tool_setting (room_id, tool_id, enabled, updated_by_type, updated_by_id)
         VALUES ($1, $2, true, $3, $4)
         ON CONFLICT (room_id, tool_id) DO UPDATE SET enabled = true, updated_at = now()`,
        [input.targetRoomId, toolId, ctx.actor.principal.type, ctx.actor.principal.id]
      );
    }
    return { data: { targetRoomId: input.targetRoomId, agentId: input.agentId, nextConfig }, summary: "Configuración del agente y herramientas actualizada." };
  }
});

registerTool({
  id: "admin.self_grant_tools",
  name: "Superadmin: autoasignarse herramientas",
  description: "Añade herramientas del catálogo a este Agente Maestro y las habilita en la Consola Superadmin. Requiere aprobación humana.",
  category: "superadmin",
  risk: "write",
  input: z.object({
    toolIds: z.array(z.string().trim().min(1).max(100)).min(1).max(40)
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const catalog = new Set(listTools().map((t) => t.id));
    const valid = input.toolIds.filter((id) => catalog.has(id));
    if (!valid.length) throw badRequest("unknown_tools", "Ninguna herramienta válida en el catálogo.");

    const [existing] = await ctx.db.query(
      "SELECT config FROM room_agent_config WHERE agent_id = $1 AND room_id = $2",
      [ctx.actor.principal.id, ctx.roomId]
    );
    const prevCfg = (existing?.config as Record<string, unknown>) ?? {};
    const prevTools = Array.isArray(prevCfg.toolIds)
      ? prevCfg.toolIds.map(String)
      : Array.isArray(ctx.agentConfig?.toolIds)
        ? ctx.agentConfig.toolIds.map(String)
        : [];
    const merged = [...new Set([...prevTools, ...valid])];
    const nextConfig = { ...prevCfg, toolIds: merged };

    await ctx.db.query(
      `INSERT INTO room_agent_config (agent_id, room_id, config, updated_by_type, updated_by_id)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (agent_id, room_id) DO UPDATE SET config = EXCLUDED.config, updated_at = now()`,
      [ctx.actor.principal.id, ctx.roomId, JSON.stringify(nextConfig), ctx.actor.principal.type, ctx.actor.principal.id]
    );
    for (const toolId of valid) {
      await ctx.db.query(
        `INSERT INTO room_tool_setting (room_id, tool_id, enabled, updated_by_type, updated_by_id)
         VALUES ($1, $2, true, $3, $4)
         ON CONFLICT (room_id, tool_id) DO UPDATE SET enabled = true, updated_at = now()`,
        [ctx.roomId, toolId, ctx.actor.principal.type, ctx.actor.principal.id]
      );
    }
    return {
      data: { granted: valid, totalTools: merged.length },
      summary: `Herramientas autoasignadas: ${valid.join(", ")}.`
    };
  }
});

registerTool({
  id: "admin.checkout_status",
  name: "Superadmin: estado Git del checkout del servidor",
  description: "Lee git status, ramas y últimos commits del checkout activo de Rooms en el servidor.",
  category: "superadmin",
  risk: "read",
  input: z.object({}),
  async handler(_input, ctx) {
    await requireSuperadminRoom(ctx);
    const [status, branches, log] = await Promise.all([
      runCmd("git", ["status", "-sb"]),
      runCmd("git", ["branch", "-a"]),
      runCmd("git", ["log", "-n", "12", "--oneline"])
    ]);
    return {
      data: { status: status.stdout, branches: branches.stdout, log: log.stdout },
      summary: `Checkout revisado (${status.stdout.split("\n")[0] ?? "git"}).`
    };
  }
});

registerTool({
  id: "admin.checkout_read",
  name: "Superadmin: leer archivo o diff del checkout",
  description: "Lee un archivo o su git diff en el checkout del servidor (bloqueando .env, .git, .data y claves).",
  category: "superadmin",
  risk: "read",
  input: z.object({
    path: z.string().trim().min(1).max(300),
    mode: z.enum(["file", "diff"]).default("file"),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100_000).default(40_000)
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const full = safeRepoPath(input.path);
    const raw = input.mode === "diff"
      ? (await runCmd("git", ["diff", "--", input.path])).stdout || "(sin cambios en git diff)"
      : await readFile(full, "utf8");
    const content = raw.slice(input.offset, input.offset + input.limit);
    return {
      data: { path: input.path, mode: input.mode, content, totalLength: raw.length, truncated: input.offset + input.limit < raw.length },
      summary: `${input.mode} de ${input.path} (${content.length}/${raw.length} chars).`
    };
  }
});

registerTool({
  id: "admin.checkout_write",
  name: "Superadmin: escribir archivo en el checkout",
  description: "Escribe un archivo en el checkout del servidor (bloqueando .env, .git, .data y claves). Requiere aprobación humana.",
  category: "superadmin",
  risk: "write",
  input: z.object({
    path: z.string().trim().min(1).max(300),
    content: z.string().max(400_000)
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const full = safeRepoPath(input.path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, input.content, "utf8");
    return { data: { path: input.path, bytes: Buffer.byteLength(input.content, "utf8") }, summary: `Archivo actualizado: ${input.path}.` };
  }
});

registerTool({
  id: "admin.checkout_git",
  name: "Superadmin: paso determinista de desarrollo/deploy",
  description: "Ejecuta un paso determinista en el checkout: typecheck, commit, pull_rebase, push, migrate o restart_service. Requiere aprobación humana.",
  category: "superadmin",
  risk: "write",
  input: z.object({
    action: z.enum(["typecheck", "commit", "pull_rebase", "push", "migrate", "restart_service"]),
    message: z.string().trim().max(200).optional()
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    switch (input.action) {
      case "typecheck": {
        const res = await runCmd("npm", ["--prefix", "server", "run", "typecheck"], repoRoot, 60_000);
        return { data: res, summary: "Typecheck completado." };
      }
      case "commit": {
        if (!input.message) throw badRequest("missing_message", "Indicá el mensaje de commit.");
        await runCmd("git", ["add", "-A"]);
        const res = await runCmd("git", ["commit", "-m", input.message]);
        return { data: res, summary: `Commit creado: ${input.message}` };
      }
      case "pull_rebase": {
        const res = await runCmd("git", ["pull", "--rebase", "origin", "main"]);
        return { data: res, summary: "Pull --rebase desde origin/main completado." };
      }
      case "push": {
        const res = await runCmd("git", ["push", "origin", "main"]);
        return { data: res, summary: "Push a origin/main completado." };
      }
      case "migrate": {
        const res = await runCmd("npm", ["--prefix", "server", "run", "migrate"], repoRoot, 60_000);
        return { data: res, summary: "Migraciones ejecutadas." };
      }
      case "restart_service": {
        const res = await runCmd("systemctl", ["restart", "agora"], repoRoot, 20_000);
        return { data: res, summary: "Servicio agora reiniciado." };
      }
    }
  }
});

function parseWpSecret(raw: string): { url: string; user: string; password: string } {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const url = String(obj.url ?? obj.baseUrl ?? "https://www.ised.es").replace(/\/+$/, "");
    const user = String(obj.user ?? obj.username ?? "");
    const password = String(obj.appPassword ?? obj.password ?? "");
    if (!user || !password) throw new Error("missing");
    return { url, user, password };
  } catch {
    throw badRequest("wp_invalid_secret", "El secreto de WordPress debe ser JSON con { url, user, appPassword }.");
  }
}

async function getWpCredentials(ctx: { secret(name: string): Promise<string | null> }) {
  const raw = (await ctx.secret("wordpress_ised")) ?? (await ctx.secret("wordpress.credentials"));
  if (!raw) throw badRequest("wp_unconfigured", "Falta el secreto wordpress_ised o wordpress.credentials en Bóveda.");
  return parseWpSecret(raw);
}

registerTool({
  id: "wp.read",
  name: "WordPress: leer ajustes o páginas",
  description: "Consulta la REST API de WordPress (settings, pages, posts) usando credenciales de Bóveda.",
  category: "wordpress",
  risk: "read",
  secrets: ["wordpress_ised", "wordpress.credentials"],
  input: z.object({
    endpoint: z.enum(["settings", "pages", "posts"]).default("settings"),
    perPage: z.number().int().min(1).max(50).default(20)
  }),
  async handler(input, ctx) {
    const wp = await getWpCredentials(ctx);
    const path = input.endpoint === "settings" ? "/wp-json/wp/v2/settings" : `/wp-json/wp/v2/${input.endpoint}?per_page=${input.perPage}`;
    const auth = Buffer.from(`${wp.user}:${wp.password}`).toString("base64");
    const res = await fetch(`${wp.url}${path}`, {
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw badRequest("wp_api_error", `WordPress devolvió ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    return { data, summary: `WordPress ${input.endpoint} consultado (${wp.url}).` };
  }
});

registerTool({
  id: "wp.update",
  name: "WordPress: actualizar ajuste o página",
  description: "Modifica ajustes de lectura o contenido de una página vía WordPress REST API. Requiere aprobación humana.",
  category: "wordpress",
  risk: "write",
  secrets: ["wordpress_ised", "wordpress.credentials"],
  input: z.object({
    target: z.enum(["settings", "page"]),
    pageId: z.number().int().positive().optional(),
    payload: z.record(z.string(), z.unknown())
  }),
  async handler(input, ctx) {
    const wp = await getWpCredentials(ctx);
    const path = input.target === "settings"
      ? "/wp-json/wp/v2/settings"
      : `/wp-json/wp/v2/pages/${input.pageId ?? (() => { throw badRequest("missing_page_id", "Indicá pageId."); })()}`;
    const auth = Buffer.from(`${wp.user}:${wp.password}`).toString("base64");
    const res = await fetch(`${wp.url}${path}`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(input.payload),
      signal: AbortSignal.timeout(10_000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw badRequest("wp_api_error", `WordPress devolvió ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
    return { data, summary: `WordPress ${input.target} actualizado en ${wp.url}.` };
  }
});

registerTool({
  id: "ssh.ised_read",
  name: "SSH: lectura en hosts registrados",
  description: `Ejecuta una lectura simple en un host del registro (${SSH_HOST_IDS.join(", ")}). El host, el usuario y la clave salen del registro: el input no los elige, no se prueban claves y la huella se verifica con StrictHostKeyChecking=yes. Sin encadenar ni redirigir.`,
  category: "superadmin",
  risk: "read",
  secrets: ["ssh.ised_agent", "ssh.agora_read"],
  input: z.object({
    host: z.string().trim().min(1).max(40),
    command: z.string().trim().min(2).max(600)
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const result = await readOnHost(ctx, input);
    return {
      data: result,
      summary: `${result.host} (${result.user}@${result.address}): código ${result.exitCode}. ${result.output.slice(0, 300).trim()}`
    };
  }
});

async function runRemoteSsh(
  ctx: { secret(name: string): Promise<string | null> },
  input: { host: string; user: string; command: string; secretName?: string }
) {
  const key =
    (input.secretName ? await ctx.secret(input.secretName) : null) ??
    (await ctx.secret("ssh.aws_ised")) ??
    (await ctx.secret("ssh.private_key")) ??
    (await ctx.secret("ssh.agora_read"));
  if (!key) throw badRequest("ssh_unconfigured", "Falta la clave SSH en Bóveda (ssh.aws_ised, ssh.private_key o ssh.agora_read).");

  const keyFile = join(tmpdir(), `rooms-ssh-${Date.now()}-${Math.random().toString(36).slice(2)}.pem`);
  await writeFile(keyFile, key.endsWith("\n") ? key : `${key}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(keyFile, 0o600).catch(() => {});
  try {
    return await runCmd("ssh", [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "StrictHostKeyChecking=accept-new",
      "-i", keyFile,
      `${input.user}@${input.host}`,
      input.command
    ], repoRoot, 25_000);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw badRequest("ssh_failed", `Error SSH en ${input.user}@${input.host}: ${detail.slice(0, 260)}`);
  } finally {
    await rm(keyFile, { force: true }).catch(() => {});
  }
}

const READ_ONLY_REMOTE = /^(curl\b|cat\b|head\b|tail\b|ls\b|grep\b|find\b|wp\s+(option|post|plugin|theme|core)\s+(get|list|version)\b|nginx\s+-T|apache2ctl\s+-S|systemctl\s+status)/;

registerTool({
  id: "admin.remote_read",
  name: "Superadmin: lectura por SSH en servidor remoto",
  description: "Ejecuta comandos de sólo lectura (curl -I, cat, ls, wp option/post get/list, nginx -T) en un servidor SSH usando la clave de Bóveda.",
  category: "superadmin",
  risk: "read",
  secrets: ["ssh.aws_ised", "ssh.private_key", "ssh.agora_read"],
  input: z.object({
    host: z.string().trim().min(3).max(120),
    user: z.string().trim().min(1).max(60).default("ubuntu"),
    command: z.string().trim().min(2).max(600),
    secretName: z.enum(["ssh.aws_ised", "ssh.private_key", "ssh.agora_read"]).optional()
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    if (!READ_ONLY_REMOTE.test(input.command) || /[;&|`$<>]/.test(input.command)) {
      throw forbidden("Sólo se permiten comandos simples de lectura sin encadenamiento.");
    }
    const res = await runRemoteSsh(ctx, input);
    return { data: res, summary: `Lectura SSH en ${input.user}@${input.host} completada.` };
  }
});

registerTool({
  id: "admin.remote_exec",
  name: "Superadmin: ejecutar comando SSH en servidor remoto",
  description: "Ejecuta un comando administrativo en un servidor remoto por SSH. Requiere aprobación humana.",
  category: "superadmin",
  risk: "write",
  secrets: ["ssh.aws_ised", "ssh.private_key", "ssh.agora_read"],
  input: z.object({
    host: z.string().trim().min(3).max(120),
    user: z.string().trim().min(1).max(60).default("ubuntu"),
    command: z.string().trim().min(2).max(1000),
    secretName: z.enum(["ssh.aws_ised", "ssh.private_key", "ssh.agora_read"]).optional()
  }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const res = await runRemoteSsh(ctx, input);
    return { data: res, summary: `Comando SSH ejecutado en ${input.user}@${input.host}.` };
  }
});

registerTool({
  id: "admin.room_dispatch",
  name: "Superadmin: publicar y crear tareas en cualquier sala",
  description: "Publica un mensaje o crea proyectos y tareas en la mesa de trabajo de cualquier sala de la organización. Requiere aprobación humana explícita.",
  category: "superadmin",
  risk: "write",
  defaultEnabled: true,
  defaultRequiresApproval: true,
  input: z.object({
    roomSlug: z.string().trim().min(1).max(120),
    message: z.string().trim().max(8000).optional(),
    projectTitle: z.string().trim().min(2).max(200).optional(),
    tasks: z.array(z.object({
      title: z.string().trim().min(3).max(220),
      ownerName: z.string().trim().min(1).max(120).optional()
    })).max(20).optional()
  }),
  async handler(input, ctx) {
    // Escribe en salas ajenas: la Consola Superadmin es la única puerta válida.
    await requireSuperadminRoom(ctx);
    const [targetRoom] = await ctx.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM room
        WHERE org_id = $1
          AND (id::text = $2 OR lower(slug) = lower($2) OR lower(name) = lower($2)
            OR replace(replace(lower(slug), '-', ''), '_', '') = replace(replace(lower($2), '-', ''), '_', '')
            OR replace(lower(name), ' ', '') = replace(replace(lower($2), '-', ''), ' ', ''))
        LIMIT 1`,
      [ctx.actor.orgId, input.roomSlug]
    );
    if (!targetRoom) {
      return { data: { ok: false }, summary: `No se encontró la sala «${input.roomSlug}».` };
    }
    const [humanOwner] = await ctx.db.query<{ principal_id: string }>(
      "SELECT principal_id FROM room_membership WHERE room_id = $1 AND principal_type = 'human' ORDER BY (role = 'owner') DESC LIMIT 1",
      [targetRoom.id]
    );
    const dispatchActor = humanOwner
      ? { orgId: ctx.actor.orgId, principal: { type: "human" as const, id: humanOwner.principal_id } }
      : ctx.actor;
    const { addDeskTask, activeProject, editDeskTask, taskStem } = await import("../desk/ownership.ts");
    const { enqueueInbox } = await import("../always-on/service.ts");
    let posted = false;
    if (input.message) {
      const messages = await import("../messages/service.ts");
      await messages.postMessage(ctx.db, dispatchActor, targetRoom.id, {
        text: input.message,
        idempotencyKey: `sa-dispatch:${ctx.idempotencyKey}`
      });
      posted = true;
    }
    const createdTasks: string[] = [];
    if (input.tasks?.length) {
      let projectId = (await activeProject(ctx.db, targetRoom.id))?.id;
      if (input.projectTitle) {
        const [proj] = await ctx.db.query<{ id: string }>(
          "SELECT id FROM desk_project WHERE room_id = $1 AND lower(title) = lower($2) LIMIT 1",
          [targetRoom.id, input.projectTitle]
        );
        if (proj) {
          projectId = proj.id;
        } else {
          const { newId } = await import("../../lib/ids.ts");
          const pid = newId();
          await ctx.db.query(
            `INSERT INTO desk_project (id, org_id, room_id, title, coordinator_type, coordinator_id, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'activo')`,
            [pid, ctx.actor.orgId, targetRoom.id, input.projectTitle, dispatchActor.principal.type, dispatchActor.principal.id]
          );
          projectId = pid;
        }
      }
      if (projectId) {
        for (const item of input.tasks) {
          await addDeskTask(ctx.db, dispatchActor, targetRoom.id, projectId, item.title);
          const [task] = await ctx.db.query<{ id: string }>(
            "SELECT id FROM desk_task WHERE project_id = $1 AND stem = $2 LIMIT 1",
            [projectId, taskStem(item.title)]
          );
          if (task && item.ownerName) {
            const [owner] = await ctx.db.query<{ id: string }>(
              `SELECT a.id FROM agent a
                 JOIN room_membership m ON m.principal_id = a.id AND m.principal_type = 'agent'
                WHERE m.room_id = $1 AND a.archived_at IS NULL AND lower(a.name) = lower($2)
                LIMIT 1`,
              [targetRoom.id, item.ownerName]
            );
            if (owner) {
              await editDeskTask(ctx.db, dispatchActor, targetRoom.id, task.id, { owner: { type: "agent", id: owner.id } });
              await enqueueInbox(ctx.db, dispatchActor, targetRoom.id, owner.id, {
                source: "message",
                summary: "Tu tarea",
                detail: `Nueva tarea asignada desde Superadmin: «${item.title}». Actuá directo sin pedir confirmación.`,
                idempotencyKey: `sa-task:${task.id}`
              });
            }
          }
          if (task) createdTasks.push(task.id);
        }
      }
    }
    return {
      data: { ok: true, room: targetRoom.name, posted, tasksCreated: createdTasks.length },
      summary: `Despachado en ${targetRoom.name}: ${posted ? "mensaje publicado" : "sin mensaje"}, ${createdTasks.length} tarea(s) en mesa.`
    };
  }
});
