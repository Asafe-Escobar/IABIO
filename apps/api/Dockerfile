# Production image of @crm/api. Build from the repo root:
#   docker build -f apps/api/Dockerfile -t iabio-api .
# Migrations: docker compose runs `node /app/packages/db/dist/scripts/migrate.js` with this image.
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/agent-worker/package.json apps/agent-worker/
COPY packages/agent-core/package.json packages/agent-core/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm --filter "@crm/api..." build \
  && CI=true pnpm install --frozen-lockfile --prod --offline \
  && rm -rf apps/*/src apps/*/test packages/*/src packages/*/test

FROM node:22-bookworm-slim
ENV NODE_ENV=production
COPY --from=build --chown=node:node /repo /app
WORKDIR /app/apps/api
RUN mkdir -p /data/storage && chown node:node /data/storage
ENV API_HOST=0.0.0.0 API_PORT=3001 STORAGE_DIR=/data/storage
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||3001)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
USER node
CMD ["node", "dist/index.js"]
