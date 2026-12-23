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

if [[ -n "${OPENCODE_CONFIG_SYNC_ROOT:-}" ]]; then
  install -d -o "$AGENT_USER" -g "$AGENT_USER" \
    "$WORKSPACE_DIR" \
    "$AGENT_HOME/.local/share/opencode" \
    "$AGENT_HOME/.local/state/opencode" \
    "$AGENT_HOME/.cache/opencode"
  # The global config is a read-only bind mount at .config/opencode. Only
  # create and own the parent directory, never recurse into the mount.
  install -d -o "$AGENT_USER" -g "$AGENT_USER" "$AGENT_HOME/.config"
  chown "$AGENT_USER:$AGENT_USER" "$AGENT_HOME/.config"
  chown -R "$AGENT_USER:$AGENT_USER" \
    "$WORKSPACE_DIR" \
    "$AGENT_HOME/.local" \
    "$AGENT_HOME/.cache"
else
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
fi

cd "$WORKSPACE_DIR"
echo "agent-runtime: workspace=$WORKSPACE_DIR opencode=0.0.0.0:$OPENCODE_PORT preview=0.0.0.0:$PREVIEW_PORT"

OPENCODE_ENV=(
  "HOME=$AGENT_HOME"
  "PATH=$AGENT_HOME/.opencode/bin:$AGENT_HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  "OPENCODE_SERVER_PASSWORD=$OPENCODE_SERVER_PASSWORD"
  "PREVIEW_PORT=$PREVIEW_PORT"
  "GIT_TERMINAL_PROMPT=0"
)

if [[ -n "${OPENCODE_CONFIG_SYNC_ROOT:-}" ]]; then
  OPENCODE_ENV+=("OPENCODE_CONFIG_SYNC_ROOT=$OPENCODE_CONFIG_SYNC_ROOT")
fi

if [[ -n "${FORGE_SECRETS_DIR:-}" ]]; then
  for entry in \
    "GITHUB_MCP_TOKEN:github-token" \
    "FORGE_ACCESS_CLIENT_ID:forge-access-client-id" \
    "FORGE_ACCESS_CLIENT_SECRET:forge-access-client-secret" \
    "FORGE_AGENT_TOKEN:forge-agent-token"; do
    env_name="${entry%%:*}"
    file_name="${entry#*:}"
    value=""
    if [[ -r "$FORGE_SECRETS_DIR/$file_name" ]]; then
      value="$(<"$FORGE_SECRETS_DIR/$file_name")"
    fi
    if [[ -z "$value" && -r "$WORKSPACE_DIR/.secrets/$file_name" ]]; then
      value="$(<"$WORKSPACE_DIR/.secrets/$file_name")"
    fi
    if [[ -n "$value" ]]; then
      OPENCODE_ENV+=("$env_name=$value")
    fi
  done
fi

# Defense-in-depth: keep the installed OpenCode dir read-only so it skips its
# background plugin install while still loading global config plugins.
if [[ -d "$AGENT_HOME/.opencode" ]]; then
  chmod 555 "$AGENT_HOME/.opencode"
fi

# Configure the agent user's global Git credential helper so workspaces without
# repositories can still clone/fetch using the workspace token file fallback.
if command -v git >/dev/null 2>&1; then
  runuser -u "$AGENT_USER" -- env HOME="$AGENT_HOME" git config --global credential.helper '!/usr/local/bin/git-credential-forge'
fi

exec runuser -u "$AGENT_USER" -- env \
  "${OPENCODE_ENV[@]}" \
  opencode serve --hostname 0.0.0.0 --port "$OPENCODE_PORT"
