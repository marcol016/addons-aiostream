# syntax=docker/dockerfile:1.7
FROM node:20.18-bookworm-slim

LABEL org.opencontainers.image.title="vorek-addon" \
      org.opencontainers.image.description="Stremio/AIOStreams addon for Vorek"

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    VOREK_PORT=3006

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev && \
    npx playwright install --with-deps chromium && \
    chmod -R 755 /ms-playwright && \
    rm -rf /var/lib/apt/lists/*

COPY common ./common
COPY addons/vorek ./addons/vorek

RUN chown -R node:node /app
USER node

EXPOSE 3006

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.VOREK_PORT||3006)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "addons/vorek/index.js"]
