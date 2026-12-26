FROM node:22-bookworm-slim AS builder

WORKDIR /build
COPY package.json package-lock.json build.mjs ./
COPY src/ ./src/
RUN npm ci && npm run build

FROM node:22-bookworm-slim

LABEL org.opencontainers.image.title="Trishula Command Web" \
      org.opencontainers.image.description="Topological force-directed MCP App mission control for live AI conversations, OS daemons, and SDLC stage rollups." \
      org.opencontainers.image.url="https://trishulasoftware.github.io" \
      org.opencontainers.image.source="https://github.com/TrishulaSoftware/trishula-command-web" \
      org.opencontainers.image.vendor="Trishula Software" \
      org.opencontainers.image.authors="Cliff Finneyfrock" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY --from=builder /build/dist ./dist
COPY plugin.json mcp_config.json README.md LICENSE SECURITY.md ./
COPY assets/ ./assets/
COPY skills/ ./skills/

RUN chown -R node:node /app
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "-e", "const fs=require('fs'); process.exit(fs.existsSync('/app/dist/server.cjs') && fs.existsSync('/app/dist/app.html') ? 0 : 1)"]

ENTRYPOINT ["node", "/app/dist/server.cjs"]
