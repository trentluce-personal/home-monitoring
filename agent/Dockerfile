FROM node:24-bookworm-slim

ARG OPENCODE_VERSION=1.18.33

ENV DEBIAN_FRONTEND=noninteractive \
    OPENCODE_PORT=4096 \
    PREVIEW_PORT=5173 \
    PATH=/home/agent/.opencode/bin:/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq ripgrep openssh-client tini util-linux \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1001 --user-group --shell /bin/bash agent

RUN curl -fsSL https://mise.run | sh \
 && mv /root/.local/bin/mise /usr/local/bin/mise \
 && chmod 755 /usr/local/bin/mise

RUN runuser -u agent -- env HOME=/home/agent bash -lc "\
      curl -fsSL https://opencode.ai/install | bash -s -- --version ${OPENCODE_VERSION} --no-modify-path" \
 && /home/agent/.opencode/bin/opencode --version

# OpenCode treats a writable ~/.opencode without node_modules as a trigger for
# a background plugin install; read-only skips that while global config plugins
# still load.
RUN chmod 555 /home/agent/.opencode

COPY agent/entrypoint.sh /usr/local/bin/agent-entrypoint
COPY agent/git-credential-forge /usr/local/bin/git-credential-forge
COPY agent/git-push /usr/local/bin/git-push
RUN chmod 755 /usr/local/bin/agent-entrypoint /usr/local/bin/git-credential-forge /usr/local/bin/git-push

WORKDIR /workspace
EXPOSE 4096 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS -u "opencode:${OPENCODE_SERVER_PASSWORD}" "http://127.0.0.1:${OPENCODE_PORT}/global/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agent-entrypoint"]
