# Kiro CLI (AWS) is closed source and ships as per-arch archives from
# prod.download.cli.kiro.dev: a single glibc-linked `kiro-cli` binary that
# embeds its agent engine (a Node.js bundle with its own Node and Bun
# runtimes). The GNU archives need glibc >= 2.34 and upstream's installer only
# picks the aarch64 one from glibc 2.39, so the image uses trixie (2.41).
FROM debian:trixie-slim
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG TZ
ENV TZ="${TZ:-UTC}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gosu \
    && rm -rf /var/lib/apt/lists/*

# Containers run a fixed, baked-in version; a new image is published per
# release, so the background self-update is disabled. KIRO_SKIP_BINARY_PINNING
# stops every session from copying the ~250MB binary into the data directory
# on the persisted mount; upstream allows it when the binary stays at a fixed
# path, which it does here. KIRO_RUNTIME_DIR points the CLI at the engine
# runtime unpacked below instead of extracting it under the home directory.
# Set before the install step so the build-time runs use them too.
ENV KIRO_NO_AUTO_UPDATE=1 \
    KIRO_SKIP_BINARY_PINNING=1 \
    KIRO_RUNTIME_DIR=/usr/local/lib/kiro-cli

# Versions are plain semver (e.g. 3.14.0). Upstream's installer
# (https://cli.kiro.dev/install) resolves the current one from
# stable/latest/manifest.json, which automation reads as well. Every archive
# has its SHA256 published beside it as <archive>.sha256.
ARG KIRO_VERSION=3.14.0
ARG TARGETARCH
# hadolint ignore=DL3003
RUN case "${TARGETARCH:-amd64}" in \
        amd64) KIRO_ARCH=x86_64 ;; \
        arm64) KIRO_ARCH=aarch64 ;; \
        *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && KIRO_PKG="kirocli-${KIRO_ARCH}-linux.tar.gz" \
    && BASE_URL="https://prod.download.cli.kiro.dev/stable/${KIRO_VERSION}" \
    && mkdir -p /tmp/kiro-dl \
    && cd /tmp/kiro-dl \
    && curl -fsSL -o "${KIRO_PKG}" "${BASE_URL}/${KIRO_PKG}" \
    && KIRO_SHA256="$(curl -fsSL "${BASE_URL}/${KIRO_PKG}.sha256" | cut -c1-64)" \
    && echo "${KIRO_SHA256}  ${KIRO_PKG}" | sha256sum -c - \
    && tar -xzf "${KIRO_PKG}" \
    # The archive's install.sh --global does the same: copy bin/kiro-cli to
    # /usr/local/bin. It is not run because it also probes the host glibc.
    && install -m 755 kirocli/bin/kiro-cli /usr/local/bin/kiro-cli \
    && cd / \
    && rm -rf /tmp/kiro-dl \
    # Build-time runs keep their state, logs and temp files in one directory
    # that is removed afterwards, so nothing root-owned is left under /tmp.
    && mkdir -p /tmp/kiro-build "${KIRO_RUNTIME_DIR}" \
    && HOME=/tmp/kiro-build TMPDIR=/tmp/kiro-build kiro-cli --version \
    # Unpack the embedded engine runtime once, read-only for every runtime
    # user; fail the build if the binary no longer carries one there.
    && HOME=/tmp/kiro-build TMPDIR=/tmp/kiro-build kiro-cli _ extract-runtime \
    && test -n "$(find "${KIRO_RUNTIME_DIR}" -mindepth 1 -print -quit)" \
    && chmod -R a+rX "${KIRO_RUNTIME_DIR}" \
    && rm -rf /tmp/kiro-build

# Kiro derives all user state from HOME: ~/.kiro (settings, MCP config and MCP
# sign-ins, agents, steering, skills, sessions) and ~/.local/share/kiro-cli
# (data.sqlite3, which holds the login). VibePod mounts the agent config
# directory at /config.
ENV HOME=/config

# Set a standard terminal type so the TUI renders correctly.
ENV TERM=xterm-256color

RUN mkdir -p /config/.kiro /config/.local/share/kiro-cli /config/.agents/skills /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["kiro-cli", "chat"]
