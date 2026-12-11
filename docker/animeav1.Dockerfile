# syntax=docker/dockerfile:1.7
FROM node:20.18-alpine

LABEL org.opencontainers.image.title="animeav1-addon" \
      org.opencontainers.image.description="Stremio/AIOStreams addon for AnimeAV1"

ENV NODE_ENV=production \
    ANIMEAV1_PORT=3002

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev

COPY common ./common
COPY addons/animeav1 ./addons/animeav1

RUN chown -R node:node /app
USER node

EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ANIMEAV1_PORT||3002)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "addons/animeav1/index.js"]