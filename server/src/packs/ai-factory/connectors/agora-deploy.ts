import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const AGORA_DEPLOY_HOST = "116.203.134.115";
export const AGORA_CODE_PATH = "/data/agora";
export const AGORA_SERVICE = "agora.service";
export const AGORA_HEALTH_URL = "http://127.0.0.1:4300/health";
export const AGORA_BACKUP_ROOT = "/data/agora-backups";
export const AGORA_WA_AUTH_DIR = "/data/agora/server/.data/wa-auth";
export const AGORA_DEPLOY_SECRET = "ssh.agora_deploy";

export interface SshOptions {
  key: string;
  user: string;
  port: number;
  knownHosts: string;
  timeoutMs: number;
}

export interface RemoteResult {
  exitCode: number;
  output: string;
}

export type DeployTransport = (options: SshOptions, script: string) => Promise<RemoteResult>;

/** Transporte real: ssh con clave temporal, BatchMode y verificación estricta del host. */
async function sshTransport(options: SshOptions, script: string): Promise<RemoteResult> {
  const dir = join(tmpdir(), "agora-deploy-ssh", randomUUID());
  await mkdir(dir, { recursive: true });
  const keyFile = join(dir, "id");
  const knownHosts = join(dir, "known_hosts");
  try {
    await writeFile(keyFile, options.key.endsWith("\n") ? options.key : `${options.key}\n`, { mode: 0o600 });
    await writeFile(knownHosts, options.knownHosts, { mode: 0o600 });
    return await new Promise((resolveRun, reject) => {
      const child = spawn("ssh", [
        "-i", keyFile,
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHosts}`,
        "-o", "IdentitiesOnly=yes",
        "-o", "ConnectTimeout=15",
        "-p", String(options.port),
        `${options.user}@${AGORA_DEPLOY_HOST}`,
        "bash -s"
      ], { shell: false, windowsHide: true });
      let output = "";
      const take = (chunk: Buffer) => {
        if (output.length < 200_000) output += chunk.toString("utf8");
      };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(script);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ exitCode: code ?? -1, output });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

let transport: DeployTransport = sshTransport;

/** Sólo para pruebas: reemplaza el transporte SSH. Nunca actúa fuera de NODE_ENV=test. */
export function setDeployTransportForTests(next: DeployTransport | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("El transporte de deploy sólo se reemplaza en pruebas.");
  transport = next ?? sshTransport;
}

export function runDeployTransport(options: SshOptions, script: string): Promise<RemoteResult> {
  return transport(options, script);
}

/** Lectura previa: rama, commit, cambios sin commitear y commit de origin/main. No toca el código. */
export function preflightScript(): string {
  return `set -u
echo '::PHASE=preflight'
cd ${AGORA_CODE_PATH} || { echo '::FAIL=no_checkout'; exit 11; }
BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null) || { echo '::FAIL=no_git'; exit 11; }
HEAD=$(git rev-parse HEAD 2>/dev/null) || { echo '::FAIL=no_git'; exit 11; }
echo "::BRANCH=$BRANCH"
echo "::HEAD=$HEAD"
DIRTY=$(git status --porcelain --untracked-files=normal 2>/dev/null)
if [ -n "$DIRTY" ]; then
  echo '::DIRTY'
  printf '%s\\n' "$DIRTY" | head -20
  exit 10
fi
git fetch --quiet origin main >/dev/null 2>&1 || { echo '::FAIL=fetch'; exit 12; }
TARGET=$(git rev-parse origin/main 2>/dev/null) || { echo '::FAIL=no_target'; exit 12; }
echo "::TARGET=$TARGET"
`;
}

/**
 * Secuencia completa en el servidor. El target entra ya validado (40 hex) y no recibe
 * texto libre del modelo. El script nunca imprime el contenido de .env ni la URL de la base.
 */
export function deployScript(target: string): string {
  if (!/^[0-9a-f]{40}$/.test(target)) throw new Error("Commit de deploy inválido.");
  return `set -u
TARGET='${target}'
CODE=${AGORA_CODE_PATH}
BACKUP_ROOT=${AGORA_BACKUP_ROOT}
SERVICE=${AGORA_SERVICE}
HEALTH=${AGORA_HEALTH_URL}
echo '::PHASE=deploy'
cd "$CODE" || { echo '::FAIL=no_checkout'; exit 11; }
DIRTY=$(git status --porcelain --untracked-files=normal 2>/dev/null)
if [ -n "$DIRTY" ]; then
  echo '::DIRTY'
  printf '%s\\n' "$DIRTY" | head -20
  exit 10
fi
BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null) || { echo '::FAIL=no_git'; exit 11; }
[ "$BRANCH" = "main" ] || { echo "::FAIL=branch:$BRANCH"; exit 13; }
START=$(git rev-parse HEAD) || { echo '::FAIL=no_git'; exit 11; }
echo "::START=$START"
git fetch --quiet origin main >/dev/null 2>&1 || { echo '::FAIL=fetch'; exit 12; }
NOW=$(git rev-parse origin/main 2>/dev/null) || { echo '::FAIL=no_target'; exit 12; }
[ "$NOW" = "$TARGET" ] || { echo "::FAIL=target_moved:$NOW"; exit 12; }

# Respaldo obligatorio: base, código y commit de partida.
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP="$BACKUP_ROOT/deploy-$STAMP-\${START:0:7}"
mkdir -p "$BACKUP/code" || { echo '::FAIL=backup_dir'; exit 14; }
set -a
[ -f server/.env ] && . server/.env
set +a
command -v pg_dump >/dev/null 2>&1 || { echo '::FAIL=backup_db_tool'; exit 14; }
[ -n "\${DATABASE_URL:-}" ] || { echo '::FAIL=backup_db_env'; exit 14; }
pg_dump "$DATABASE_URL" --format=custom --file="$BACKUP/db.dump" >/dev/null 2>&1 || { echo '::FAIL=backup_db'; exit 14; }
[ -s "$BACKUP/db.dump" ] || { echo '::FAIL=backup_db_empty'; exit 14; }
git archive "$START" | tar -x -C "$BACKUP/code" >/dev/null 2>&1 || { echo '::FAIL=backup_code'; exit 14; }
[ -n "$(ls -A "$BACKUP/code")" ] || { echo '::FAIL=backup_code_empty'; exit 14; }
# Sesiones de WhatsApp (Baileys): viven en disco, no en la base. Sin este tar, perder
# la carpeta obliga a volver a vincular con QR/código. Si no hay sesiones, no hay tar.
WA_AUTH="$CODE/server/.data/wa-auth"
if [ -d "$WA_AUTH" ] && [ -n "$(ls -A "$WA_AUTH" 2>/dev/null)" ]; then
  tar czf "$BACKUP/wa-auth.tgz" -C "$CODE/server/.data" wa-auth || { echo '::FAIL=backup_wa_auth'; exit 14; }
  [ -s "$BACKUP/wa-auth.tgz" ] || { echo '::FAIL=backup_wa_auth_empty'; exit 14; }
  echo '::WA_AUTH=ok'
else
  echo '::WA_AUTH=none'
fi
echo "$START" > "$BACKUP/commit.txt"
echo "::BACKUP=$BACKUP"

# Actualización sólo fast-forward.
git merge --ff-only "$TARGET" >"$BACKUP/merge.log" 2>&1 || { tail -n 20 "$BACKUP/merge.log"; echo '::FAIL=merge'; exit 21; }
MERGED=$(git rev-parse HEAD)
[ "$MERGED" = "$TARGET" ] || { echo '::FAIL=merge_mismatch'; exit 21; }

cd "$CODE/server" || { echo '::FAIL=no_server'; exit 11; }
npm install --no-audit --no-fund >"$BACKUP/npm-install.log" 2>&1 || { tail -n 20 "$BACKUP/npm-install.log"; echo '::FAIL=npm_install'; exit 22; }
if ! npm run typecheck >"$BACKUP/typecheck.log" 2>&1; then
  tail -n 30 "$BACKUP/typecheck.log"
  cd "$CODE" || true
  git switch --force -C main "$START" >/dev/null 2>&1 || true
  (cd "$CODE/server" && npm install --no-audit --no-fund >/dev/null 2>&1) || true
  echo '::FAIL=typecheck'
  exit 20
fi
if ! npm run migrate >"$BACKUP/migrate.log" 2>&1; then
  tail -n 30 "$BACKUP/migrate.log"
  cd "$CODE" || true
  git switch --force -C main "$START" >/dev/null 2>&1 || true
  pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" "$BACKUP/db.dump" >/dev/null 2>&1 || true
  (cd "$CODE/server" && npm install --no-audit --no-fund >/dev/null 2>&1) || true
  echo '::FAIL=migrate'
  exit 23
fi
MIGRATIONS=$(grep -E '^  \\+ ' "$BACKUP/migrate.log" | sed 's/^  \\+ //' | paste -sd, -)
echo "::MIGRATIONS=$MIGRATIONS"

sudo -n systemctl restart "$SERVICE" >/dev/null 2>&1 || { echo '::FAIL=restart'; exit 24; }
HEALTH_OK=0
for i in $(seq 1 30); do
  if curl -fsS --max-time 3 "$HEALTH" >/dev/null 2>&1; then HEALTH_OK=1; break; fi
  sleep 2
done
DEPLOYED=$(git rev-parse HEAD)
echo "::DEPLOYED=$DEPLOYED"
if [ "$HEALTH_OK" != "1" ] || [ "$DEPLOYED" != "$TARGET" ]; then
  echo "::HEALTH=failed"
  sudo -n systemctl stop "$SERVICE" >/dev/null 2>&1 || true
  cd "$CODE" || true
  git switch --force -C main "$START" >/dev/null 2>&1 || true
  (cd "$CODE/server" && npm install --no-audit --no-fund >/dev/null 2>&1) || true
  pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" "$BACKUP/db.dump" >/dev/null 2>&1 || true
  sudo -n systemctl start "$SERVICE" >/dev/null 2>&1 || true
  for i in $(seq 1 20); do
    curl -fsS --max-time 3 "$HEALTH" >/dev/null 2>&1 && break
    sleep 2
  done
  echo "::ROLLED_BACK=$START"
  echo '::FAIL=health'
  exit 30
fi
echo '::HEALTH=ok'
exit 0
`;
}
