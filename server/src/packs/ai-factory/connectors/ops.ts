import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Queryable } from "../../../lib/db.ts";
import { badRequest, forbidden } from "../../../lib/errors.ts";
import { loadMock, saveMock, shortSha, type ConnectorMode } from "../mode.ts";

export interface DiskUsage {
  filesystem: string;
  mount: string;
  sizeGb: number;
  usedGb: number;
  availableGb: number;
  usePercent: number;
}

export interface ServerHealth {
  host: string;
  disks: DiskUsage[];
  maxUsePercent: number;
  fullestMount: string | null;
  load: number[];
  memory: { totalMb: number; usedMb: number } | null;
  uptime: string;
  checkedAt: string;
}

/** Comandos de escritura permitidos en servidores: lista cerrada, sin texto libre. */
export const SERVER_COMMANDS = {
  docker_prune: { label: "Limpiar imágenes y contenedores de Docker sin uso (más de 7 días)", argv: () => "docker system prune -af --filter until=168h" },
  journal_vacuum: { label: "Recortar los logs de systemd a 500 MB", argv: () => "journalctl --vacuum-size=500M" },
  apt_clean: { label: "Vaciar la caché de paquetes", argv: () => "apt-get clean" },
  restart_service: { label: "Reiniciar un servicio", argv: (service?: string) => `systemctl restart ${service}` }
} as const;
export type ServerCommand = keyof typeof SERVER_COMMANDS;

/** Lecturas fijas. Ninguna recibe texto del modelo. */
export const SERVER_READS = {
  system: "uname -srm",
  agora: "systemctl is-active agora",
  php: "php -v",
  database: "systemctl is-active mysql mariadb postgresql; exit 0",
  moodle: "for p in /var/www/html/moodle/version.php /var/www/moodle/version.php; do if [ -f \"$p\" ]; then php -r 'include $argv[1]; echo \"moodle \",($version??\"?\"),\" \",($release??\"\"),\"\\n\";' \"$p\"; fi; done; exit 0",
  survey: "set +e; uname -srm; echo '---'; php -v; echo '---'; systemctl is-active mysql mariadb postgresql apache2 nginx; echo '---'; for p in /var/www/html/moodle/version.php /var/www/moodle/version.php; do if [ -f \"$p\" ]; then php -r 'include $argv[1]; echo \"moodle \",($version??\"?\"),\" \",($release??\"\"),\"\\n\";' \"$p\"; fi; done; exit 0"
} as const;
export type ServerRead = keyof typeof SERVER_READS;

export const hostName = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
export const serviceName = /^[a-z0-9][a-z0-9@._-]{0,99}$/i;

export function parseDf(output: string): DiskUsage[] {
  return output.split(/\r?\n/).slice(1).flatMap((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6 || !/^\d+$/.test(parts[1]!)) return [];
    const [filesystem, size, used, available, capacity] = parts as [string, string, string, string, string];
    if (/^(tmpfs|devtmpfs|overlay|shm|udev)$/.test(filesystem)) return [];
    const gb = (kb: string) => Math.round((Number(kb) / 1024 / 1024) * 10) / 10;
    return [{ filesystem, mount: parts.slice(5).join(" "), sizeGb: gb(size), usedGb: gb(used), availableGb: gb(available), usePercent: Number(capacity.replace("%", "")) }];
  });
}

const summarize = (host: string, disks: DiskUsage[], extra: Partial<ServerHealth> = {}): ServerHealth => {
  const fullest = [...disks].sort((a, b) => b.usePercent - a.usePercent)[0];
  return {
    host, disks, maxUsePercent: fullest?.usePercent ?? 0, fullestMount: fullest?.mount ?? null,
    load: extra.load ?? [], memory: extra.memory ?? null, uptime: extra.uptime ?? "", checkedAt: new Date().toISOString()
  };
};

export interface OpsApi {
  readonly mode: ConnectorMode;
  health(host: string): Promise<ServerHealth>;
  read(host: string, probe: ServerRead): Promise<{ host: string; probe: ServerRead; command: string; exitCode: number; output: string }>;
  command(host: string, command: ServerCommand, service?: string): Promise<{ host: string; command: string; exitCode: number; output: string }>;
}

interface MockServer {
  disks: DiskUsage[];
  load: number[];
  memory: { totalMb: number; usedMb: number };
  log: Array<{ command: string; at: string }>;
}

/** Servidor simulado: estado estable por host (se puede ajustar en aifactory_mock_state). */
export class MockOps implements OpsApi {
  readonly mode = "mock" as const;
  constructor(private readonly db: { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }, private readonly orgId: string) {}

  private async server(q: Queryable, host: string): Promise<MockServer> {
    const existing = await loadMock<MockServer>(q, this.orgId, "server", host, true);
    if (existing) return existing;
    const seed = parseInt((await shortSha(host)).slice(0, 4), 16);
    const root = 55 + (seed % 20);
    const server: MockServer = {
      disks: [
        { filesystem: "/dev/sda1", mount: "/", sizeGb: 152.6, usedGb: Math.round(152.6 * root) / 100, availableGb: Math.round(152.6 * (100 - root)) / 100, usePercent: root },
        { filesystem: "/dev/sdb1", mount: "/mnt/backups", sizeGb: 500, usedGb: 210, availableGb: 290, usePercent: 42 }
      ],
      load: [0.42, 0.38, 0.31],
      memory: { totalMb: 15_890, usedMb: 6_120 },
      log: []
    };
    await saveMock(q, this.orgId, "server", host, server);
    return server;
  }

  health(host: string) {
    return this.db.tx(async (q) => {
      const server = await this.server(q, host);
      return summarize(host, server.disks, { load: server.load, memory: server.memory, uptime: "up 41 days, 3 hours" });
    });
  }

  read(host: string, probe: ServerRead) {
    const command = SERVER_READS[probe];
    const output = probe === "survey"
      ? "(simulado) Linux 6.8.0\n---\nPHP 8.2.12 (cli)\n---\nactive\nactive\ninactive\n---\nmoodle 4.5.1\ncódigo 0"
      : `(simulado) ${probe}\ncódigo 0`;
    return Promise.resolve({ host, probe, command, exitCode: 0, output });
  }

  command(host: string, command: ServerCommand, service?: string) {
    return this.db.tx(async (q) => {
      const server = await this.server(q, host);
      const text = SERVER_COMMANDS[command].argv(service);
      let output = `(simulado) ${text}: OK`;
      if (command === "docker_prune" || command === "journal_vacuum" || command === "apt_clean") {
        const freed = command === "docker_prune" ? 0.2 : 0.05;
        server.disks = server.disks.map((disk) => {
          if (disk.mount !== "/") return disk;
          const usedGb = Math.max(0, Math.round(disk.usedGb * (1 - freed) * 10) / 10);
          return { ...disk, usedGb, availableGb: Math.round((disk.sizeGb - usedGb) * 10) / 10, usePercent: Math.round((usedGb / disk.sizeGb) * 100) };
        });
        output = `(simulado) ${text}\nEspacio liberado en /: ${Math.round(freed * 100)} %`;
      }
      server.log.push({ command: text, at: new Date().toISOString() });
      await saveMock(q, this.orgId, "server", host, server);
      return { host, command: text, exitCode: 0, output };
    });
  }
}

/**
 * SSH real con el cliente del sistema: clave privada de la bóveda en un archivo temporal,
 * BatchMode, verificación estricta del host (known_hosts de la config de la sala) y
 * hosts permitidos explícitos.
 */
export class LiveOps implements OpsApi {
  readonly mode = "live" as const;
  constructor(private readonly key: string, private readonly options: { user: string; port: number; knownHosts: string; allowedHosts: string[] }) {
    if (!options.knownHosts.trim()) throw badRequest("ssh_unconfigured", "Configurá knownHosts en la tool para verificar la identidad del servidor.");
  }

  private async ssh(host: string, remote: string, timeoutMs = 30_000): Promise<{ exitCode: number; output: string }> {
    if (!this.options.allowedHosts.map((h) => h.toLowerCase()).includes(host.toLowerCase())) throw forbidden(`El host ${host} no está en allowedHosts.`);
    const dir = join(tmpdir(), "agora-ssh", randomUUID());
    await mkdir(dir, { recursive: true });
    const keyFile = join(dir, "id");
    const knownHosts = join(dir, "known_hosts");
    try {
      await writeFile(keyFile, this.key.endsWith("\n") ? this.key : `${this.key}\n`, { mode: 0o600 });
      await writeFile(knownHosts, this.options.knownHosts, { mode: 0o600 });
      return await new Promise((resolveRun, reject) => {
        const child = spawn("ssh", [
          "-i", keyFile, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`,
          "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10", "-p", String(this.options.port), `${this.options.user}@${host}`, remote
        ], { shell: false, windowsHide: true });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => { if (output.length < 200_000) output += chunk.toString("utf8"); });
        child.stderr.on("data", (chunk: Buffer) => { if (output.length < 200_000) output += chunk.toString("utf8"); });
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolveRun({ exitCode: code ?? -1, output });
        });
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async health(host: string) {
    const { output } = await this.ssh(host, "df -P -k; echo '---'; cat /proc/loadavg; echo '---'; free -m; echo '---'; uptime -p");
    const [df = "", load = "", free = "", uptime = ""] = output.split(/^---$/m);
    const mem = free.match(/Mem:\s+(\d+)\s+(\d+)/);
    return summarize(host, parseDf(df.trim()), {
      load: load.trim().split(/\s+/).slice(0, 3).map(Number).filter((n) => !Number.isNaN(n)),
      memory: mem ? { totalMb: Number(mem[1]), usedMb: Number(mem[2]) } : null,
      uptime: uptime.trim()
    });
  }

  async read(host: string, probe: ServerRead) {
    const command = SERVER_READS[probe];
    const { exitCode, output } = await this.ssh(host, command);
    return { host, probe, command, exitCode, output: output.slice(0, 20_000) };
  }

  async command(host: string, command: ServerCommand, service?: string) {
    const text = SERVER_COMMANDS[command].argv(service);
    const { exitCode, output } = await this.ssh(host, `sudo -n ${text}`, 120_000);
    return { host, command: text, exitCode, output: output.slice(0, 20_000) };
  }
}
