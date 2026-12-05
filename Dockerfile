# One image for every Node process (services, workers, simulators, tools, tests).
# Node runs the TypeScript sources directly (type stripping), so there is no compile step.
FROM node:26-slim

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN npm install -g pnpm@12.14.0 && npm cache clean --force

WORKDIR /app

# Dependencies first, keyed on the lockfile, so source edits reuse the cached layer.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch

COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --offline --frozen-lockfile

# The React app is built into apps/web/dist and served by the gateway.
RUN pnpm --filter @ph/web build

ENV NODE_ENV=production
USER node
CMD ["node", "services/gateway/src/main.ts"]
