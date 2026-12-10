# syntax=docker/dockerfile:1

# ── Build: Astro → dist/client (prerendered pages) + dist/server (API routes) ──
FROM node:24-slim AS build
WORKDIR /app
ENV ASTRO_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
# The site's address, if you set it as SITE_URL rather than profile.url (robots.txt and the
# sitemap are made at build time, with links built from it).
ARG SITE_URL
COPY . .
RUN npm run build

# ── Production dependencies only (the server bundle imports them at runtime) ──
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ── Run: node server.mjs ────────────────────────────────────────────────────
FROM node:24-slim
WORKDIR /app
# Most hosts set PORT at runtime; 8080 is the fallback for `docker run`.
ENV NODE_ENV=production \
    ASTRO_NODE_AUTOSTART=disabled \
    ASTRO_TELEMETRY_DISABLED=1 \
    HOST=0.0.0.0 \
    PORT=8080
# Root owns the files and the app runs as `node`, so it can't modify itself.
# entry.mjs starts as root only to hand the volume folder (JOURNAL_DIR) to
# `node`, then drops to `node` before any app code loads.
COPY package.json server.mjs entry.mjs teaser.mjs teaser.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The journal's default folder (JOURNAL_DIR unset). It's the container's own disk, wiped on every
# deploy: point JOURNAL_DIR at a persistent volume instead (README → Journal). No USER here:
# entry.mjs needs root for a moment to hand that volume to `node`.
RUN mkdir -p /app/data/journal && chown -R node:node /app/data
EXPOSE 8080
CMD ["node", "entry.mjs"]
