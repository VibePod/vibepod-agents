FROM node:22-slim

RUN apt-get update && apt-get install -y \
    git \
    ca-certificates \
    bash \
    socat \
    procps \
    && rm -rf /var/lib/apt/lists/*

# npm skips a platform binary it cannot install without failing, which left
# 2026.12.1 starting only the wrapper (#34). Running the CLI fails the build
# instead; CODEX_HOME points at a missing directory so nothing is written.
RUN npm install -g @openai/codex \
    && CODEX_HOME=/nonexistent codex --version

RUN mkdir -p /codex /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["codex"]
