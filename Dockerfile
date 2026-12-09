FROM node:22.23.4-trixie AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json

RUN npm ci

COPY server server
COPY web web
COPY README.md ./

RUN npm run build && npm prune --omit=dev --workspaces --include-workspace-root

FROM node:22.23.4-trixie-slim AS runtime

ENV NODE_ENV=production

WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
# The agent builds the one-click installer hands out (AGENT_BINARY_DIR to move
# them elsewhere). Without them the panel falls back to GitHub/Gitee.
COPY agent/bin ./agent/bin

WORKDIR /app/server

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/index.js"]
