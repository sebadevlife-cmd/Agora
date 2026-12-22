import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Queryable } from "../../lib/db.ts";
import { AppError, badRequest } from "../../lib/errors.ts";

/**
 * Registro de hosts SSH de la Consola Superadmin.
 *
 * El host, el usuario y la credencial salen de acá: la tool sólo recibe el
 * identificador del registro. Así no se prueban claves a ciegas y no se puede
 * apuntar a un host que no esté en la lista. La huella se verifica siempre con
 * StrictHostKeyChecking=yes contra el known_hosts del servidor.
 */

export const SSH_HOSTS = {
  "ised-wp": {
    address: "13.36.157.245",
    user: "agentised",
    secret: "ssh.ised_agent",
    port: 22,
    label: "WordPress de ISED"
  },
  "agora-prod": {
    address: "116.203.134.115",
    user: "root",
    secret: "ssh.agora_read",
    port: 22,
    label: "Producción de Rooms"
  },
  "hetzner-agentitos": {
    address: "159.69.44.204",
    user: "agentitos",
    secret: "ssh.ised_agent",
    port: 22,
    label: "Hetzner de agentitos"
  }
} as const;

export type SshHostId = keyof typeof SSH_HOSTS;
export type SshHost = (typeof SSH_HOSTS)[SshHostId] & { id: SshHostId };

export const SSH_HOST_IDS = Object.keys(SSH_HOSTS) as SshHostId[];

export function isSshHostId(value: string): value is SshHostId {
  return Object.prototype.hasOwnProperty.call(SSH_HOSTS, value);
}

/** Traduce el identificador del registro. Nunca devuelve un host inventado. */
export function sshHost(id: string): SshHost {
  if (!isSshHostId(id)) {
    throw badRequest(
      "ssh_host_unknown",
      `El host «${id}» no está en el registro. Usá uno de: ${SSH_HOST_IDS.join(", ")}.`
    );
  }
  return { ...SSH_HOSTS[id], id };
}

/** Encadenar, redirigir, sustituir o pasar a segundo plano deja de ser una lectura. */
const NO_CHAINING = /[;&|`$<>(){}\r\n\\]/;

const READ_ONLY_COMMANDS: readonly RegExp[] = [
  /^(?:df|free|uptime|whoami|date|hostname|uname|cat|head|tail|ls|grep|du|ps)\b/,
  /^systemctl\s+(?:status|is-active|is-enabled)\b/,
  /^pm2\s+(?:list|status|describe|logs|jlist|show|prettylist)\b/,
  /^wp\s+(?:--\S+\s+)*(?:option|post|plugin|theme|core|user)\s+(?:get|list|version|info|status)\b/,
  /^sudo\s+-n\s+\/opt\/plesk\/php\/[\d.]+\/bin\/php\s+\/usr\/local\/bin\/wp\s+(?:--\S+\s+)*(?:option|post|plugin|theme|core|user)\s+(?:get|list|version|info|status)\b/,
  /^sudo\s+-n\s+php\s+\/usr\/local\/bin\/wp\s+(?:--\S+\s+)*(?:option|post|plugin|theme|core|user)\s+(?:get|list|version|info|status)\b/,
  /^nginx\s+-T$/,
  /^apache2ctl\s+-S$/,
  /^docker\s+(?:ps|images|logs|version|info|stats)\b/,
  /^docker(?:-compose|\s+compose)\s+(?:ps|logs|version)\b/,
  /^docker(?:-compose|\s+compose)\s+-f\s+\/root\/odoo12\/docker-compose\.yml\s+(?:ps|logs)\b/,
  /^journalctl\s+-u\s+[\w.@-]+\s+-n\s+\d{1,5}(?:\s+--no-pager)?$/,
  /^journalctl\s+-n\s+\d{1,5}\s+-u\s+[\w.@-]+(?:\s+--no-pager)?$/
];

/** Archivos y rutas que no se leen por SSH aunque el comando esté en la lista. */
const SENSITIVE_PATHS: readonly RegExp[] = [
  /(^|[^a-z0-9-])\.ssh([/\s'"]|$)/i,
  /(^|[\s/'"=])(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.pub)?($|[\s'";/])/i,
  /(^|[\s/'"=])(?:etc\/(?:shadow|gshadow|sudoers(?:\.d)?)|etc\/ssl\/private|root\/\.(?:my\.cnf|pgpass|bash_history|mysql_history|psql_history)|proc\/[^\s'"]+\/environ)(?=$|[\s'";/])/i,
  /(^|[\s/'"=])\.env(?:$|[\s.'"]|\.)/i,
  /(^|[\s/'"=])(?:\.pgpass|\.netrc|\.my\.cnf|\.bash_history|\.mysql_history|\.psql_history|htpasswd|credentials(?:\.(?:json|ini|ya?ml|txt))?)($|[\s'";/])/i,
  /\.(?:pem|key|ppk|p12|pfx|jks|keystore)($|[\s'";])/i
];

/** Directorios que no se recorren en forma recursiva ni con comodines: pueden tener claves o secretos adentro. */
const SENSITIVE_DIRS = [
  "/", "/etc", "/root", "/home", "/proc", "/sys", "/var/lib", "/var/backups",
  "/var/www", "/srv", "/usr/local/etc", "/run/secrets", "/opt"
];

/** True si la ruta es relativa o cae dentro de un directorio sensible. */
function isSensitivePath(raw: string): boolean {
  const path = raw.replace(/^['"]+|['"]+$/g, "");
  if (!path) return true;
  if (!path.startsWith("/")) return true;
  const normalized = path.replace(/\/+/g, "/").replace(/\/\.(?=\/|$)/g, "").replace(/\/$/, "") || "/";
  return SENSITIVE_DIRS.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`));
}

/** `grep -r`/`ls -R` recorren directorios enteros y los comodines leen varios archivos: no pueden tocar rutas sensibles. */
function assertNoSensitiveTraversal(clean: string): void {
  const tokens = clean.split(" ");
  const isGrep = /^grep\b/.test(clean);
  const recursive = isGrep
    ? tokens.some((token) => /^--(?:recursive|dereference-recursive)$/.test(token) || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(token))
    : /^(?:ls|du)\b/.test(clean) && tokens.some((token) => /^-[a-zA-Z]*R[a-zA-Z]*$/.test(token));
  const wildcardOnSensitiveDir = tokens.some((token) => {
    const path = token.replace(/^['"]+|['"]+$/g, "");
    if (!/[*?]/.test(path)) return false;
    const prefix = path.replace(/[*?].*$/, "");
    return prefix.startsWith("/") && isSensitivePath(prefix);
  });
  if (!recursive && !wildcardOnSensitiveDir) return;
  let paths: string[];
  if (isGrep && recursive) {
    // El primer argumento que no es opción es el patrón; los siguientes son rutas.
    paths = [];
    let patternSeen = false;
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token === "-e" || token === "--regexp") {
        patternSeen = true;
        i += 1;
        continue;
      }
      if (token.startsWith("-") && token !== "-") continue;
      if (!patternSeen) {
        patternSeen = true;
        continue;
      }
      paths.push(token);
    }
    if (!paths.length) paths.push(".");
  } else {
    paths = tokens.slice(1).filter((token) => !token.startsWith("-"));
  }
  if (paths.length === 0 || paths.some(isSensitivePath)) {
    throw badRequest(
      "ssh_path_not_allowed",
      "No se puede recorrer en forma recursiva ni con comodines /etc, /root, /home, /proc, /sys, /var/lib ni otros directorios sensibles, ni usar rutas relativas. Usá una ruta absoluta concreta."
    );
  }
}

/** `-f` o `--follow` dejan la sesión esperando para siempre. En docker compose, `-f` antes de `logs` es el archivo. */
function hasFollowFlag(clean: string): boolean {
  const tokens = clean.split(" ");
  const from = tokens[0] === "tail" ? 0 : tokens.indexOf("logs") + 1;
  return tokens.slice(from > 0 ? from : 0).some((token) =>
    /^-(?:[a-zA-Z]*[fF][a-zA-Z]*)$/.test(token) || /^--follow(?:=\S+)?$/.test(token));
}

/** Comandos que pueden quedar colgados aunque sean de lectura. */
function assertNoHang(clean: string): void {
  const isLogs = /^(?:docker\s+logs|docker-compose\s+logs|pm2\s+logs|tail)\b/.test(clean)
    || /^docker\s+compose\b.*\blogs\b/.test(clean);
  if (isLogs && hasFollowFlag(clean)) {
    throw badRequest(
      "ssh_command_not_allowed",
      "El comando con -f o --follow queda esperando para siempre. Sacá esa opción y usá --tail 100 o -n 100."
    );
  }
  if (/^docker\s+stats\b/.test(clean) && !/\s--no-stream\b/.test(clean)) {
    throw badRequest(
      "ssh_command_not_allowed",
      "docker stats sin --no-stream queda actualizando para siempre. Agregá --no-stream."
    );
  }
  if (/^pm2\s+logs\b/.test(clean) && !/\s--nostream\b/.test(clean)) {
    throw badRequest(
      "ssh_command_not_allowed",
      "pm2 logs sin --nostream queda esperando para siempre. Agregá --nostream."
    );
  }
}

/** Oculta claves privadas, contraseñas y tokens en la salida antes de devolverla. */
export function redactSshSecrets(output: string): string {
  return output
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[clave privada oculta]")
    .replace(
      /((?:[A-Za-z0-9]+[_-])*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|passphrase)["']?\s*[:=]\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;]{3,}))/gi,
      (_match, prefix: string, doubleQuoted?: string, singleQuoted?: string) =>
        doubleQuoted !== undefined
          ? `${prefix}"[oculto]"`
          : singleQuoted !== undefined
            ? `${prefix}'[oculto]'`
            : `${prefix}[oculto]`
    )
    .replace(/\b(Authorization\s*:\s*Bearer\s+)\S+/gi, "$1[oculto]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@]+)(@)/gi, "$1[oculto]$3");
}

/** Mismo criterio que admin.remote_read: lectura simple, sin encadenamiento. */
export function assertReadOnlyCommand(command: string): string {
  const clean = command.trim().replace(/\s+/g, " ");
  if (!clean) {
    throw badRequest("ssh_command_not_allowed", "Indicá un comando de lectura.");
  }
  if (NO_CHAINING.test(clean)) {
    throw badRequest("ssh_command_not_allowed", "El comando no puede encadenar, redirigir ni sustituir: SSH sólo acepta una lectura simple.");
  }
  if (!READ_ONLY_COMMANDS.some((pattern) => pattern.test(clean))) {
    throw badRequest(
      "ssh_command_not_allowed",
      `«${clean}» no es una lectura permitida. Se aceptan: df, free, uptime, whoami, date, hostname, uname, cat, head, tail, ls, grep, du, ps, systemctl status, pm2 list|status|describe|logs --nostream, docker ps|images|logs|stats --no-stream, docker compose ps|logs, docker compose -f /root/odoo12/docker-compose.yml ps|logs, journalctl -u <unidad> -n <líneas>, wp … get|list|version, nginx -T y apache2ctl -S.`
    );
  }
  if (SENSITIVE_PATHS.some((pattern) => pattern.test(clean))) {
    throw badRequest(
      "ssh_path_not_allowed",
      "El comando toca un archivo o ruta sensible (claves, .env, contraseñas o historiales). No se puede leer por SSH."
    );
  }
  assertNoSensitiveTraversal(clean);
  assertNoHang(clean);
  return clean;
}

/** Archivo known_hosts del servidor. Sin una huella revisada no se conecta. */
export function knownHostsPath(): string {
  const configured = (process.env.SSH_KNOWN_HOSTS_FILE ?? "").trim();
  return configured || join(homedir(), ".ssh", "known_hosts");
}

const HOST_KEY_FAILURE = /host key verification failed|remote host identification has changed|no matching host key type|host key for .* has changed|no (?:[a-z0-9-]+ )?host key is known/i;

export interface SshRunContext {
  secret(name: string): Promise<string | null | undefined>;
}

export interface SshRunResult {
  host: string;
  address: string;
  user: string;
  command: string;
  exitCode: number;
  output: string;
}

export const SSH_USER = /^[a-z_][a-z0-9_.-]{0,31}$/;
export const SSH_ADDRESS = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
export const SSH_HOST_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SSH_SECRET = /^ssh\.[a-z0-9][a-z0-9_.-]{0,58}$/;

/**
 * La clave tiene que ser una privada OpenSSH/PEM sin passphrase. Los formatos que
 * no sirven se detectan antes de escribir el archivo para dar un error accionable.
 */
export function normalizeSshPrivateKey(raw: string, secretName = "la clave SSH"): string {
  const key = raw.replace(/\r\n?/g, "\n").trim();
  if (/^PuTTY-User-Key-File-\d+:/m.test(key)) {
    throw badRequest(
      "ssh_key_ppk",
      `La credencial «${secretName}» está en formato PuTTY (.ppk). En PuTTYgen usá Conversions → Export OpenSSH key, sin passphrase, y cargá ese texto en la bóveda.`
    );
  }
  if (/ENCRYPTED/.test(key.split("\n").slice(0, 2).join("\n")) || /^Proc-Type:\s*4,ENCRYPTED/m.test(key)) {
    throw badRequest(
      "ssh_key_passphrase",
      `La credencial «${secretName}» tiene passphrase y la lectura automática no puede pedirla. Exportá una copia sin passphrase sólo para leer.`
    );
  }
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(key) && /^(?:ssh-|ecdsa-|sk-)/m.test(key)) {
    throw badRequest(
      "ssh_key_public",
      `La credencial «${secretName}» parece una clave pública. Cargá la clave privada (la que empieza con «-----BEGIN … PRIVATE KEY-----»).`
    );
  }
  return key.endsWith("\n") ? key : `${key}\n`;
}

/** La clave es la del host elegido. Si falta, se dice cuál es; no se prueba otra. */
async function keyFor(ctx: SshRunContext, host: { id: string; secret: string }): Promise<string> {
  let key: string | null | undefined;
  try {
    key = await ctx.secret(host.secret);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) key = null;
    else throw error;
  }
  if (!key || !key.trim()) {
    throw badRequest(
      "ssh_unconfigured",
      `Falta la credencial ${host.secret} en la bóveda para ${host.id}. Cargala en Administración → Bóveda o pedila en el chat con vault.request_secret, y volvé a intentar; no se probó ninguna otra clave.`
    );
  }
  return normalizeSshPrivateKey(key, host.secret);
}

interface SshTarget {
  id: string;
  address: string;
  user: string;
  port: number;
}

/** Lanza ssh con BatchMode, huella estricta y la clave en un archivo temporal. */
async function executeSsh(input: {
  key: string;
  target: SshTarget;
  command: string;
  knownHostsFile?: string;
  knownHosts?: string;
}): Promise<{ exitCode: number; output: string }> {
  const dir = await mkdtemp(join(tmpdir(), "rooms-ssh-"));
  const keyFile = join(dir, "id");
  try {
    await writeFile(keyFile, input.key, { mode: 0o600 });
    let knownHostsFile = input.knownHostsFile ?? "";
    if (input.knownHosts !== undefined) {
      knownHostsFile = join(dir, "known_hosts");
      await writeFile(knownHostsFile, input.knownHosts, { mode: 0o600 });
    }
    const args = [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "StrictHostKeyChecking=yes",
      "-o", `UserKnownHostsFile=${knownHostsFile}`,
      "-o", "IdentitiesOnly=yes",
      "-o", "GlobalKnownHostsFile=/dev/null",
      "-i", keyFile,
      "-p", String(input.target.port),
      `${input.target.user}@${input.target.address}`,
      input.command
    ];
    return await new Promise<{ exitCode: number; output: string }>((resolveRun, reject) => {
      const child = spawn("ssh", args, { shell: false, windowsHide: true });
      let output = "";
      const take = (chunk: Buffer) => {
        if (output.length < 500_000) output += chunk.toString("utf8");
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ exitCode: code ?? -1, output: redactSshSecrets(output) });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Ejecuta un comando en un host del registro estático. Devuelve la salida y el código:
 * sólo corta por su cuenta cuando la huella no coincide. Los comandos de las
 * tools de WordPress y PM2 los construye el código, no el modelo.
 */
export async function sshRun(ctx: SshRunContext, input: { host: string; command: string }): Promise<SshRunResult> {
  const host = sshHost(input.host);
  const command = input.command.trim();
  const key = await keyFor(ctx, host);
  const knownHosts = knownHostsPath();
  if (!existsSync(knownHosts)) {
    throw badRequest(
      "ssh_known_hosts_missing",
      `No encuentro el registro known_hosts en ${knownHosts}. Cargá ahí la huella de ${host.address} después de revisarla, o definí SSH_KNOWN_HOSTS_FILE. No se acepta una huella nueva sin revisar.`
    );
  }
  const result = await executeSsh({ key, target: host, command, knownHostsFile: knownHosts });
  if (result.exitCode !== 0 && HOST_KEY_FAILURE.test(result.output)) {
    throw badRequest(
      "ssh_host_key_mismatch",
      `La huella de ${host.address} no coincide con la del registro ${knownHosts}. No se ejecutó nada. Revisá la huella y actualizala a mano sólo si el cambio es legítimo.`
    );
  }
  return { host: host.id, address: host.address, user: host.user, command, exitCode: result.exitCode, output: result.output };
}

export interface SshReadResult extends SshRunResult {}

/** Lectura de sólo lectura en un host del registro estático. */
export async function readOnHost(ctx: SshRunContext, input: { host: string; command: string }): Promise<SshReadResult> {
  const command = assertReadOnlyCommand(input.command);
  const result = await sshRun(ctx, { host: input.host, command });
  // grep devuelve 1 cuando no hay coincidencias: eso no es un error de lectura.
  const grepWithoutMatch = result.exitCode === 1 && /^grep\b/.test(command);
  if (result.exitCode !== 0 && !grepWithoutMatch) {
    throw badRequest(
      "ssh_failed",
      `La lectura en ${result.host} falló con código ${result.exitCode}: ${result.output.slice(-300).trim() || "sin salida"}.`
    );
  }
  return { ...result, output: result.output.slice(0, 20_000) };
}

// --- Registro por organización (tabla ssh_host) -----------------------------------------

export interface RegisteredSshHost {
  id: string;
  label: string;
  address: string;
  port: number;
  user: string;
  /** Nombre del secreto de la bóveda con la clave privada (siempre empieza con ssh.). */
  secret: string;
  /** Renglones known_hosts revisados para este host. */
  knownHosts: string;
  enabled: boolean;
}

interface RegisteredHostRow {
  id: string;
  label: string;
  address: string;
  port: number;
  username: string;
  secret_name: string;
  known_hosts: string;
  enabled: boolean;
}

const SEL = "SELECT id, label, address, port, username, secret_name, known_hosts, enabled FROM ssh_host";

const fromRow = (row: RegisteredHostRow): RegisteredSshHost => ({
  id: row.id,
  label: row.label,
  address: row.address,
  port: Number(row.port),
  user: row.username,
  secret: row.secret_name,
  knownHosts: row.known_hosts,
  enabled: Boolean(row.enabled)
});

export async function listRegisteredHosts(q: Queryable, orgId: string): Promise<RegisteredSshHost[]> {
  const rows = await q.query<RegisteredHostRow>(`${SEL} WHERE org_id = $1 ORDER BY id`, [orgId]);
  return rows.map(fromRow);
}

export async function getRegisteredHost(q: Queryable, orgId: string, id: string): Promise<RegisteredSshHost> {
  const [row] = await q.query<RegisteredHostRow>(`${SEL} WHERE org_id = $1 AND id = $2`, [orgId, id]);
  if (!row) {
    throw badRequest(
      "ssh_host_unknown",
      `El servidor «${id}» no está registrado en la organización. Mirá ssh.host_list o registralo con ssh.host_register.`
    );
  }
  return fromRow(row);
}

/** Deja sólo los renglones known_hosts que corresponden a la dirección y puerto del registro. */
export function assertKnownHostsLines(address: string, port: number, raw: string): string {
  const wanted = (port === 22 ? address : `[${address}]:${port}`).toLowerCase();
  const valid = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).flatMap((line) => {
    const [hostPart, type, key] = line.split(/\s+/);
    if (!hostPart || !type || !key) return [];
    const names = hostPart.toLowerCase().split(",");
    if (!names.includes(wanted)) return [];
    if (!/^(?:ssh-|ecdsa-|sk-)/.test(type)) return [];
    return [`${hostPart} ${type} ${key}`];
  });
  if (!valid.length) {
    throw badRequest(
      "ssh_known_hosts_invalid",
      `knownHosts debe tener un renglón de ${wanted} con su clave pública, por ejemplo «${wanted} ssh-ed25519 AAAA…».`
    );
  }
  return `${valid.join("\n")}\n`;
}

/** Lee la clave pública del host con ssh-keyscan (no inicia sesión ni ejecuta comandos). */
export function sshKeyscan(address: string, port = 22, timeoutMs = 8000): Promise<string> {
  return new Promise((resolveScan, reject) => {
    const child = spawn("ssh-keyscan", ["-T", "5", "-p", String(port), address], { shell: false, windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < 20_000) out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.length < 4_000) err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(badRequest("ssh_keyscan_failed", `No pude ejecutar ssh-keyscan: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
      if (lines.length) resolveScan(`${lines.join("\n")}\n`);
      else reject(badRequest(
        "ssh_keyscan_failed",
        `ssh-keyscan no devolvió la huella de ${address}:${port} (${err.trim().slice(0, 200) || `código ${code}`}). Cargá knownHosts a mano con ssh-keyscan -p ${port} ${address}.`
      ));
    });
  });
}

/** Ejecuta un comando en un servidor del registro de la organización con su huella propia. */
export async function sshRunRegistered(ctx: SshRunContext, host: RegisteredSshHost, command: string): Promise<SshRunResult> {
  if (!host.enabled) throw badRequest("ssh_host_disabled", `El servidor «${host.id}» está deshabilitado en el registro.`);
  const key = await keyFor(ctx, host);
  const knownHosts = host.knownHosts.endsWith("\n") ? host.knownHosts : `${host.knownHosts}\n`;
  const result = await executeSsh({ key, target: host, command, knownHosts });
  if (result.exitCode !== 0 && HOST_KEY_FAILURE.test(result.output)) {
    throw badRequest(
      "ssh_host_key_mismatch",
      `La huella de ${host.address} no coincide con la registrada para ${host.id}. No se ejecutó nada. Volvé a registrar el servidor sólo si el cambio es legítimo.`
    );
  }
  return { host: host.id, address: host.address, user: host.user, command, exitCode: result.exitCode, output: result.output };
}
