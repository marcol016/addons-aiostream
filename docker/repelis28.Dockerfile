# syntax=docker/dockerfile:1.7
FROM node:20.18-bookworm-slim

LABEL org.opencontainers.image.title="repelis28-addon" \
      org.opencontainers.image.description="Stremio/AIOStreams addon for Repelis28"

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    REPELIS28_PORT=3004

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev && \
    npx playwright install --with-deps chromium chrome && \
    chmod -R 755 /ms-playwright && \
    rm -rf /var/lib/apt/lists/*

COPY common ./common
COPY addons/repelis28 ./addons/repelis28

RUN chown -R node:node /app
USER node

EXPOSE 3004

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.REPELIS28_PORT||3004)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "addons/repelis28/index.js"]