# syntax=docker/dockerfile:1

# ==========================================
# Stage 1: Build web (SPA) & selfhost bundle
# ==========================================
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY worker/package.json ./worker/package.json
COPY web/package.json ./web/package.json
COPY selfhost/package.json ./selfhost/package.json

RUN npm ci

COPY shared ./shared
COPY worker ./worker
COPY web ./web
COPY selfhost ./selfhost

# Default same-origin API base for single-container self-hosting
ARG VITE_API_BASE=""
ENV VITE_API_BASE=${VITE_API_BASE}

RUN npm --workspace=web run build && npm --workspace=selfhost run build

# ==========================================
# Stage 2: Minimal production runtime
# ==========================================
FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    STATIC_DIR=/app/web/dist \
    MIGRATION_SQL_PATH=/app/worker/migrations/0001_init.sql

# Install only production dependencies for @opendrive/selfhost
COPY package.json package-lock.json ./
COPY worker/package.json ./worker/package.json
COPY web/package.json ./web/package.json
COPY selfhost/package.json ./selfhost/package.json

RUN npm ci --omit=dev --workspace=selfhost && npm cache clean --force

# Copy compiled artifacts & SQLite migration
COPY --from=builder /app/selfhost/dist/server.mjs ./selfhost/dist/server.mjs
COPY --from=builder /app/web/dist ./web/dist
COPY --from=builder /app/worker/migrations/0001_init.sql ./worker/migrations/0001_init.sql

RUN mkdir -p /data && chown -R node:node /app /data

USER node

EXPOSE 8787

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "selfhost/dist/server.mjs"]
