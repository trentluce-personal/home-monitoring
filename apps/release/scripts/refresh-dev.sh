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
log "Clearing dev sessions, agent runtime state, and prod-copied secrets"
CLEAR_CYPHER='MATCH (s:ForgeSession) DETACH DELETE s; MATCH (w:AgentWorkspace) DETACH DELETE w; MATCH (s:AgentSession) DETACH DELETE s; MATCH (t:AgentToken) DETACH DELETE t; MATCH (s:Secret) DETACH DELETE s; MATCH (a:SecretAudit) DETACH DELETE a'
docker exec "$container" sh -lc '/var/lib/neo4j/bin/cypher-shell -u neo4j -p "${NEO4J_AUTH#neo4j/}" "$1"' sh "$CLEAR_CYPHER"
counts="$(docker exec "$container" sh -lc '/var/lib/neo4j/bin/cypher-shell -u neo4j -p "${NEO4J_AUTH#neo4j/}" --format plain "MATCH (s:Secret) WITH count(s) AS secrets OPTIONAL MATCH (a:SecretAudit) WITH secrets, count(a) AS audits RETURN \"SECRETS=\" + toString(secrets) + \" AUDITS=\" + toString(audits) AS counts"')"
if ! printf '%s\n' "$counts" | grep -q 'SECRETS=0 AUDITS=0'; then
  printf 'error: dev still has Secret/SecretAudit nodes after refresh (expected SECRETS=0 AUDITS=0)\n' >&2
  printf '%s\n' "$counts" >&2
  exit 1
fi
log "Dev refreshed"
