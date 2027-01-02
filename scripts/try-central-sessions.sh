#!/usr/bin/env sh
# Try central sessions locally with a fake model. Needs Docker and the
# forge-agent-runtime image. Uses its own container and port 3790 (TRY_PORT);
# the local dev stack is not touched. Nothing is kept after stopping.
#
#   sh scripts/try-central-sessions.sh         start, then open the printed URL
#   sh scripts/try-central-sessions.sh stop    stop and remove the container
set -eu
cd "$(dirname "$0")/.."
NAME=forge-try-central-sessions
PORT="${TRY_PORT:-3790}"
export MSYS_NO_PATHCONV=1

if [ "${1:-}" = stop ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "Stopped."
  exit 0
fi

[ -d node_modules ] || npm ci
npm run build --workspace apps/web
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --user agent --memory 2g -p "127.0.0.1:$PORT:$PORT" -e "TRY_PORT=$PORT" \
  --entrypoint sleep forge-agent-runtime:latest infinity >/dev/null
docker exec "$NAME" mkdir -p /tmp/repo
tar --exclude=.git -cf - package.json apps scripts node_modules | docker exec -i "$NAME" tar -xf - -C /tmp/repo
docker exec -d "$NAME" sh -c 'node /tmp/repo/scripts/try-central-sessions.mjs > /tmp/try.log 2>&1'
i=0
until docker exec "$NAME" grep -q READY /tmp/try.log 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 90 ]; then
    docker exec "$NAME" cat /tmp/try.log
    exit 1
  fi
  sleep 2
done
echo "Open http://127.0.0.1:$PORT , choose Agents, then \"Central server\"."
echo "Stop with: sh scripts/try-central-sessions.sh stop"
