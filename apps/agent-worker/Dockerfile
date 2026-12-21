# Production image of @crm/agent-worker. Build from the repo root:
#   docker build -f apps/agent-worker/Dockerfile -t iabio-agent-worker .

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
RUN pnpm --filter "@crm/agent-worker..." build \
  && CI=true pnpm install --frozen-lockfile --prod --offline \
  && rm -rf apps/*/src apps/*/test packages/*/src packages/*/test

FROM node:22-bookworm-slim
ENV NODE_ENV=production
COPY --from=build --chown=node:node /repo /app
WORKDIR /app/apps/agent-worker
# No HTTP server: healthy while Redis answers (the queues it consumes).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node --input-type=module -e "import {Redis} from 'ioredis'; const r=new Redis(process.env.REDIS_URL,{lazyConnect:true,maxRetriesPerRequest:1}); r.connect().then(()=>r.ping()).then(()=>process.exit(0),()=>process.exit(1))"
USER node
CMD ["node", "dist/index.js"]
