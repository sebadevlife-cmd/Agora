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

# `git checkout -f` pisa lo que no está commiteado. Esta lista son los caminos que
# no se pueden perder; si hay cambios ahí, el despliegue se aborta sin tocar nada.
local_changes() {
  git status --porcelain --untracked-files=all -- server/src dist 2>/dev/null || true
}

lock_hash() {
  # Si no hay lockfile, devuelve vacío en vez de romper.
  if [ -f server/package-lock.json ]; then
    sha256sum server/package-lock.json | awk '{print $1}'
  else
    echo ""
  fi
}

# En este servidor la base vive en Docker y el host no tiene pg_dump.
# Se puede fijar PG_CONTAINER; si no, se busca un contenedor de Postgres.
find_pg_container() {
  if [ -n "${PG_CONTAINER:-}" ]; then
    echo "$PG_CONTAINER"
    return
  fi
  command -v docker >/dev/null 2>&1 || return 0
  docker ps --format '{{.Names}} {{.Image}}' 2>/dev/null \
    | awk 'tolower($1) ~ /postgres|pgvector/ || tolower($2) ~ /postgres|pgvector/ {print $1; exit}'
}

# Respalda la base: pg_dump del host, o por el contenedor de Docker.
backup_database() {
  local dump="$BACKUP_DIR/db-$STAMP.dump"
  # Antes de respaldar: si queda menos de 1 GB libre, cortar para no llenar el disco.
  local free_kb
  free_kb=$(df -P "$BACKUP_DIR" 2>/dev/null | awk 'NR==2 {print $4}')
  if [ -n "$free_kb" ] && [ "$free_kb" -lt 1048576 ]; then
    echo "[deploy] ERROR: quedan menos de 1 GB libres en $BACKUP_DIR (disponible: $((free_kb / 1024)) MB). No se respalda para no llenar el disco." >&2
    return 1
  fi
  local container
  container=$(find_pg_container)
  if [ -n "$container" ]; then
    echo "[deploy] pg_dump del host no está; respaldo dentro del contenedor $container..."
    if ! docker exec -i "$container" sh -c 'PGPASSWORD="${POSTGRES_PASSWORD:-}" pg_dump -U "${POSTGRES_USER:-agora}" -d "${POSTGRES_DB:-agora}" -Fc' > "$dump"; then
      echo "[deploy] ERROR: pg_dump falló dentro del contenedor $container; no se despliega." >&2
      rm -f "$dump"
      return 1
    fi
    if [ ! -s "$dump" ]; then
      echo "[deploy] ERROR: el respaldo del contenedor salió vacío (0 bytes); no se despliega." >&2
      rm -f "$dump"
      return 1
    fi
    echo "[deploy] base respaldada desde $container en $dump"
    return
  fi
  if command -v pg_dump >/dev/null 2>&1 && [ -n "${DATABASE_URL:-}" ]; then
    if ! pg_dump "$DATABASE_URL" -Fc -f "$dump"; then
      echo "[deploy] ERROR: pg_dump falló en el host; no se despliega." >&2
      rm -f "$dump"
      return 1
    fi
    if [ ! -s "$dump" ]; then
      echo "[deploy] ERROR: el respaldo del host salió vacío (0 bytes); no se despliega." >&2
      rm -f "$dump"
      return 1
    fi
    echo "[deploy] base respaldada en $dump"
    return
  fi
  if [ -z "${DATABASE_URL:-}" ] && [ -d server/.data ]; then
    tar czf "$BACKUP_DIR/pglite-$STAMP.tgz" -C server .data
    echo "[deploy] PGlite respaldado en $BACKUP_DIR/pglite-$STAMP.tgz"
    return
  fi
  echo "[deploy] aviso: no hay DATABASE_URL, pg_dump ni contenedor de Postgres; no se respaldó la base"
}

# Las sesiones de WhatsApp (Baileys) viven fuera de la base: sin este tar, un disco
# perdido obliga a Claudia a vincular de nuevo con QR/código. Si no hay sesiones,
# no se crea archivo y el deploy sigue.
backup_wa_auth() {
  local dir="$APP_DIR/server/.data/wa-auth"
  if [ ! -d "$dir" ] || [ -z "$(ls -A "$dir" 2>/dev/null)" ]; then
    echo "[deploy] aviso: no hay sesiones de WhatsApp en $dir; no se respalda wa-auth"
    return 0
  fi
  local file="$BACKUP_DIR/wa-auth-$STAMP.tgz"
  if ! tar czf "$file" -C "$APP_DIR/server/.data" wa-auth; then
    echo "[deploy] ERROR: el tar de wa-auth falló; no se despliega." >&2
    rm -f "$file"
    return 1
  fi
  if [ ! -s "$file" ]; then
    echo "[deploy] ERROR: el tar de wa-auth salió vacío (0 bytes); no se despliega." >&2
    rm -f "$file"
    return 1
  fi
  echo "[deploy] sesiones de WhatsApp respaldadas en $file"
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
  container=$(find_pg_container)
  free_kb=$(df -P "$APP_DIR" 2>/dev/null | awk 'NR==2 {print $4}')
  if [ -n "$free_kb" ] && [ "$free_kb" -lt 1048576 ]; then
    bad "quedan menos de 1 GB libres en $APP_DIR (disponible: $((free_kb / 1024)) MB): no entra el dump"
  else
    ok "espacio libre suficiente para el dump"
  fi
  if [ -n "$container" ]; then
    ok "respaldo por Docker en el contenedor $container (usuario y base agora)"
  elif command -v pg_dump >/dev/null 2>&1; then
    ok "pg_dump en el host: el respaldo sale directo"
  elif [ -d server/.data ]; then
    ok "base PGlite en server/.data; el respaldo es un tar"
  elif [ -n "${DATABASE_URL:-}" ]; then
    bad "hay DATABASE_URL pero no pg_dump ni contenedor de Postgres: no se podría respaldar"
  else
    warn "no hay DATABASE_URL, pg_dump, contenedor de Postgres ni server/.data: el despliegue seguiría sin respaldo de base"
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

  changes=$(local_changes)
  if [ -n "$changes" ]; then
    bad "hay cambios locales sin commitear en server/src o dist; el despliegue se abortaría para no pisarlos:"
    echo "$changes" | head -n 10 | sed 's/^/  /' >&2
  else
    ok "server/src y dist sin cambios locales"
  fi

  if [ -d "$APP_DIR/server/.data/wa-auth" ] && [ -n "$(ls -A "$APP_DIR/server/.data/wa-auth" 2>/dev/null)" ]; then
    ok "sesiones de WhatsApp en server/.data/wa-auth; se respaldan en wa-auth-$STAMP.tgz"
  else
    warn "no hay sesiones de WhatsApp en server/.data/wa-auth; no se crea tar de wa-auth"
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

# Antes de respaldar o de tocar el código: no pisar trabajo sin commitear.
if [ -n "$(local_changes)" ]; then
  echo "[deploy] ERROR: hay cambios locales sin commitear en server/src o dist." >&2
  local_changes | head -n 10 | sed 's/^/  /' >&2
  echo "[deploy] Commitealos, guardalos en otro lado o descartalos, y volvé a intentar. No se tocó nada." >&2
  exit 1
fi

PREV_COMMIT=$(git rev-parse HEAD)
PREV_LOCK=$(lock_hash)
mkdir -p "$BACKUP_DIR"

echo "[deploy] respaldo de la base ($STAMP)..."
backup_database
backup_wa_auth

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
echo "[deploy] rollback del código hecho. Si una migración cambió la base, restaurá el respaldo de $BACKUP_DIR/db-$STAMP.dump o pglite-$STAMP.tgz a mano. Las sesiones de WhatsApp están en $BACKUP_DIR/wa-auth-$STAMP.tgz (si se creó)."
exit 1
