# Amp (Sourcegraph) is closed source. The npm package @ampcode/cli is a thin
# wrapper whose postinstall hardlinks a self-contained binary (Bun runtime
# embedded, glibc-linked) from the per-platform optional dependency
# @ampcode/cli-linux-{x64,arm64} into place. Node stays in the image for that
# install step, for npx-launched MCP servers and for the ACP adapter.
FROM node:22-slim

ARG TZ
ENV TZ="${TZ:-UTC}"

# Amp runs the system `rg` when one is on PATH and otherwise downloads its own
# copy into ~/.cache/amp on first use.
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gosu \
    ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Containers run a fixed, baked-in version; a new image is published per
# release, so the CLI's update check and background self-update are disabled.
# Set before the install step so the build-time run uses it too.
ENV AMP_SKIP_UPDATE_CHECK=1

# Versions look like 0.0.<unix time>-g<commit> (e.g. 0.0.1798228844-ge5ef54).
# The package was renamed from @sourcegraph/amp, which is now an alias that
# lags behind; automation tracks @ampcode/cli and bumps this pin.
ARG AMP_VERSION=0.0.1798228844-ge5ef54
# The wrapper's bin entry is a stub that fails until the postinstall has placed
# the native binary, so the --version run fails the build if it did not.
# Build-time runs keep their logs and temp files in one directory that is
# removed afterwards.
RUN npm install -g "@ampcode/cli@${AMP_VERSION}" \
    && mkdir -p /tmp/amp-build \
    && HOME=/tmp/amp-build TMPDIR=/tmp/amp-build amp --version \
    && rm -rf /tmp/amp-build

# Amp derives all user state from HOME: ~/.config/amp (settings.json, skills,
# plugins, global AGENTS.md), ~/.local/share/amp (secrets.json with the login
# and API keys) and ~/.cache/amp (logs). Threads are stored on ampcode.com.
# VibePod mounts the agent config directory at /config.
ENV HOME=/config
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV TERM=xterm-256color

RUN mkdir -p /config/.config/amp /config/.local/share/amp /config/.cache/amp /config/.agents/skills /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["amp"]
