import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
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
  /^apache2ctl\s+-S$/
];

/** Mismo criterio que admin.remote_read: lectura simple, sin encadenamiento. */
export function assertReadOnlyCommand(command: string): string {
  const clean = command.trim().replace(/\s+/g, " ");
  if (!clean) {
    throw badRequest("ssh_command_not_allowed", "Indicá un comando de lectura.");
  }
  if (NO_CHAINING.test(clean)) {
    throw badRequest("ssh_command_not_allowed", "El comando no puede encadenar, redirigir ni sustituir: ssh.ised_read sólo acepta una lectura simple.");
  }
  if (!READ_ONLY_COMMANDS.some((pattern) => pattern.test(clean))) {
    throw badRequest(
      "ssh_command_not_allowed",
      `«${clean}» no es una lectura permitida. Se aceptan: df, free, uptime, whoami, date, hostname, uname, cat, head, tail, ls, grep, du, ps, systemctl status, pm2 list|status|describe|logs, wp … get|list|version, nginx -T y apache2ctl -S.`
    );
  }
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
  host: SshHostId;
  address: string;
  user: string;
  command: string;
  exitCode: number;
  output: string;
}

/** La clave es la del host elegido. Si falta, se dice cuál es; no se prueba otra. */
async function keyFor(ctx: SshRunContext, host: SshHost): Promise<string> {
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
      `Falta la credencial ${host.secret} en la bóveda para ${host.id}. Cargala en Administración → Bóveda y volvé a intentar; no se probó ninguna otra clave.`
    );
  }
  return key.endsWith("\n") ? key : `${key}\n`;
}

/**
 * Ejecuta un comando en un host del registro. Devuelve la salida y el código:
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

  const dir = await mkdtemp(join(tmpdir(), "rooms-ssh-"));
  const keyFile = join(dir, "id");
  try {
    await writeFile(keyFile, key, { mode: 0o600 });
    const args = [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "StrictHostKeyChecking=yes",
      "-o", `UserKnownHostsFile=${knownHosts}`,
      "-o", "IdentitiesOnly=yes",
      "-o", "GlobalKnownHostsFile=/dev/null",
      "-i", keyFile,
      "-p", String(host.port),
      `${host.user}@${host.address}`,
      command
    ];
    const result = await new Promise<{ exitCode: number; output: string }>((resolveRun, reject) => {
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
        resolveRun({ exitCode: code ?? -1, output });
      });
    });

    if (result.exitCode !== 0 && HOST_KEY_FAILURE.test(result.output)) {
      throw badRequest(
        "ssh_host_key_mismatch",
        `La huella de ${host.address} no coincide con la del registro ${knownHosts}. No se ejecutó nada. Revisá la huella y actualizala a mano sólo si el cambio es legítimo.`
      );
    }
    return { host: host.id, address: host.address, user: host.user, command, exitCode: result.exitCode, output: result.output };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface SshReadResult extends SshRunResult {}

/** Lectura de sólo lectura en un host del registro. */
export async function readOnHost(ctx: SshRunContext, input: { host: string; command: string }): Promise<SshReadResult> {
  const command = assertReadOnlyCommand(input.command);
  const result = await sshRun(ctx, { host: input.host, command });
  if (result.exitCode !== 0) {
    throw badRequest(
      "ssh_failed",
      `La lectura en ${result.host} falló con código ${result.exitCode}: ${result.output.slice(-300).trim() || "sin salida"}.`
    );
  }
  return { ...result, output: result.output.slice(0, 20_000) };
}
