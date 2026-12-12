#!/usr/bin/env bash
# Refresh the dev Neo4j instance from the latest dated prod dump.
# Run as the normal user in the docker group; no sudo required.
set -euo pipefail

DEV_DIR="${DEV_DIR:-$HOME/graph-dev}"
BACKUP_ROOT="${BACKUP_ROOT:-/srv/backups/neo4j}"
IMAGE="${NEO4J_IMAGE:-neo4j:5.26.33}"
VOLUME="${DEV_VOLUME:-graph_dev_neo4j_data}"

log() { printf '%s %s\n' "$(date -Is)" "$*"; }

LATEST="$(find "$BACKUP_ROOT" -maxdepth 1 -type d -name '20*' | sort | tail -1)"
[[ -n "$LATEST" && -s "$LATEST/neo4j.dump" ]] || {
  printf 'error: no dated dump found under %s\n' "$BACKUP_ROOT" >&2
  exit 1
}

[[ -f "$DEV_DIR/compose.yaml" ]] || {
  printf 'error: %s/compose.yaml is missing\n' "$DEV_DIR" >&2
  exit 1
}

log "Refreshing dev from $LATEST/neo4j.dump"
cd "$DEV_DIR"
docker compose stop neo4j || true
docker run --rm \
  -v "$VOLUME:/data" \
  -v "$LATEST:/backups" \
  "$IMAGE" \
  neo4j-admin database load neo4j --from-path=/backups --overwrite-destination=true
docker compose up -d --wait --wait-timeout 240

container="$(docker compose ps -q neo4j)"
[[ -n "$container" ]] || {
  printf 'error: dev Neo4j container not found after refresh\n' >&2
  exit 1
}
log "Clearing dev sessions and agent runtime state"
docker exec "$container" sh -lc '/var/lib/neo4j/bin/cypher-shell -u neo4j -p "${NEO4J_AUTH#neo4j/}" "MATCH (s:ForgeSession) DETACH DELETE s; MATCH (w:AgentWorkspace) DETACH DELETE w; MATCH (s:AgentSession) DETACH DELETE s; MATCH (t:AgentToken) DETACH DELETE t"'
log "Dev refreshed"
