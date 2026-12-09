import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { serverRoot } from "../../lib/config.ts";
import { badRequest, forbidden } from "../../lib/errors.ts";
import { listTools, registerTool } from "../tools/registry.ts";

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

async function requireSuperadminRoom(ctx: { db: any; roomId: string }) {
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
    const prevTools = Array.isArray(prevCfg.toolIds) ? prevCfg.toolIds.map(String) : (ctx.agentConfig?.toolIds ?? []);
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
