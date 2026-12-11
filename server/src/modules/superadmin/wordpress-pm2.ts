import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import { requireHumanApproval } from "../../packs/ai-factory/mode.ts";
import { registerTool } from "../tools/registry.ts";
import { sshRun, type SshRunContext } from "./ssh-hosts.ts";
import { requireSuperadminRoom } from "./tools.ts";

/**
 * WordPress de ISED y PM2, sobre el registro de hosts y la verificación de
 * huella de ssh-hosts.ts. Los comandos los arma el código: el modelo elige un
 * verbo de una lista blanca o un proceso de la lista real, nunca un comando.
 */

const HOST = "ised-wp";
const WP_PATH = "/var/www/vhosts/ised.es/httpdocs";
const WP_CLI = `sudo -n /opt/plesk/php/8.3/bin/php /usr/local/bin/wp --path=${WP_PATH} --allow-root`;
const MU_PLUGINS = ["ised-course-search-header.php", "ised-openai-ads-privacy.php"] as const;
const WRONG_INSTALL = /(?:php|wp|sudo): (?:command )?not found|No such file or directory|This does not seem to be a WordPress installation/i;

const SHELL_TOKENS = /[;&|`$<>(){}\\]/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const PROCESS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const WP_CLI_HELP =
  "Permitidos: cache flush, rewrite flush, plugin activate|deactivate <plugin>, theme activate <tema>, cron event run <hook> y transient delete <clave>.";

const WP_CLI_DENIED: ReadonlyArray<{ match: RegExp; reason: string }> = [
  { match: /^eval(?:-file)?\b/, reason: "ejecuta PHP arbitrario en el sitio" },
  { match: /^db\b/, reason: "usa SQL directo o exporta la base; eso va por una tool de respaldo (PR-5), no por WP-CLI" },
  { match: /^(?:plugin|theme) (?:install|update|delete)\b/, reason: "instala, actualiza o borra código de terceros" },
  { match: /^core (?:update|download|install)\b/, reason: "actualiza el core; se hace a mano y con respaldo" },
  { match: /^option update\b/, reason: "puede romper siteurl o home; usá wp.update por REST o hacelo a mano" },
  { match: /^user (?:create|delete|update|set-role|reset-password)\b/, reason: "cambia cuentas o contraseñas" }
];

function notAllowed(text: string, reason?: string): never {
  throw badRequest(
    "wp_command_not_allowed",
    `«${text}» no está permitido en wordpress.wp_cli${reason ? `: ${reason}` : ""}. ${WP_CLI_HELP}`
  );
}

/** Traduce el comando de la persona a tokens de WP-CLI, o lo rechaza con el motivo. */
export function wpWriteCommand(raw: string): string[] {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) notAllowed(raw.trim() || "(vacío)");
  const text = tokens.join(" ");
  for (const token of tokens) {
    if (SHELL_TOKENS.test(token)) notAllowed(text, "tiene caracteres de shell (encadenar, redirigir o sustituir)");
    if (token.startsWith("-")) notAllowed(text, "no se aceptan flags");
  }
  for (const rule of WP_CLI_DENIED) {
    if (rule.match.test(text)) notAllowed(text, rule.reason);
  }

  const [group, action, ...rest] = tokens as [string, string?, ...string[]];
  const pair = `${group} ${action ?? ""}`.trim();

  if (pair === "cache flush" || pair === "rewrite flush") {
    if (rest.length) notAllowed(text, `${pair} no lleva argumentos`);
    return [group, action!];
  }
  if (pair === "plugin activate" || pair === "plugin deactivate") {
    if (rest.length !== 1 || !SLUG.test(rest[0]!)) notAllowed(text, "indicá un solo plugin, sin barras ni espacios");
    return [group, action!, rest[0]!];
  }
  if (pair === "theme activate") {
    if (rest.length !== 1 || !SLUG.test(rest[0]!)) notAllowed(text, "indicá un solo tema, sin barras ni espacios");
    return [group, action!, rest[0]!];
  }

  if (pair === "cron event") {
    if (rest.length !== 2 || rest[0] !== "run" || !SLUG.test(rest[1]!)) {
      notAllowed(text, "el único uso es cron event run <hook>");
    }
    return ["cron", "event", "run", rest[1]!];
  }
  if (pair === "transient delete") {
    if (rest.length !== 1 || !SLUG.test(rest[0]!)) notAllowed(text, "indicá una sola clave");
    return ["transient", "delete", rest[0]!];
  }

  notAllowed(text);
}

async function runWp(ctx: SshRunContext, args: string[]): Promise<{ exitCode: number; output: string }> {
  const result = await sshRun(ctx, { host: HOST, command: `${WP_CLI} ${args.join(" ")}` });
  if (result.exitCode !== 0) {
    if (WRONG_INSTALL.test(result.output)) {
      throw badRequest(
        "wp_not_found",
        `WP-CLI no respondió en ${HOST}. Revisá que ${WP_PATH} sea una instalación de WordPress y que agentised tenga el sudo de wp. Salida: ${result.output.slice(-200).trim() || "sin salida"}.`
      );
    }
    throw badRequest("wp_failed", `WP-CLI devolvió ${result.exitCode} en ${HOST}: ${result.output.slice(-300).trim() || "sin salida"}.`);
  }
  return result;
}

/** WP-CLI y PM2 escriben avisos alrededor del JSON: se prueban los cortes hasta uno válido. */
function jsonArrayFrom(raw: string): unknown[] | null {
  const starts: number[] = [];
  for (let at = raw.indexOf("["); at >= 0; at = raw.indexOf("[", at + 1)) starts.push(at);
  const end = raw.lastIndexOf("]");
  for (let i = starts.length - 1; i >= 0; i--) {
    const start = starts[i]!;
    const cuts = end > start ? [raw.slice(start, end + 1), raw.slice(start)] : [raw.slice(start)];
    for (const cut of cuts) {
      try {
        const parsed = JSON.parse(cut);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // Siguiente corte.
      }
    }
  }
  return null;
}

function jsonRows(raw: string, what: string): Array<Record<string, unknown>> {
  const parsed = jsonArrayFrom(raw);
  if (!parsed) {
    throw badRequest("wp_failed", `WP-CLI no devolvió la lista de ${what} como JSON: ${raw.slice(0, 200).trim() || "sin salida"}.`);
  }
  return parsed.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function versionOf(row: Record<string, unknown>): string {
  return text(row.version);
}

function updateOf(row: Record<string, unknown>): { update: string; updateVersion: string | null } {
  const update = text(row.update) || "none";
  const next = text(row.update_version);
  return { update, updateVersion: next || null };
}

registerTool({
  id: "wordpress.wp_info",
  name: "WordPress: estado de la instalación",
  description:
    "Lee por SSH y WP-CLI la versión del core, los plugins con su estado y actualización disponible, los temas y los mu-plugins esperados. " +
    "Devuelve datos, no la salida cruda de la consola.",
  category: "wordpress",
  risk: "read",
  secrets: ["ssh.ised_agent"],
  input: z.object({}),
  async handler(_input, ctx) {
    await requireSuperadminRoom(ctx);
    const [core, pluginsRaw, themesRaw] = await Promise.all([
      runWp(ctx, ["core", "version"]),
      runWp(ctx, ["plugin", "list", "--format=json"]),
      runWp(ctx, ["theme", "list", "--format=json"])
    ]);

    const plugins = jsonRows(pluginsRaw.output, "plugins").map((row) => ({
      name: text(row.name),
      status: text(row.status),
      version: versionOf(row),
      ...updateOf(row)
    }));
    const themes = jsonRows(themesRaw.output, "temas").map((row) => ({
      name: text(row.name),
      status: text(row.status),
      version: versionOf(row),
      ...updateOf(row)
    }));
    // Los mu-plugins salen de WP-CLI: agentised no puede leer wp-content/mu-plugins, así que `ls` no sirve.
    const mustUse = new Set(
      plugins.filter((plugin) => plugin.status === "must-use").map((plugin) => `${plugin.name}.php`)
    );
    const present = MU_PLUGINS.filter((file) => mustUse.has(file));
    const missing = MU_PLUGINS.filter((file) => !mustUse.has(file));
    const withUpdate = plugins.filter((plugin) => plugin.update === "available").length;
    const coreVersion = core.output.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";

    return {
      data: {
        host: HOST,
        core: { version: coreVersion },
        plugins,
        themes,
        muPlugins: { expected: [...MU_PLUGINS], present, missing }
      },
      summary: `WordPress ${coreVersion}: ${plugins.length} plugin(s)${withUpdate ? `, ${withUpdate} con actualización` : ""}, ${themes.length} tema(s), ${missing.length ? `${missing.length} mu-plugin(s) faltante(s)` : "mu-plugins completos"}.`
    };
  }
});

registerTool({
  id: "wordpress.wp_cli",
  name: "WordPress: ejecutar WP-CLI acotado",
  description:
    "Ejecuta un verbo de WP-CLI de una lista blanca en el WordPress de ISED. Siempre requiere la aprobación de una persona. " +
    WP_CLI_DESCRIPTION(),
  category: "wordpress",
  risk: "write",
  defaultRequiresApproval: true,
  secrets: ["ssh.ised_agent"],
  input: z.object({ command: z.string().trim().min(2).max(300) }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const args = wpWriteCommand(input.command);
    const { approvedBy } = await requireHumanApproval(ctx, "Un cambio por WP-CLI en el WordPress de ISED");
    const result = await runWp(ctx, args);
    return {
      data: { command: args.join(" "), exitCode: result.exitCode, approvedBy },
      summary: `WP-CLI ${args.join(" ")}: código ${result.exitCode}. ${result.output.trim().slice(0, 200)}`
    };
  }
});

function WP_CLI_DESCRIPTION(): string {
  return `No acepta eval, db, --exec ni nada que instale o actualice. ${WP_CLI_HELP}`;
}

interface Pm2Process {
  name: string;
  status: string;
  restarts: number;
  memoryMb: number;
  uptimeSeconds: number;
}

function pm2Processes(raw: string): Pm2Process[] {
  const parsed = jsonArrayFrom(raw);
  if (!parsed) {
    throw badRequest("pm2_failed", `PM2 no devolvió la lista de procesos: ${raw.slice(0, 200).trim() || "sin salida"}.`);
  }
  const now = Date.now();
  return parsed.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as { name?: unknown; pm2_env?: Record<string, unknown>; monit?: Record<string, unknown> };
    const env = row.pm2_env ?? {};
    const started = Number(env.pm_uptime ?? 0);
    return [{
      name: text(row.name),
      status: text(env.status) || "unknown",
      restarts: Number(env.restart_time ?? 0),
      memoryMb: Math.round((Number(row.monit?.memory ?? 0) / 1024 / 1024) * 10) / 10,
      uptimeSeconds: started > 0 ? Math.max(0, Math.round((now - started) / 1000)) : 0
    }];
  });
}

async function pm2List(ctx: SshRunContext): Promise<Pm2Process[]> {
  const result = await sshRun(ctx, { host: HOST, command: "pm2 jlist" });
  if (result.exitCode !== 0) {
    throw badRequest("pm2_failed", `PM2 no respondió en ${HOST}: ${result.output.slice(-300).trim() || `código ${result.exitCode}`}.`);
  }
  return pm2Processes(result.output);
}

registerTool({
  id: "pm2.status",
  name: "PM2: estado de los procesos",
  description: "Lista los procesos de PM2 del servidor de ISED con nombre, estado, reinicios, memoria y uptime.",
  category: "ops",
  risk: "read",
  secrets: ["ssh.ised_agent"],
  input: z.object({}),
  async handler(_input, ctx) {
    await requireSuperadminRoom(ctx);
    const processes = await pm2List(ctx);
    const down = processes.filter((process) => process.status !== "online").length;
    return {
      data: { host: HOST, processes },
      summary: processes.length
        ? `PM2 en ${HOST}: ${processes.length} proceso(s)${down ? `, ${down} sin estar online` : ", todos online"}.`
        : `PM2 en ${HOST} no tiene procesos con el usuario agentised.`
    };
  }
});

registerTool({
  id: "pm2.restart",
  name: "PM2: reiniciar un proceso",
  description: "Reinicia un proceso de PM2 por nombre, sólo si está en la lista real de procesos. Siempre requiere la aprobación de una persona.",
  category: "ops",
  risk: "write",
  defaultRequiresApproval: true,
  secrets: ["ssh.ised_agent"],
  input: z.object({ name: z.string().trim().min(1).max(80) }),
  async handler(input, ctx) {
    await requireSuperadminRoom(ctx);
    const name = input.name.trim();
    if (!PROCESS_NAME.test(name)) {
      throw badRequest("pm2_process_unknown", `«${name}» no es un nombre de proceso válido en ${HOST}.`);
    }
    const processes = await pm2List(ctx);
    const target = processes.find((process) => process.name === name);
    if (!target) {
      throw badRequest(
        "pm2_process_unknown",
        `No existe el proceso «${name}» en PM2 de ${HOST}. Procesos: ${processes.map((process) => process.name).join(", ") || "ninguno"}.`
      );
    }
    const { approvedBy } = await requireHumanApproval(ctx, "Reiniciar un proceso de PM2");
    const result = await sshRun(ctx, { host: HOST, command: `pm2 restart ${name}` });
    if (result.exitCode !== 0) {
      throw badRequest("pm2_failed", `PM2 no pudo reiniciar «${name}»: ${result.output.slice(-300).trim() || `código ${result.exitCode}`}.`);
    }
    return {
      data: { host: HOST, name, status: target.status, restartsBefore: target.restarts, approvedBy, exitCode: result.exitCode },
      summary: `Reinicié «${name}» en ${HOST} (antes: ${target.status}, ${target.restarts} reinicio(s)).`
    };
  }
});
