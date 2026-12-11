import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../src/lib/errors.ts";
import { getTool, type ToolContext } from "../src/modules/tools/registry.ts";
import { wpWriteCommand } from "../src/modules/superadmin/wordpress-pm2.ts";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", () => {
  const spawn = (...args: unknown[]) => spawnMock(...args);
  const execFile = () => Promise.reject(new Error("execFile no se usa en esta prueba"));
  return { spawn, execFile, default: { spawn, execFile } };
});

const WP_CLI = "sudo -n /opt/plesk/php/8.3/bin/php /usr/local/bin/wp --path=/var/www/vhosts/ised.es/httpdocs --allow-root";

interface FakeResult {
  stdout?: string;
  stderr?: string;
  code?: number;
}

function fakeChild(result: FakeResult): EventEmitter {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => setImmediate(() => child.emit("close", null));
  setImmediate(() => {
    if (result.stdout) child.stdout.emit("data", Buffer.from(result.stdout));
    if (result.stderr) child.stderr.emit("data", Buffer.from(result.stderr));
    child.emit("close", result.code ?? 0);
  });
  return child;
}

/** Contesta cada comando y registra lo que se ejecutó. */
function respond(answer: (command: string) => FakeResult): string[] {
  const calls: string[] = [];
  spawnMock.mockImplementation((_bin: string, argv: string[]) => {
    const command = argv[argv.length - 1]!;
    calls.push(command);
    return fakeChild(answer(command));
  });
  return calls;
}

interface ContextOptions {
  secret?: (name: string) => Promise<string>;
  approved?: boolean;
  job?: boolean;
}

function context(options: ContextOptions = {}): ToolContext {
  const approved = options.approved ?? true;
  return {
    db: {
      query: async (sql: string) => {
        if (sql.includes("is_superadmin")) return [{ is_superadmin: true }];
        if (sql.includes("tool_approval")) return approved ? [{ decided_by_id: "person-1" }] : [];
        return [];
      }
    },
    actor: { orgId: "org-1", principal: { type: "human", id: "person-1" } },
    roomId: "room-1",
    role: "owner",
    job: options.job === false ? null : { id: "job-1", stepKey: "step-1" },
    idempotencyKey: "wordpress-pm2-test",
    config: {},
    agentConfig: null,
    env: {} as never,
    secret: options.secret ?? (async () => "private-key-de-prueba")
  } as unknown as ToolContext;
}

const tool = (id: string) => getTool(id)!;

const rejectionCode = (command: string): string | null => {
  try {
    wpWriteCommand(command);
    return null;
  } catch (error) {
    return (error as AppError).code ?? "sin-codigo";
  }
};

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wp-pm2-"));
  const knownHosts = join(dir, "known_hosts");
  writeFileSync(knownHosts, "13.36.157.245 ssh-ed25519 AAAAC3prueba\n");
  process.env.SSH_KNOWN_HOSTS_FILE = knownHosts;
});

afterAll(() => {
  delete process.env.SSH_KNOWN_HOSTS_FILE;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  spawnMock.mockReset();
});

describe("wordpress.wp_info", () => {
  it("devuelve datos parseados de WP-CLI", async () => {
    const calls = respond((command) => {
      if (command.includes("core version")) return { stdout: "7.2\n" };
      if (command.includes("plugin list")) {
        return {
          stdout: "[PM2][WARN] ruido de consola antes del JSON\n" + JSON.stringify([
            { name: "akismet", status: "active", version: "5.3", update: "available", update_version: "5.4" },
            { name: "litespeed-cache", status: "active", version: "6.1", update: "none", update_version: "" },
            { name: "ised-course-search-header", status: "must-use", version: "1.0.0", update: "none" }
          ]) + "\n"
        };
      }
      if (command.includes("theme list")) {
        return { stdout: JSON.stringify([{ name: "ised", status: "active", version: "1.0", update: "none" }]) + "\n" };
      }
      return { stdout: "" };
    });

    const result = await tool("wordpress.wp_info").handler({}, context());
    const data = result.data as {
      core: { version: string };
      plugins: Array<Record<string, unknown>>;
      themes: Array<Record<string, unknown>>;
      muPlugins: { expected: string[]; present: string[]; missing: string[] };
    };

    expect(calls).toHaveLength(3);
    expect(calls.every((command) => command.startsWith(WP_CLI))).toBe(true);
    expect(data.core.version).toBe("7.2");
    expect(data.plugins[0]).toMatchObject({ name: "akismet", status: "active", update: "available", updateVersion: "5.4" });
    expect(data.plugins[1]).toMatchObject({ name: "litespeed-cache", update: "none", updateVersion: null });
    expect(data.themes).toHaveLength(1);
    expect(data.muPlugins.present).toEqual(["ised-course-search-header.php"]);
    expect(data.muPlugins.missing).toEqual(["ised-openai-ads-privacy.php"]);
    expect(result.summary).toContain("1 con actualización");
  });

  it("avisa cuando falta la credencial", async () => {
    const secret = async () => {
      throw new AppError(404, "not_found", "No hay un secreto llamado «ssh.ised_agent» en la organización.");
    };
    await expect(tool("wordpress.wp_info").handler({}, context({ secret })))
      .rejects.toMatchObject({ code: "ssh_unconfigured", message: expect.stringContaining("ssh.ised_agent") });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("avisa cuando WP-CLI no está", async () => {
    respond(() => ({ stderr: "sudo: /usr/local/bin/wp: command not found\n", code: 127 }));
    await expect(tool("wordpress.wp_info").handler({}, context()))
      .rejects.toMatchObject({ code: "wp_not_found" });
  });
});

describe("wordpress.wp_cli", () => {
  it("acepta los verbos de la lista blanca", () => {
    expect(wpWriteCommand("cache flush")).toEqual(["cache", "flush"]);
    expect(wpWriteCommand("rewrite flush")).toEqual(["rewrite", "flush"]);
    expect(wpWriteCommand("plugin activate akismet")).toEqual(["plugin", "activate", "akismet"]);
    expect(wpWriteCommand("plugin deactivate litespeed-cache")).toEqual(["plugin", "deactivate", "litespeed-cache"]);
    expect(wpWriteCommand("theme activate ised")).toEqual(["theme", "activate", "ised"]);
    expect(wpWriteCommand("cron event run wp_version_check")).toEqual(["cron", "event", "run", "wp_version_check"]);
    expect(wpWriteCommand("transient delete rooms_cache")).toEqual(["transient", "delete", "rooms_cache"]);
  });

  it("rechaza los verbos peligrosos y explica por qué", () => {
    for (const command of [
      "eval 'phpinfo();'",
      "eval-file /tmp/x.php",
      "db query 'select 1'",
      "db export /tmp/base.sql",
      "plugin install foo",
      "plugin update akismet",
      "theme update ised",
      "core update",
      "core download",
      "option update siteurl https://otro.test",
      "user create otro",
      "plugin activate akismet --exec=id",
      "cache flush; rm -rf /tmp/x"
    ]) {
      expect(rejectionCode(command), command).toBe("wp_command_not_allowed");
    }
  });

  it("pide aprobación antes de tocar el sitio", async () => {
    respond(() => ({ stdout: "Success: Cache flushed.\n" }));
    await expect(tool("wordpress.wp_cli").handler({ command: "cache flush" }, context({ approved: false })))
      .rejects.toMatchObject({ code: "approval_required" });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("corre el verbo aprobado", async () => {
    const calls = respond(() => ({ stdout: "Success: Cache flushed.\n" }));
    const result = await tool("wordpress.wp_cli").handler({ command: "cache flush" }, context());
    expect(calls).toEqual([`${WP_CLI} cache flush`]);
    expect(result.data).toMatchObject({ command: "cache flush", approvedBy: "person-1" });
  });
});

describe("PM2", () => {
  const jlist = JSON.stringify([
    {
      name: "ruleta",
      pm2_env: { status: "online", restart_time: 3, pm_uptime: Date.now() - 3_600_000 },
      monit: { memory: 104_857_600 }
    }
  ]);

  it("lista los procesos con nombre, estado, reinicios, memoria y uptime", async () => {
    respond(() => ({ stdout: jlist }));
    const result = await tool("pm2.status").handler({}, context());
    const data = result.data as { processes: Array<Record<string, number | string>> };
    expect(data.processes).toHaveLength(1);
    expect(data.processes[0]).toMatchObject({ name: "ruleta", status: "online", restarts: 3, memoryMb: 100 });
    expect(Number(data.processes[0]!.uptimeSeconds)).toBeGreaterThan(3_500);
  });

  it("tolera avisos de PM2 antes del JSON", async () => {
    respond(() => ({ stdout: "[PM2] Spawning PM2 daemon with pm2_home=/home/agentised/.pm2\n" + jlist }));
    const result = await tool("pm2.status").handler({}, context());
    const data = result.data as { processes: Array<Record<string, unknown>> };
    expect(data.processes).toHaveLength(1);
    expect(data.processes[0]).toMatchObject({ name: "ruleta" });
  });

  it("no reinicia un proceso que no existe", async () => {
    const calls = respond(() => ({ stdout: jlist }));
    await expect(tool("pm2.restart").handler({ name: "otro" }, context()))
      .rejects.toMatchObject({ code: "pm2_process_unknown", message: expect.stringContaining("ruleta") });
    expect(calls).toEqual(["pm2 jlist"]);
  });

  it("reinicia un proceso real con aprobación", async () => {
    const calls = respond((command) => (command === "pm2 jlist" ? { stdout: jlist } : { stdout: "restarted\n" }));
    const result = await tool("pm2.restart").handler({ name: "ruleta" }, context());
    expect(calls).toEqual(["pm2 jlist", "pm2 restart ruleta"]);
    expect(result.data).toMatchObject({ name: "ruleta", approvedBy: "person-1" });
  });
});
