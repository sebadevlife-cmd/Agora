#!/usr/bin/env bash
set -euo pipefail

TARGET=${1:-origin/main}
cd /data/agora
PREV_COMMIT=$(git rev-parse HEAD)
PREV_LOCK=$(sha256sum server/package-lock.json | awk {print \$1})

echo [deploy] fetching origin/main...
git fetch origin main --depth 1
git checkout -f $TARGET
NEW_COMMIT=$(git rev-parse HEAD)
NEW_LOCK=$(sha256sum server/package-lock.json | awk {print \$1})

if [ $PREV_LOCK != $NEW_LOCK ]; then
  echo [deploy] package-lock.json changed, running npm ci...
  (cd server && npm ci --omit=dev)
fi

if [ ${NODE_ENV:-} = production ] || grep -q ^NODE_ENV=production server/.env 2>/dev/null; then
  echo [deploy] running migrations...
  (cd server && set -a && . ./.env && set +a && npm run migrate)
fi

echo [deploy] restarting agora...
systemctl restart agora
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4300/health >/dev/null 2>&1; then
    echo [deploy] OK: $NEW_COMMIT
    exit 0
  fi
  sleep 2
done

echo [deploy] HEALTH CHECK FAILED, rolling back to $PREV_COMMIT...
git checkout -f $PREV_COMMIT
systemctl restart agora
exit 1
EOF
chmod +x /data/agora/deploy.sh && ls -la /data/agora/deploy.sh
