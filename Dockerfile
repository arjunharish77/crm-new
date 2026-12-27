# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci

FROM node:24-bookworm-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The app's public address, for absolute URLs written into pages built ahead of time (the
# link-share image). The running containers get APP_URL from deploy/vps/.env as usual.
ARG APP_URL=http://localhost:3000
ENV APP_URL=$APP_URL
# The build needs more memory than Node allows by default (about 4 GB): the image build of 28 Dec 2026
# stopped with "heap out of memory". The limit is for this build stage only, not for the running
# containers. The same number as the "Production build" step of CI (tests/build-memory.test.ts).
ENV NODE_OPTIONS=--max-old-space-size=6144
RUN npm run build

# Communications P1 (WP-1, p1-1 Task P1-1.7): the communications service image, built only with
# `docker build --target communications .` (it is not the default target: `runner` stays last).
# One image for both runtime roles; Compose selects COMM_ROLE=sender|events. It reuses the root
# dependency set from `deps` (no `next build`), so it is large; slimming is a later optimisation.
# Its own user uid/gid 10010 (not the CRM's 1001): host secret files owned by 10010 with mode 0400
# are readable only by the communications containers. Code and node_modules stay root-owned, so
# the service cannot modify them; Compose also runs it with a read-only root filesystem.
FROM node:24-bookworm-slim AS communications
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
     /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  && groupadd --gid 10010 comm \
  && useradd --uid 10010 --gid 10010 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin comm
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./package.json
COPY packages/communication-contracts ./packages/communication-contracts
COPY apps/communications ./apps/communications
USER 10010:10010
EXPOSE 8080
CMD ["node_modules/.bin/tsx", "--tsconfig", "apps/communications/tsconfig.json", "apps/communications/src/main.ts"]

FROM node:24-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000

# psql is needed by scripts/db-migrate-local.js to restore db-bootstrap/base-schema.sql
# on a brand-new database's first migration run. Debian's security updates are applied on every
# build (round-2 plan O6: the image scan found fixed CVEs in the base image's libgnutls). npm and
# corepack are removed: nothing runs them in the container (the worker starts with tsx directly),
# and npm's bundled packages carried a critical advisory (tar).
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends postgresql-client \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
     /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs \
  && mkdir -p /app/storage \
  && chown -R nextjs:nodejs /app

COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=deps --chown=nextjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nextjs:nodejs /app/package.json ./package.json
COPY --from=builder --chown=nextjs:nodejs /app/tsconfig.json ./tsconfig.json
COPY --from=builder --chown=nextjs:nodejs /app/src ./src
# Communications P1: src/lib/server/comm-service-signature.ts re-exports @comm/contracts/* (a
# tsconfig path into packages/), so tsx-run code (worker, scripts) can resolve it at runtime too.
COPY --from=builder --chown=nextjs:nodejs /app/packages ./packages
COPY --from=builder --chown=nextjs:nodejs /app/migrations ./migrations
COPY --from=builder --chown=nextjs:nodejs /app/scripts ./scripts
COPY --from=builder --chown=nextjs:nodejs /app/db-bootstrap ./db-bootstrap

USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]
