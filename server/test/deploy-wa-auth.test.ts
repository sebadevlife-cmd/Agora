import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AGORA_WA_AUTH_DIR } from "../src/packs/ai-factory/connectors/agora-deploy.ts";
import { deployScript } from "../src/packs/ai-factory/connectors/agora-deploy.ts";

const root = mkdtempSync(join(tmpdir(), "agora-wa-auth-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fakeApp(label: string) {
  const app = join(root, label);
  const waAuth = join(app, "server", ".data", "wa-auth", "room-1");
  mkdirSync(waAuth, { recursive: true });
  writeFileSync(join(waAuth, "creds.json"), '{"registered":true}', "utf8");
  writeFileSync(join(waAuth, "app-state-sync-key-AAAAAAAAAAAAAAAAAAAA.json"), "{}", "utf8");
  return app;
}

function tarList(tgz: string): string {
  const r = spawnSync("tar", ["tzf", toBashPath(tgz)], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tar tzf falló: ${r.stderr || r.stdout}`);
  return r.stdout;
}

/** Convierte una ruta Windows (C:/...) a /c/... para Git Bash. En Linux queda igual. */
function toBashPath(p: string): string {
  if (process.platform !== "win32") return p;
  const m = p.replace(/\\/g, "/").match(/^([a-zA-Z]):\/(.*)$/);
  return m ? `/${m[1]!.toLowerCase()}/${m[2]}` : p;
}

function extractBackupFn(outFile: string) {
  const deploySh = readFileSync(join(process.cwd(), "..", "deploy.sh"), "utf8");
  const match = deploySh.match(/backup_wa_auth\(\) \{[\s\S]*?\n\}/);
  expect(match, "backup_wa_auth() debe existir en deploy.sh").toBeTruthy();
  writeFileSync(outFile, match![0], "utf8");
  return match![0];
}

describe("respaldo de sesiones de WhatsApp (wa-auth)", () => {
  it("deploy.sh: con sesiones crea wa-auth-<stamp>.tgz no vacío con creds.json", () => {
    const app = fakeApp("app-deploy");
    const backup = join(root, "backups-deploy");
    mkdirSync(backup, { recursive: true });
    const script = join(app, "extract-fn.sh");
    // Extrae solo la función del script real del repo (no corre el deploy completo).
    const fn = extractBackupFn(join(app, "fn.sh"));
    writeFileSync(script, `set -euo pipefail\nSTAMP=test123\nAPP_DIR='${toBashPath(app)}'\nBACKUP_DIR='${toBashPath(backup)}'\n${fn}\nbackup_wa_auth\n`, "utf8");

    const r = spawnSync("bash", [script], { encoding: "utf8", env: { ...process.env, MSYS2_ARG_CONV_EXCL: "*" } });
    expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
    expect(r.stdout).toContain("sesiones de WhatsApp respaldadas");
    const tgz = join(backup, "wa-auth-test123.tgz");
    expect(existsSync(tgz)).toBe(true);
    const listing = tarList(tgz);
    expect(listing).toContain("wa-auth/room-1/creds.json");
  });

  it("deploy.sh: sin sesiones avisa y no crea tar, y no rompe", () => {
    const app = join(root, "app-empty");
    mkdirSync(join(app, "server", ".data", "wa-auth"), { recursive: true });
    const backup = join(root, "backups-empty");
    mkdirSync(backup, { recursive: true });
    const script = join(app, "extract-fn.sh");
    const fn = extractBackupFn(join(app, "fn.sh"));
    writeFileSync(script, `set -euo pipefail\nSTAMP=test123\nAPP_DIR='${toBashPath(app)}'\nBACKUP_DIR='${toBashPath(backup)}'\n${fn}\nbackup_wa_auth\necho DESPUES-OK\n`, "utf8");

    const r = spawnSync("bash", [script], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no hay sesiones de WhatsApp");
    expect(r.stdout).toContain("DESPUES-OK");
    expect(existsSync(join(backup, "wa-auth-test123.tgz"))).toBe(false);
  });

  it("ops.deploy: el script de deploy respalda wa-auth y no borra la carpeta viva", () => {
    const script = deployScript("a".repeat(40));
    expect(AGORA_WA_AUTH_DIR).toContain("/server/.data/wa-auth");
    expect(script).toContain("tar czf \"$BACKUP/wa-auth.tgz\"");
    expect(script).toContain("::FAIL=backup_wa_auth");
    expect(script).toContain("::WA_AUTH=ok");
    // El respaldo lee la carpeta; nunca la borra.
    expect(script).not.toMatch(/rm\s+[^|]*wa-auth/);
  });
});
