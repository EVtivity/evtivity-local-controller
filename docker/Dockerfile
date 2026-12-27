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
# vendor/ bundles the shared packages built from the CSMS release (refreshed for each release,
# LCD-75), so the build needs no token.
COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
RUN npm ci --no-audit --no-fund --loglevel=error --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json

# The store load test of plan Task 2.9 runs here, on the image's Node 26 with the dev
# dependencies: docker build --target loadtest, then `npm run test:load` in it (load.yml).
FROM build AS loadtest
# openssl generates the throwaway test PKI of the relay part; this stage never ships.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY vitest.config.ts vitest.load.config.ts ./
COPY test ./test
CMD ["npm", "run", "test:load"]

FROM build AS prod-deps
RUN npm prune --omit=dev --no-audit --no-fund --loglevel=error --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.source="https://github.com/EVtivity/evtivity-local-controller"
LABEL org.opencontainers.image.licenses="BUSL-1.1"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=root:root /app/package.json ./package.json
COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
# The store lives on this volume, owned by the non-root user; nothing else is writable. Run with
# a read-only root filesystem and a tmpfs on /tmp (compose read_only: true, or
# docker run --read-only --tmpfs /tmp).
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
# The station TLS port (OcppLcTlsPort). The health endpoint listens on loopback only.
EXPOSE 8443
USER node
# GET /healthz on loopback: `running`, the controller works by itself (its store is open, the station
# port and the admin page listen). Not the CSMS: an outage of the CSMS is no fault of this image, and
# the host updater would take a good image back for it (safety spec I3).
# It assumes the default healthPort 8081; a bootstrap with another port needs a matching
# --health-cmd.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8081/healthz').then((r) => r.json()).then((s) => process.exit(s.running ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
