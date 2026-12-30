# Build the client, then ship the sync server with the built app.
# The client fetches its sync token from GET /api/config at runtime, so no
# token is needed at build time: rotating GR8R_TOKEN only restarts the
# container, and a cached build can never ship a stale token.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY index.html vite.config.js ./
COPY public/ public/
COPY src/ src/
ARG VITE_SYNC_URL=/api
RUN VITE_SYNC_URL=$VITE_SYNC_URL npm run build

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
WORKDIR /app
ENV NODE_ENV=production PORT=4180 HOST=0.0.0.0
COPY package.json ./
COPY src/core/ src/core/
COPY src/data/ src/data/
COPY \
  server/server.js \
  server/sync-validation.js \
  server/trust-auth.js \
  server/http-io.js \
  server/api.js \
  server/api-input.js \
  server/api-tasks.js \
  server/api-resources.js \
  server/store-sqlite.js \
  server/sqlite-deltas.js \
  server/sqlite-migrations.js \
  server/blobs.js \
  server/atomic-file.js \
  server/workspace-draft.js \
  server/package.json \
  server/
COPY --from=build /app/dist dist/
RUN mkdir -p server/data && chown -R node:node /app
USER node
EXPOSE 4180
CMD ["node", "server/server.js"]
