#!/usr/bin/env bash
# Despliegue de Ágora desde origin/main.
# Respalda la base, trae el código, instala, migra, reinicia y verifica /health.
# Si /health no responde, vuelve al commit anterior.
#
# Uso:
#   ./deploy.sh                 despliega origin/main
#   ./deploy.sh <commit>        despliega ese commit
#   ./deploy.sh --check         valida el entorno sin tocar nada y sale con 0 o 1
set -euo pipefail

MODE="deploy"
if [ "${1:-}" = "--check" ]; then
  MODE="check"
  shift
fi

TARGET=${1:-origin/main}
APP_DIR=${APP_DIR:-/data/agora}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/agora}
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:4300/health}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

cd "$APP_DIR"

# Las variables de server/.env (DATABASE_URL, NODE_ENV) valen para el respaldo y la migración.
if [ -f server/.env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./server/.env
  set +a
fi

lock_hash() {
  # Si no hay lockfile, devuelve vacío en vez de romper.
  if [ -f server/package-lock.json ]; then
    sha256sum server/package-lock.json | awk '{print $1}'
  else
    echo ""
  fi
}

# La app arranca con `tsx` (npm run start). `tsx` es devDependency, así que hay que
# instalar también dev: con NODE_ENV=production npm omite dev aunque no se pase --omit.
install_deps() {
  echo "[deploy] package-lock.json cambió; npm ci --include=dev..."
  (cd server && npm ci --include=dev --no-audit --no-fund)
  if [ ! -x server/node_modules/.bin/tsx ]; then
    echo "[deploy] ERROR: falta tsx en server/node_modules/.bin. La app no arrancaría." >&2
    return 1
  fi
}

# Las migraciones corren siempre. No dependen de NODE_ENV: un chequeo así saltea
# migraciones en producción y deja el esquema viejo.
run_migrations() {
  echo "[deploy] migraciones..."
  (cd server && npm run migrate)
}

if [ "$MODE" = "check" ]; then
  fails=0
  ok() { echo "[check] ok: $*"; }
  warn() { echo "[check] aviso: $*"; }
  bad() { echo "[check] FALLA: $*" >&2; fails=$((fails + 1)); }

  if git rev-parse --git-dir >/dev/null 2>&1; then ok "repositorio git en $APP_DIR"; else bad "$APP_DIR no es un repositorio git"; fi
  if [ -f server/package.json ] && [ -f server/package-lock.json ]; then ok "server/package.json y lockfile"; else bad "falta server/package.json o server/package-lock.json"; fi
  if node -e 'const s=require("./server/package.json").scripts||{}; process.exit(s.start?0:1)' 2>/dev/null; then ok "script start"; else bad "server/package.json no tiene script start"; fi
  if node -e 'const s=require("./server/package.json").scripts||{}; process.exit(s.migrate?0:1)' 2>/dev/null; then ok "script migrate"; else bad "server/package.json no tiene script migrate"; fi
  if node -e 'const p=require("./server/package.json"); process.exit((p.devDependencies||{}).tsx?0:1)' 2>/dev/null; then ok "tsx declarado como devDependency"; else bad "tsx no está en devDependencies"; fi
  if [ -x server/node_modules/.bin/tsx ]; then
    ok "tsx instalado"
  else
    bad "falta server/node_modules/.bin/tsx: la app no arranca. Ejecutá (cd server && npm ci --include=dev)"
  fi

  if [ -f server/.env ]; then ok "server/.env presente"; else warn "no hay server/.env; se usan las variables del entorno"; fi
  if [ -n "${DATABASE_URL:-}" ]; then
    if command -v pg_dump >/dev/null 2>&1; then ok "DATABASE_URL y pg_dump: el respaldo es un dump"; else bad "hay DATABASE_URL pero falta pg_dump; no se podría respaldar"; fi
  elif [ -d server/.data ]; then
    ok "base PGlite en server/.data; el respaldo es un tar"
  else
    warn "no hay DATABASE_URL ni server/.data: el despliegue seguiría sin respaldo de base"
  fi

  # Detección de lockfile en seco: compara el lock actual con el del deploy anterior.
  if git rev-parse -q --verify refs/tags/deploy-prev >/dev/null 2>&1; then
    prev_lock=$(git show deploy-prev:server/package-lock.json 2>/dev/null | sha256sum | awk '{print $1}')
    if [ "$prev_lock" = "$(lock_hash)" ]; then
      ok "lockfile sin cambios desde el deploy anterior; no se reinstalan dependencias"
    else
      ok "lockfile distinto del deploy anterior; se reinstalarían con npm ci --include=dev"
    fi
  else
    warn "no existe el tag deploy-prev; no se puede comparar el lockfile"
  fi

  if [ -n "$(git status --porcelain)" ]; then
    warn "hay cambios locales sin commitear: git checkout -f los va a pisar"
  else
    ok "árbol limpio"
  fi

  if command -v systemctl >/dev/null 2>&1; then ok "systemctl disponible"; else bad "falta systemctl para reiniciar el servicio"; fi
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then ok "el servicio responde en $HEALTH_URL"; else warn "el servicio no responde ahora en $HEALTH_URL"; fi

  if [ "$fails" -eq 0 ]; then
    echo "[check] listo para desplegar $TARGET (0 fallas)"
    exit 0
  fi
  echo "[check] $fails falla(s); no despliegues hasta corregirlas" >&2
  exit 1
fi

PREV_COMMIT=$(git rev-parse HEAD)
PREV_LOCK=$(lock_hash)
mkdir -p "$BACKUP_DIR"

echo "[deploy] respaldo de la base ($STAMP)..."
if [ -n "${DATABASE_URL:-}" ] && command -v pg_dump >/dev/null 2>&1; then
  pg_dump "$DATABASE_URL" -Fc -f "$BACKUP_DIR/db-$STAMP.dump"
  echo "[deploy] base respaldada en $BACKUP_DIR/db-$STAMP.dump"
elif [ -d server/.data ]; then
  tar czf "$BACKUP_DIR/pglite-$STAMP.tgz" -C server .data
  echo "[deploy] PGlite respaldado en $BACKUP_DIR/pglite-$STAMP.tgz"
else
  echo "[deploy] aviso: no hay DATABASE_URL ni server/.data; no se respaldó la base"
fi

echo "[deploy] respaldo del código en el tag deploy-prev ($PREV_COMMIT)..."
git tag -f deploy-prev "$PREV_COMMIT" >/dev/null

echo "[deploy] trayendo origin/main..."
git fetch origin main --depth 1
git checkout -f "$TARGET"
NEW_COMMIT=$(git rev-parse HEAD)
NEW_LOCK=$(lock_hash)

if [ "$PREV_LOCK" != "$NEW_LOCK" ]; then
  if ! install_deps; then
    echo "[deploy] vuelvo a $PREV_COMMIT sin reiniciar" >&2
    git checkout -f "$PREV_COMMIT"
    if ! install_deps; then
      echo "[deploy] ERROR: no pude reinstalar las dependencias. Revisá server/node_modules a mano." >&2
    fi
    exit 1
  fi
fi

run_migrations

echo "[deploy] reiniciando agora..."
systemctl restart agora
for _ in $(seq 1 30); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    echo "[deploy] OK: $NEW_COMMIT (antes $PREV_COMMIT, respaldo de base en $BACKUP_DIR)"
    exit 0
  fi
  sleep 2
done

echo "[deploy] /health no respondió; vuelvo a $PREV_COMMIT..."
git checkout -f "$PREV_COMMIT"
if [ "$PREV_LOCK" != "$NEW_LOCK" ]; then
  install_deps || true
fi
systemctl restart agora
echo "[deploy] rollback del código hecho. Si una migración cambió la base, restaurá el respaldo de $BACKUP_DIR/db-$STAMP.dump o pglite-$STAMP.tgz a mano."
exit 1
