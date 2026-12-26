# Goose is a Rust agent released as per-arch tarballs on GitHub: a single
# glibc-linked `goose` binary (glibc >= 2.28, libstdc++ and libgcc_s) that
# embeds its built-in extensions and uses rustls, so bookworm covers both
# architectures without extra libraries.
FROM debian:bookworm-slim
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

# Automation passes the raw GitHub release tag (e.g. "v1.64.0"), so strip any
# leading "v" before composing the download URL. Upstream's installer
# (download_cli.sh) fetches the same archive and publishes no checksums for it;
# the releases carry GitHub build-provenance attestations instead.
ARG GOOSE_VERSION=1.64.0
ARG TARGETARCH
RUN case "${TARGETARCH:-amd64}" in \
        amd64) GOOSE_ARCH=x86_64 ;; \
        arm64) GOOSE_ARCH=aarch64 ;; \
        *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && GOOSE_TAG="v${GOOSE_VERSION#v}" \
    && mkdir -p /tmp/goose-dl \
    && curl -fsSL "https://github.com/aaif-goose/goose/releases/download/${GOOSE_TAG}/goose-${GOOSE_ARCH}-unknown-linux-gnu.tar.gz" \
        | tar -xzf - -C /tmp/goose-dl \
    # The archive holds just the binary at its root; fail the build if the
    # layout moved.
    && install -m 755 /tmp/goose-dl/goose /usr/local/bin/goose \
    && rm -rf /tmp/goose-dl \
    # Every run, even --version, writes a log under ~/.local/state/goose, so
    # the build-time check uses a throwaway home.
    && HOME=/tmp/goose-version goose --version \
    && rm -rf /tmp/goose-version

# Goose derives all user state from HOME: ~/.config/goose (config.yaml with
# provider, model and extensions, secrets.yaml, permissions, prompts, recipes,
# provider sign-ins), ~/.local/share/goose (the sessions database) and
# ~/.local/state/goose (logs, input history). Skills are read from
# ~/.agents/skills. VibePod mounts the agent config directory at /config.
ENV HOME=/config

# Set a standard terminal type so the TUI renders correctly.
ENV TERM=xterm-256color

# Without this goose stores provider API keys in the OS keyring, which a
# container does not have. Any value disables it; keys then go to
# ~/.config/goose/secrets.yaml (mode 0600) on the persisted mount.
ENV GOOSE_DISABLE_KEYRING=1

# /etc/goose/config.yaml is not created: goose treats any existing config file
# as "configured" and would then skip its first-run provider setup.
RUN mkdir -p /config/.config/goose /config/.local/share/goose \
    /config/.local/state/goose /config/.agents/skills /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["goose"]
