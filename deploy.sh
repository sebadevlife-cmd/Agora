#!/usr/bin/env bash
# Despliegue de Ágora desde origin/main.
# Respalda la base, trae el código, instala, migra, reinicia y verifica /health.
# Si /health no responde, vuelve al commit anterior.
set -euo pipefail

TARGET=${1:-origin/main}
APP_DIR=${APP_DIR:-/data/agora}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/agora}
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:4300/health}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

cd "$APP_DIR"

# Las variables de server/.env (DATABASE_URL, NODE_ENV) valen para el respaldo y la migración.
if [ -f server/.env ]; then
  set -a
  . ./server/.env
  set +a
fi

PREV_COMMIT=$(git rev-parse HEAD)
PREV_LOCK=$(sha256sum server/package-lock.json | awk '{print $1}')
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
NEW_LOCK=$(sha256sum server/package-lock.json | awk '{print $1}')

if [ "$PREV_LOCK" != "$NEW_LOCK" ]; then
  echo "[deploy] package-lock.json cambió; npm ci..."
  (cd server && npm ci --omit=dev)
fi

echo "[deploy] migraciones..."
(cd server && npm run migrate)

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
systemctl restart agora
echo "[deploy] rollback del código hecho. Si una migración cambió la base, restaurá el respaldo de $BACKUP_DIR/db-$STAMP.dump o pglite-$STAMP.tgz a mano."
exit 1
