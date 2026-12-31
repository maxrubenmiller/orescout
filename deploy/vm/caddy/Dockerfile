# Gateway image for the public demo (deploy/vm): the built web app + Caddy. Build context: repo root.
# Build args are baked into the static bundle at build time. None of them is a server secret:
#   APP_REVISION      app commit; stamped into the page as <meta name="orescout-revision"> so an
#                     operator can confirm which frontend build is live (rollback checks)
#   RELEASE_ID        data release (from the seed manifest); versions tile URLs and the reload check
#   PUBLIC_ORIGIN     e.g. https://orescout.example.com (tile URL templates must be absolute)
#   VITE_ESRI_API_KEY optional; referrer-restricted basemap key, public by design

FROM node:24-alpine AS web
ARG APP_REVISION
ARG RELEASE_ID
ARG PUBLIC_ORIGIN
ARG VITE_ESRI_API_KEY=""
RUN test -n "$APP_REVISION" && test -n "$RELEASE_ID" && test -n "$PUBLIC_ORIGIN" \
 || (echo "APP_REVISION, RELEASE_ID and PUBLIC_ORIGIN build args are required" >&2; exit 1)
WORKDIR /repo/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY config/ /repo/config/
COPY web/ ./
ENV VITE_API_BASE_URL=/api/v1 \
    VITE_API_KEY= \
    VITE_FEATURE_PINS=false \
    VITE_CLAIMS_SNAPSHOT=true \
    VITE_ALLOW_KEYLESS_IMAGERY=false \
    VITE_NOINDEX=true
RUN VITE_TILE_BASE_URL="${PUBLIC_ORIGIN%/}/tiles/${RELEASE_ID}" \
    VITE_RELEASE_ID="$RELEASE_ID" \
    VITE_APP_REVISION="$APP_REVISION" \
    VITE_ESRI_API_KEY="$VITE_ESRI_API_KEY" \
    npm run build

FROM caddy:2.10-alpine
COPY deploy/vm/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=web /repo/web/dist /srv/www
