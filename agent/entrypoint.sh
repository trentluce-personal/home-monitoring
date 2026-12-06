#!/usr/bin/env bash
set -euo pipefail

AGENT_USER="${AGENT_USER:-agent}"
AGENT_HOME="$(getent passwd "$AGENT_USER" | cut -d: -f6)"
OPENCODE_PORT="${OPENCODE_PORT:-4096}"
PREVIEW_PORT="${PREVIEW_PORT:-5173}"
WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"

if [[ -z "${OPENCODE_SERVER_PASSWORD:-}" ]]; then
  echo "agent-runtime: OPENCODE_SERVER_PASSWORD must be set" >&2
  exit 1
fi

install -d -o "$AGENT_USER" -g "$AGENT_USER" \
  "$WORKSPACE_DIR" \
  "$AGENT_HOME/.local/share/opencode" \
  "$AGENT_HOME/.local/state/opencode" \
  "$AGENT_HOME/.config/opencode" \
  "$AGENT_HOME/.cache/opencode"
chown -R "$AGENT_USER:$AGENT_USER" \
  "$WORKSPACE_DIR" \
  "$AGENT_HOME/.local" \
  "$AGENT_HOME/.config" \
  "$AGENT_HOME/.cache"

cd "$WORKSPACE_DIR"
echo "agent-runtime: workspace=$WORKSPACE_DIR opencode=0.0.0.0:$OPENCODE_PORT preview=0.0.0.0:$PREVIEW_PORT"

exec runuser -u "$AGENT_USER" -- env \
  HOME="$AGENT_HOME" \
  PATH="$AGENT_HOME/.opencode/bin:$AGENT_HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  OPENCODE_SERVER_PASSWORD="$OPENCODE_SERVER_PASSWORD" \
  PREVIEW_PORT="$PREVIEW_PORT" \
  opencode serve --hostname 0.0.0.0 --port "$OPENCODE_PORT"
