FROM node:22-slim

# Install runtime dependencies
RUN apt-get update && apt-get install -y \
    git \
    ca-certificates \
    bash \
    && rm -rf /var/lib/apt/lists/*

# Install auggie CLI
ARG AUGGIE_VERSION=1.3.1
RUN npm install -g "@augmentcode/auggie@${AUGGIE_VERSION}"

# Create directories for config and workspace
RUN mkdir -p /auggie /workspace

# Copy entrypoint script
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

CMD ["auggie"]
