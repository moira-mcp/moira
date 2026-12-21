# syntax=docker/dockerfile:1

# This Dockerfile is the sole application build/runtime contract. Downstream
# compositions may extend its `runtime` target without recompiling application
# packages.

# ===================================
# Keep native modules and Node on the same musl release as the runtime.
# ===================================
ARG ALPINE_VERSION=3.25
FROM node:24-alpine${ALPINE_VERSION} AS core

WORKDIR /app

# ===================================
# Native dependency build tools - excluded from runtime
# ===================================
FROM core AS dependency-build

# Native modules fall back to compilation when a prebuilt binary is unavailable.
RUN apk add --no-cache python3 make g++

# ===================================
# Base stage - dependencies
# ===================================
FROM dependency-build AS build-deps

# Copy package files for dependency resolution
COPY package*.json ./
COPY tsconfig*.json ./
COPY packages/workflow-engine/package.json ./packages/workflow-engine/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY packages/web-backend/package.json ./packages/web-backend/
COPY packages/web-frontend/package.json ./packages/web-frontend/
COPY packages/shared/package.json ./packages/shared/
COPY packages/docs/package.json ./packages/docs/
COPY packages/workspace-service/package.json ./packages/workspace-service/

# Install dependencies with BuildKit cache mount. `npm ci` reproduces the lock
# file exactly, so an unchanged lock yields an identical layer and the build
# stages below stay cached.
RUN --mount=type=cache,target=/root/.npm \
    npm ci

# Copy library packages (needed by all)
FROM build-deps AS base
COPY packages/shared/ ./packages/shared/
COPY packages/workflow-engine/ ./packages/workflow-engine/

# ===================================
# Frontend build stage
# ===================================
FROM base AS frontend-build

# BUILD_ID used to separate cache between different build contexts (local/staging/prod)
ARG BUILD_ID=default
ARG MOIRA_HOST=localhost:8080
# Web UI base path: "/" (default, self-host) or "/app" (our hosted deploy).
# webpack reads APP_BASE_PATH via DefinePlugin to derive route prefix + publicPath.
ARG APP_BASE_PATH=/
ENV MOIRA_HOST=${MOIRA_HOST}
ENV APP_BASE_PATH=${APP_BASE_PATH}
COPY packages/web-frontend/ ./packages/web-frontend/
RUN --mount=type=cache,id=webpack-${BUILD_ID},target=/app/packages/web-frontend/node_modules/.cache/webpack \
    npx tsc --noEmit --project packages/web-frontend/tsconfig.json && \
    cd packages/web-frontend && npx webpack --mode production

# ===================================
# Docs build stage (Starlight static site → served at /docs)
# ===================================
FROM base AS docs-build

ARG BUILD_ID=default
ARG MOIRA_HOST=localhost:8080
ARG CONTACT_EMAIL=support@localhost
ARG STATIC_ARTIFACTS_DOMAIN=static.localhost:8080
ENV MOIRA_HOST=${MOIRA_HOST}
ENV CONTACT_EMAIL=${CONTACT_EMAIL}
ENV STATIC_ARTIFACTS_DOMAIN=${STATIC_ARTIFACTS_DOMAIN}
# astro.config reads these explicit, non-secret build values to resolve the
# MCP/static URLs baked into documentation pages.
COPY packages/mcp-server/ ./packages/mcp-server/
COPY packages/docs/ ./packages/docs/
COPY config/prompts/systemPrompt.md ./config/prompts/systemPrompt.md
RUN --mount=type=cache,id=astro-docs-${BUILD_ID},target=/app/packages/docs/node_modules/.astro \
    cd packages/docs && npx astro build

# ===================================
# Backend build stage
# ===================================
FROM base AS backend-build

COPY packages/web-backend/ ./packages/web-backend/
COPY packages/mcp-server/ ./packages/mcp-server/
COPY packages/workspace-service/ ./packages/workspace-service/
COPY scripts/*.ts ./scripts/
RUN ./node_modules/.bin/tsc --project tsconfig.runtime.json && \
    chmod +x dist/packages/mcp-server/src/server.js dist/packages/mcp-server/src/cli.js

# ===================================
# Runtime dependencies stage
# ===================================
# Generate the deployable package exports and operator commands separately
# from the source workspaces. npm ci still verifies the repository lock.
FROM build-deps AS runtime-deps
COPY scripts/build-runtime-manifests.js ./scripts/
RUN --mount=type=cache,target=/root/.npm \
    node scripts/build-runtime-manifests.js /runtime

# ===================================
# Final stage
# ===================================
FROM alpine:${ALPINE_VERSION} AS runtime
WORKDIR /app
ENV MCP_PORT=3000 WEB_BACKEND_PORT=3001 WEB_FRONTEND_PORT=3002
RUN apk add --no-cache libstdc++ curl nginx supervisor netcat-openbsd font-dejavu sqlite
# npm run is the public reconciliation and downgrade interface.
COPY --from=core /usr/local/bin/node /usr/local/bin/node
COPY --from=core /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

# MCP Registry: proves this image belongs to the published server entry.
LABEL io.modelcontextprotocol.server.name="io.github.moira-mcp/moira"

COPY --from=runtime-deps /runtime/node_modules ./node_modules
COPY --from=runtime-deps /runtime/packages ./packages
COPY --from=runtime-deps /runtime/package.json ./
COPY --from=backend-build /app/dist/ ./
COPY packages/workflow-engine/src/schemas/ ./packages/workflow-engine/src/schemas/
COPY packages/mcp-server/src/help/content/ ./packages/mcp-server/src/help/content/
COPY packages/web-backend/drizzle/ ./packages/web-backend/drizzle/

# Copy frontend builds from build stages
COPY --from=frontend-build /app/packages/web-frontend/dist ./packages/web-frontend/dist

# Copy prompt files for migration
COPY config/prompts/ ./config/prompts/

# Ship only the public self-host defaults. Runtime env/Compose values override
# this file, and private compositions may replace it in their own private layer.
COPY .env.example .env

# Web UI base path for the backend at runtime (server.ts OAuth redirect, email
# callback URLs). Must match the value used to build the frontend above.
ARG APP_BASE_PATH=/
ENV APP_BASE_PATH=${APP_BASE_PATH}

# Build metadata - written to file for runtime inspection
ARG BUILD_ID=default
ARG GIT_COMMIT=unknown
ARG BUILD_TIME=unknown
ARG RELEASE_VERSION=""
RUN node --input-type=module <<'NODE'
import { writeFileSync } from "node:fs";
import { getBuildInfo } from "./packages/shared/src/config/build-info.js";

const { GIT_COMMIT, BUILD_TIME, BUILD_ID, APP_BASE_PATH, RELEASE_VERSION } = process.env;
const lines = [
  `commit: ${GIT_COMMIT}`,
  `build_time: ${BUILD_TIME}`,
  `build_id: ${BUILD_ID}`,
  `app_base_path: ${APP_BASE_PATH}`,
  "configuration: runtime-env",
];
if (RELEASE_VERSION) lines.push(`release: ${RELEASE_VERSION}`);
if (lines.some(line => /[\r\n\u2028\u2029]/.test(line))) throw new Error("Multiline build metadata");
writeFileSync("/app/BUILD_INFO", lines.join("\n") + "\n");

// A release image must identify itself through the same reader as the running services.
if (RELEASE_VERSION) {
  const info = getBuildInfo();
  if (BUILD_ID !== "public" || info.commit !== GIT_COMMIT || info.release !== RELEASE_VERSION) {
    throw new Error("Invalid release build metadata");
  }
}
NODE

COPY scripts/create-workflow-schema.sql ./scripts/
COPY --chmod=755 scripts/health-check.sh scripts/startup-ready.sh scripts/wait-for-init.sh \
    scripts/init-database.sh scripts/container-entrypoint.sh scripts/self-host-startup-guard.sh \
    scripts/sqlite-online-backup.sh ./scripts/
COPY workflows/production/ ./workflows/production/

# Setup nginx for static files. Web UI dist destination depends on APP_BASE_PATH:
#   "/"    (self-host) → /var/www/html/      (Web UI at root, no brand landing)
#   "/app" (composed distribution) → /var/www/html/app/ (Web UI under /app;
#           the downstream image may overlay its own root content)
RUN mkdir -p /var/www/html /app/source-maps && \
    if [ "${APP_BASE_PATH}" = "/" ]; then WEBUI_DEST=/var/www/html; else WEBUI_DEST=/var/www/html/app; fi && \
    mkdir -p "${WEBUI_DEST}" && \
    # Copy frontend dist (Web UI) excluding .map files to the web root (or /app)
    find packages/web-frontend/dist -type f ! -name '*.map' -exec cp {} "${WEBUI_DEST}/" \; && \
    # Copy .map files to private source-maps directory for error analysis
    find packages/web-frontend/dist -name '*.map' -exec cp {} /app/source-maps/ \;

# Copy favicon files for nginx serving
COPY config/favicon/ /var/www/html/favicon/

# Copy the built Starlight docs site into the web root. The docs build already
# emits the `/docs/` (and `/ru/docs/`) URL structure (Starlight nested folder
# pattern), so its dist contains a `docs/` dir served by nginx at /docs.
COPY --from=docs-build /app/packages/docs/dist/ /var/www/html/

# Create required directories
RUN mkdir -p \
    data \
    .graph-storage/executions \
    /var/log/supervisor \
    /var/log/app \
    /etc/supervisor/conf.d \
    /run/nginx

# Copy configuration files.
# nginx: ship both mode configs, select one by APP_BASE_PATH (COPY can't pick a
# source from an ARG reliably, so COPY both then cp the chosen one).
#   "/"    → nginx-root.conf (Web UI at /, no landing)
#   "/app" → nginx-app.conf  (Web UI under /app, landing at /)
COPY config/nginx-root.conf /etc/nginx/conf-variants/nginx-root.conf
COPY config/nginx-app.conf /etc/nginx/conf-variants/nginx-app.conf
RUN if [ "${APP_BASE_PATH}" = "/" ]; then \
        cp /etc/nginx/conf-variants/nginx-root.conf /etc/nginx/http.d/default.conf; \
    else \
        cp /etc/nginx/conf-variants/nginx-app.conf /etc/nginx/http.d/default.conf; \
    fi
COPY config/supervisord.conf /etc/supervisor/conf.d/supervisord.conf

# Expose nginx unified port and internal metrics port
EXPOSE 80 9090

# Health check: use internal metrics server for reliable health checking
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD curl -f http://localhost:9090/health || exit 1

# Reset the per-container startup generation before Supervisor can spawn waiters.
ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]
CMD ["/usr/bin/supervisord", "-c", "/etc/supervisor/conf.d/supervisord.conf"]
