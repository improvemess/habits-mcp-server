# syntax=docker/dockerfile:1

# ---- Build stage ----
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json .npmrc ./

RUN --mount=type=secret,id=npmtoken \
    echo "//npm.pkg.github.com/:_authToken=$(cat /run/secrets/npmtoken)" >> .npmrc && \
    npm ci --ignore-scripts && \
    sed -i '/authToken/d' .npmrc

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

# ---- Production stage ----
FROM node:22-alpine AS production

ARG APP_VERSION=dev
ENV NODE_ENV=production
ENV APP_VERSION=$APP_VERSION
ENV PORT=3000
# Encrypted per-user vault files live here; mount a volume on it to keep them across restarts.
ENV DATA_DIR=/data

WORKDIR /app

RUN addgroup -S app && adduser -S app -G app

COPY package.json package-lock.json .npmrc ./

RUN --mount=type=secret,id=npmtoken \
    echo "//npm.pkg.github.com/:_authToken=$(cat /run/secrets/npmtoken)" >> .npmrc && \
    npm ci --omit=dev --ignore-scripts && \
    sed -i '/authToken/d' .npmrc

COPY --from=builder /app/dist ./dist

# The vault directory must be writable by the unprivileged user, also for a fresh named volume
# (Docker copies this directory's ownership into an empty named volume on first use).
RUN mkdir -p /data && chown app:app /data && chmod 700 /data
VOLUME /data

USER app

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://localhost:${PORT}/health" || exit 1

CMD ["node", "dist/index.js"]
