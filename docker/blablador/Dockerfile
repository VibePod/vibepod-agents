# bla is the command-line coding agent of Helmholtz Blablador, the LLM service
# of the Jülich Supercomputing Centre. It is a Rust binary released as per-arch
# glibc tarballs on the surak/blablador-ios GitHub releases, whose tags it
# shares with the Blablador apps. It needs glibc >= 2.34 and links libasound.
FROM debian:bookworm-slim
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG TZ
ENV TZ="${TZ:-UTC}"

# libasound2: the binary links ALSA for /voice and does not start without it,
# even though a container has no sound device. procps: bla stops background
# jobs with `kill -- -<pgid>` and checks team processes with `ps`.
# ca-certificates pulls in openssl, which checks the release signature below.
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gosu \
    libasound2 \
    procps \
    && rm -rf /var/lib/apt/lists/*

# Containers run a fixed, baked-in version; a new image is published per
# release, so bla must not look for updates on its own. A container has no
# Secret Service either: BLABLADOR_NO_KEYRING keeps the API key (and the key
# that seals sessions) in ~/.bla on the persisted mount instead of trying the
# keyring first. Set before the install step so the build-time version check
# runs with both in effect.
ENV BLA_NO_UPDATE_CHECK=1 \
    BLABLADOR_NO_KEYRING=1

# Automation passes the raw GitHub release tag (e.g. "v4.2.2"), so strip any
# leading "v" before composing the download URL. The download is checked the
# way upstream's install.sh checks it: SHA256SUMS.txt must carry the release
# key's Ed25519 signature (the same public key is pinned in install.sh and in
# bla's own updater), and the tarball must match its line in that file.
ARG BLA_VERSION=4.2.2
ARG TARGETARCH
# hadolint ignore=DL3003
RUN case "${TARGETARCH:-amd64}" in \
        amd64) BLA_ARCH=x86_64 ;; \
        arm64) BLA_ARCH=arm64 ;; \
        *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && BLA_VERSION="${BLA_VERSION#v}" \
    && BLA_NAME="Blablador-${BLA_VERSION}-bla-linux-${BLA_ARCH}" \
    && BASE_URL="https://github.com/surak/blablador-ios/releases/download/v${BLA_VERSION}" \
    && mkdir -p /tmp/bla-dl \
    && cd /tmp/bla-dl \
    && curl -fsSL -O "${BASE_URL}/${BLA_NAME}.tar.gz" \
    && curl -fsSL -O "${BASE_URL}/SHA256SUMS.txt" \
    && curl -fsSL -O "${BASE_URL}/SHA256SUMS.txt.sig" \
    && printf '%s\n' \
        '-----BEGIN PUBLIC KEY-----' \
        'MCowBQYDK2VwAyEA3RToPfuQjc1+/aNqURGfXUvZKffOha8gGXRRA2tDZiY=' \
        '-----END PUBLIC KEY-----' > release.pem \
    && openssl base64 -d -A -in SHA256SUMS.txt.sig -out SHA256SUMS.sig.bin \
    && openssl pkeyutl -verify -pubin -inkey release.pem -rawin \
        -in SHA256SUMS.txt -sigfile SHA256SUMS.sig.bin \
    # The list covers every asset of the release; --ignore-missing checks the
    # one tarball downloaded here and still fails if it is not listed.
    && sha256sum -c --ignore-missing SHA256SUMS.txt \
    && tar -xzf "${BLA_NAME}.tar.gz" \
    && install -m 0755 "${BLA_NAME}/bla" /usr/local/bin/bla \
    && cd / \
    && rm -rf /tmp/bla-dl \
    # Fails the build if a shared library is missing. `--version` also asks
    # GitHub for the latest tag and caches it under ~/.bla: keep that out of
    # the image.
    && HOME=/tmp/bla-version bla --version \
    && rm -rf /tmp/bla-version

# bla derives its user state from HOME: ~/.bla (settings, API key, sessions,
# skills, MCP servers), ~/.local/share/blablador (memories, the store it shares
# with the Blablador desktop app) and the skill folders ~/.agents/skills and
# ~/.claude/skills. VibePod mounts the agent config directory at /config.
ENV HOME=/config

# SSL_CERT_FILE, which VibePod points at the proxy CA, makes rustls drop the
# system roots. bla's web_search and read_page tools deliberately connect past
# the proxy, so they still need them when strict network mode is off; a
# directory set next to the file keeps both.
ENV SSL_CERT_DIR=/etc/ssl/certs

# Set a standard terminal type so the TUI renders correctly.
ENV TERM=xterm-256color

RUN mkdir -p /config/.bla /config/.agents/skills /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["bla"]
