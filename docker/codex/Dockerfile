FROM node:22-slim

RUN apt-get update && apt-get install -y \
    git \
    ca-certificates \
    bash \
    socat \
    procps \
    && rm -rf /var/lib/apt/lists/*

ARG CODEX_VERSION=0.180.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}"

RUN mkdir -p /codex /workspace

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["codex"]
