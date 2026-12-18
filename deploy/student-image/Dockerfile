ARG NODE_BASE=node:24.19.0-bookworm-slim
FROM ${NODE_BASE} AS node-runtime
FROM ghcr.io/astral-sh/uv:0.12.8 AS uv-runtime

FROM ghcr.io/coder/code-server:4.121.0

USER root
ARG DEBIAN_MIRROR
RUN if [ -n "$DEBIAN_MIRROR" ]; then sed -i "s|http://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi
ENV HOME=/root
ARG VIBE_IMAGE_VERSION=dsh-canary-20261024
ENV VIBE_IMAGE_VERSION=${VIBE_IMAGE_VERSION}
LABEL org.opencontainers.image.title="Vibe Coding Portable Runtime" \
      org.opencontainers.image.version="${VIBE_IMAGE_VERSION}" \
      org.opencontainers.image.description="Portable code-server classroom runtime with optional remote bootstrap"

# Host keys must be unique to each deployed container, not shared by every
# copy of the exported image. vibe-prepare-sshd creates missing keys at run time.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates bubblewrap nano procps build-essential python3 \
      openssh-server sudo \
    && chmod 0440 /etc/sudoers.d/nopasswd \
    && visudo -cf /etc/sudoers \
    && rm -f /etc/ssh/ssh_host_* \
    && rm -rf /var/lib/apt/lists/*

# Harness 原生依赖必须与执行它的 Node ABI 一致。code-server 继续使用自身
# 运行时；学生终端中的 CLI 使用官方 Node 24。
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/bin/npm /usr/local/bin/npm
COPY --from=node-runtime /usr/local/bin/npx /usr/local/bin/npx
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN npm install -g @anthropic-ai/claude-code@2.1.309 --registry=https://registry.npmmirror.com/ \
    && npm install -g @openai/codex@0.164.0 --registry=https://registry.npmmirror.com/

# DeepSeek Harness requires Node >=22.19 and pnpm 10+. Pin the classroom
# toolchain so a later npm release cannot silently change the student image.
# Separate cached layers make the large dependency closure resilient to one
# transient registry failure.
RUN --mount=type=cache,target=/root/.npm \
    npm install -g pnpm@11.22.0 --registry=https://registry.npmmirror.com/ \
      --fetch-retries=8 --fetch-timeout=300000
COPY --from=node-runtime /usr/local/include/node /usr/local/include/node
RUN --mount=type=cache,target=/root/.npm \
    npm_config_nodedir=/usr/local npm install -g --before=2026-09-10T08:00:00Z @deepseek-ai/dsh@0.1.5-rc.1 --registry=https://registry.npmjs.org/ \
      --fetch-retries=8 --fetch-timeout=300000
# Resolve nested dependencies for the pinned Harness release.
RUN cd /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai && \
    for m in dsh-llm-pi-ai dsh-storage-json dsh-web-search-deepseek dsh-sandbox-local; do \
      if [ ! -e "$m" ]; then ln -s "dsh-base/node_modules/@deepseek-ai/$m" "$m"; fi; \
    done && if [ ! -e dsh-code-runtime-worker-thread ]; then \
      ln -s dsh-web-app/node_modules/@deepseek-ai/dsh-code-runtime-worker-thread dsh-code-runtime-worker-thread; fi
RUN cd /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai && \
    archive="$(npm pack --ignore-scripts --silent --registry=https://registry.npmjs.org/ @deepseek-ai/cordis-plugin-include@1.0.7)" && \
    mv cordis-plugin-include /opt/cordis-plugin-include-original && mkdir cordis-plugin-include && \
    tar xzf "$archive" -C cordis-plugin-include --strip-components=1 && \
    node --input-type=module -e "await import('@deepseek-ai/dsh-agent-presets');await import('@deepseek-ai/dsh-sandbox-local')"
RUN --mount=type=cache,id=vibe-dsh-tui-npm,target=/root/.npm \
    npm install -g --prefix /opt/dsh-tui \
      @deepseek-harness-tui/dsh-tui@0.10.1 --registry=https://registry.npmmirror.com/ \
      --legacy-peer-deps --fetch-retries=8 --fetch-timeout=300000 \
    && mkdir -p /usr/local/lib/node_modules/@deepseek-harness-tui \
    && ln -s /opt/dsh-tui/lib/node_modules/@deepseek-harness-tui/dsh-tui \
      /usr/local/lib/node_modules/@deepseek-harness-tui/dsh-tui \
    && ln -s /opt/dsh-tui/bin/dsh-tui /usr/local/bin/dsh-tui-real \
    && npm config set registry https://registry.npmmirror.com/ --location=global
COPY link-dsh-tui-peers.mjs /tmp/link-dsh-tui-peers.mjs
RUN node /tmp/link-dsh-tui-peers.mjs && rm /tmp/link-dsh-tui-peers.mjs
COPY patch-dsh-search.mjs /tmp/patch-dsh-search.mjs
RUN node /tmp/patch-dsh-search.mjs && rm /tmp/patch-dsh-search.mjs

# 为教学环境创建默认启用的共享虚拟环境。这个独立层放在 Node 工具链之后，
# 调整 Python 库时不会让体积较大的 Harness 依赖重新安装。
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3-pip python3-venv python-is-python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv-runtime /uv /uvx /usr/local/bin/
RUN python3 -m venv /opt/python
ENV VIRTUAL_ENV=/opt/python \
    PATH=/opt/python/bin:${PATH} \
    PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple \
    UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple \
    UV_LINK_MODE=copy
COPY python-env.sh /etc/profile.d/vibe-python.sh
RUN --mount=type=cache,target=/root/.cache/uv \
    uv pip install \
      Pillow==12.3.0 \
      numpy==2.5.2 \
      opencv-python-headless==5.0.0.93 \
      requests==2.34.2

RUN mkdir -p /opt/vibe
ARG HARNESS_PROFILE=dsh-lab.patch.yml
COPY ${HARNESS_PROFILE} /opt/vibe/dsh-lab.patch.yml
COPY dsh-tui-profile /opt/vibe/dsh-tui-profile
COPY dsh-web-proxy.mjs /opt/vibe/dsh-web-proxy.mjs
COPY dsh-tui-wrapper.sh /usr/local/bin/dsh-tui
COPY dsh-web-wrapper.sh /usr/local/bin/dsh-web
COPY vibe-bootstrap.mjs /usr/local/bin/vibe-bootstrap
COPY vibe-code-server.sh /usr/local/bin/vibe-code-server
COPY vibe-prepare-sshd.sh /usr/local/bin/vibe-prepare-sshd
COPY vibe-sshd.sh /usr/local/bin/vibe-sshd
COPY vibe-entrypoint.sh /usr/local/bin/vibe-entrypoint
COPY code-server-settings.json /opt/vibe/code-server-settings.json
RUN chmod 0755 /usr/local/bin/dsh-tui /usr/local/bin/dsh-web \
      /usr/local/bin/vibe-bootstrap /usr/local/bin/vibe-code-server \
      /usr/local/bin/vibe-prepare-sshd /usr/local/bin/vibe-sshd \
      /usr/local/bin/vibe-entrypoint

WORKDIR /workspace

RUN install -d -o coder -g coder -m 0700 /home/coder/.ssh

# Classroom workspaces do not use cloud accounts or the built-in AI surface.
# Seed both possible homes because portable deployments may override USER/CMD.
RUN install -d -m 0700 /root/.local/share/code-server/User /home/coder/.local/share/code-server/User \
    && install -m 0600 /opt/vibe/code-server-settings.json /root/.local/share/code-server/User/settings.json \
    && install -o coder -g coder -m 0600 /opt/vibe/code-server-settings.json /home/coder/.local/share/code-server/User/settings.json \
    && rm -rf \
      /usr/lib/code-server/lib/vscode/extensions/github-authentication \
      /usr/lib/code-server/lib/vscode/extensions/microsoft-authentication

RUN mkdir -p ${HOME}/.codex
COPY codex-config.toml /opt/vibe/codex-config.default.toml
COPY claude-config.json ${HOME}/.claude.json

EXPOSE 22 8080 3081

# 默认保持与现有实验平台兼容（auth=none）；独立部署必须通过 Bootstrap
# 设置 VIBE_CODE_SERVER_AUTH=password，或置于可信鉴权反向代理之后。
ENTRYPOINT ["/usr/local/bin/vibe-entrypoint"]
CMD ["/usr/local/bin/vibe-code-server"]
