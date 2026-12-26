# Aider is a pure-Python agent (aider-chat on PyPI). Its releases pin every
# dependency exactly and require Python >= 3.10 and < 3.13; all of them ship
# wheels for amd64 and arm64, so nothing is compiled here.
FROM python:3.12-slim

ARG TZ
ENV TZ="${TZ:-UTC}"

# Aider drives git through GitPython, which needs the git binary.
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    git \
    gosu \
    && rm -rf /var/lib/apt/lists/*

# uv installs Aider into an isolated tool environment and links `aider` into
# /usr/local/bin, so the command stays on PATH for whatever HOME the container
# runs with. The image's own Python must be used: a Python downloaded by uv
# would land in root's home, out of reach of the mapped runtime user.
COPY --from=ghcr.io/astral-sh/uv:0.11.32 /uv /usr/local/bin/uv

ENV UV_TOOL_DIR=/opt/uv/tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_LINK_MODE=copy \
    UV_NO_CACHE=1 \
    UV_PYTHON_DOWNLOADS=never

# Containers run a fixed, baked-in version; a new image is published per
# release, so Aider must not check PyPI and offer a pip self-upgrade.
# Analytics are off too: the opt-in question would otherwise block headless
# runs, and --yes-always would answer it with yes on the user's behalf.
ENV AIDER_CHECK_UPDATE=false \
    AIDER_ANALYTICS=false

# Aider commits its edits. When git has no identity it writes the placeholder
# "Your Name <you@example.com>" into the repository's own .git/config, which
# lives in the mounted workspace and would outlast the container. A
# system-level identity is the lowest-precedence fallback: one set in the
# repository or in ~/.gitconfig (or ~/.config/git/config) on the persisted
# mount still wins, and the entrypoint hands those over to the runtime user.
RUN git config --system user.name "VibePod" \
    && git config --system user.email "vibepod@users.noreply.github.com"

# Bytecode is compiled at install time: the runtime user cannot write
# __pycache__ into the root-owned tool environment, and Aider imports a lot.
ARG AIDER_VERSION=0.86.2
RUN uv tool install --compile-bytecode "aider-chat==${AIDER_VERSION}" \
    && chmod -R a+rX /opt/uv \
    && aider --version

# Aider keeps its user state under HOME: ~/.aider (OpenRouter OAuth key,
# analytics id, model metadata caches), plus the optional ~/.aider.conf.yml,
# ~/.env and model settings files. VibePod mounts the agent config directory
# at /config. Chat and input history stay in the project's git root.
ENV HOME=/config

# Set a standard terminal type so the prompt_toolkit UI renders correctly.
ENV TERM=xterm-256color

RUN mkdir -p /config/.aider /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["aider"]
