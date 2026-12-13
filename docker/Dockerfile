# syntax=docker/dockerfile:1
# EVtivity Local Controller image (plan 19.3). Build from the repository root:
#   docker build -f docker/Dockerfile .
#
# Base: node:26.15.0-trixie-slim pinned by its multi-arch index digest (plan 7.10, F18).
# 26.15.0 is a Node security release (security: true in the nodejs.org dist index), so it is
# taken under the base image rule's exception. scripts/check-node-image.sh enforces the rule.
# Move the pin only in its own commit, with the native module check and the load test.

ARG NODE_IMAGE=node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# NODE_AUTH_TOKEN reads the @evtivity packages from GitHub Packages (plan 7.7). It is passed
# as a build secret, never as an ARG, so it stays out of the image layers.
# vendor/ holds the packed shared packages until they are published (docs/decisions.md LCD-01).
COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
RUN --mount=type=secret,id=node_auth_token,required=false \
    NODE_AUTH_TOKEN="$(cat /run/secrets/node_auth_token 2>/dev/null || true)" \
    npm ci --no-audit --no-fund --loglevel=error --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json \
 && npm prune --omit=dev --no-audit --no-fund --loglevel=error --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.source="https://github.com/EVtivity/evtivity-local-controller"
LABEL org.opencontainers.image.licenses="BUSL-1.1"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
# Non-root. Run with a read-only root filesystem (compose read_only: true, or
# docker run --read-only); state lives on the mounted data volume only.
USER node
CMD ["node", "dist/main.js"]
