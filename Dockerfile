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

WORKDIR /app

RUN addgroup -S app && adduser -S app -G app

COPY package.json package-lock.json .npmrc ./

RUN --mount=type=secret,id=npmtoken \
    echo "//npm.pkg.github.com/:_authToken=$(cat /run/secrets/npmtoken)" >> .npmrc && \
    npm ci --omit=dev --ignore-scripts && \
    sed -i '/authToken/d' .npmrc

COPY --from=builder /app/dist ./dist

USER app

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://localhost:${PORT}/health" || exit 1

CMD ["node", "dist/index.js"]
