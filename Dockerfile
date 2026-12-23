FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS builder

ARG TARGETARCH
RUN test "$TARGETARCH" = arm64

ENV CI=true \
    DEBIAN_FRONTEND=noninteractive \
    PYTHON=/usr/bin/python3 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    PNPM_UPDATE_NOTIFIER=false \
    DO_NOT_TRACK=1

# Build-time toolchain required for native node-pty compilation and pnpm patch handling.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       ca-certificates \
       g++ \
       git \
       make \
       python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY package.json pnpm-workspace.yaml ./
RUN npm install -g --no-audit --no-fund \
      "$(node -p "require('./package.json').packageManager")" \
      "vite-plus@$(sed -nE 's/^  vite-plus: ([0-9.]+)$/\1/p' pnpm-workspace.yaml)" \
  && pnpm --version && vp --version

COPY apps apps
COPY packages packages
COPY assets assets
COPY infra infra
COPY oxlint-plugin-t3code oxlint-plugin-t3code
COPY patches patches
COPY scripts scripts
COPY .pnpmfile.cjs pnpm-lock.yaml vite.config.ts tsconfig.*.json t3.json LICENSE ./
RUN vp install --frozen-lockfile --filter=@t3tools/monorepo --filter=t3... \
      --filter=@t3tools/web... --filter=@t3tools/scripts...
COPY native/libghostty-vt/LICENSE native/libghostty-vt/LICENSE
COPY third-party-licenses.config.json ./
COPY third-party-licenses third-party-licenses
RUN --network=none T3CODE_WEB_SOURCEMAP=0 vp run --filter @t3tools/web --filter t3 build
COPY packaging/container/stage.mjs packaging/container/stage.mjs
RUN --network=none node packaging/container/stage.mjs

FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS jj
ADD --checksum=sha256:70e76772b37f5ef6bab8f896958b9bff9c9ace880b7219f7ca22a31887603dd9 \
    https://github.com/jj-vcs/jj/releases/download/v0.48.0/jj-v0.48.0-aarch64-unknown-linux-musl.tar.gz /tmp/jj.tar.gz
RUN --network=none mkdir /out && tar -xzf /tmp/jj.tar.gz -C /out

FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS runtime

# T3 Code's Set up installs Claude Code and Codex into the persistent home with curl. Keep Claude Code
# out of this public image: its licence reserves all rights. ps finds leftover agent processes.
# Keep Perl for Git. Remove extension headers in the install layer to avoid shipping build-only sources.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git procps \
  && rm -f /usr/lib/aarch64-linux-gnu/perl/*/CORE/*.h \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10001 --system t3 \
  && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/t3 --shell /bin/sh t3 \
  && install -d -o 10001 -g 10001 -m 0755 /home/t3/.t3 /workspaces \
  && rm -rf \
       /usr/local/lib/node_modules/npm \
       /usr/local/bin/npm \
       /usr/local/bin/npx \
       /usr/local/bin/corepack \
       /usr/local/bin/yarn \
       /usr/local/bin/yarnpkg \
       /opt/yarn*

COPY --from=jj --chown=0:0 /out/jj /usr/local/bin/jj
COPY --from=jj --chown=0:0 /out/LICENSE /usr/share/doc/jj/LICENSE
COPY --from=builder --chown=0:0 /out/opt/t3 /opt/t3

# Keep loopback by default. A pod can supply its private IP via the downward API.
# The writable home goes last on PATH so it cannot shadow the image's tools.
ENV NODE_ENV=production \
    PATH=$PATH:/home/t3/.local/bin \
    T3CODE_HOST=127.0.0.1 \
    HOME=/home/t3 \
    XDG_CONFIG_HOME=/home/t3/.config \
    XDG_CACHE_HOME=/home/t3/.cache \
    XDG_DATA_HOME=/home/t3/.local/share \
    XDG_STATE_HOME=/home/t3/.local/state \
    TMPDIR=/tmp \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    DO_NOT_TRACK=1

WORKDIR /workspaces
USER 10001:10001

EXPOSE 3773

# Foreground serve prints pairing credentials to stdout. Keep stderr and deliver signals directly to Node.
CMD ["sh", "-c", "exec node /opt/t3/apps/server/dist/bin.mjs serve --port 3773 --base-dir /home/t3/.t3 >/dev/null"]
