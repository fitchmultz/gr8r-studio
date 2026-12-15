# Deploying Gr8r Studio

## Static hosting

`vercel.json` builds with Vite and serves `dist/` — a static deploy works, but each
browser keeps its own standalone copy (no sync).

## Self-hosting with sync

Keep the server behind a private network or an authenticated reverse proxy. By
default (`GR8R_TRUST_BOOTSTRAP=tailnet`), `GET /api/config` bootstraps
`GR8R_TOKEN` only for direct loopback clients and Tailscale Serve requests
carrying `Tailscale-User-Login`. Requests arriving through Tailscale Funnel,
Cloudflare Tunnel, or forwarding reverse proxies receive
`{ token: null, authRequired: true }` and must authenticate explicitly with
`GR8R_TOKEN` (`POST /api/auth` in the browser or `Authorization: Bearer` in API
clients). If you place a non-Tailscale reverse proxy on loopback (especially one
such as default nginx that omits `X-Forwarded-*` headers and rewrites `Host` to
`127.0.0.1`), set `GR8R_TRUST_BOOTSTRAP=none` so every caller must supply
`GR8R_TOKEN`.

```bash
npm ci
# Set GR8R_TOKEN in the server environment first.
npm run build:server    # equivalent to: VITE_SYNC_URL=/api npm run build
npm --prefix server start    # app + sync API on 127.0.0.1:4180
```

> **Important:** Self-hosted deployments must build with `npm run build:server` (or `VITE_SYNC_URL=/api npm run build`). A bare `npm run build` leaves `VITE_SYNC_URL` unset and builds a standalone IndexedDB-backed frontend that does not sync with `/api`.

- `GR8R_TOKEN` is the single shared bearer token. Clients on private loopback or
  Tailscale Serve routes fetch it from `GET /api/config` at startup, so rotating
  it on a tailnet deployment only needs a server restart.
  `GR8R_TRUST_BOOTSTRAP` (`tailnet`, `none`, or `always`), `PORT`, `HOST`, `GR8R_DATA`
  (state file) and `DIST` (static dir) can be overridden through the environment.
- The server persists workspace tables and a bounded revision log in SQLite WAL
  mode (`server/data/state.sqlite` plus `-wal` / `-shm` sidecars; override with
  `GR8R_DATA`, where `.json` paths retain the legacy JSON file store). On first
  open, an existing `server/data/state.json` is automatically migrated into
  `state.sqlite`, verified via full reconstruction before commit, and retained as
  `state.json.pre-sqlite.bak`. An unreadable or invalid legacy `state.json` or a
  failed migration reconstruction check stops startup instead of starting an empty
  workspace. Use `GET /api/backup/sqlite` (paired with `GET /api/status` for
  revision and attachment blob discovery) for consistent online hot backups rather
  than copying `state.sqlite` without its WAL sidecars.

See [workspace synchronization](architecture.md#shared-workspace) for how clients apply changes.

### Docker

Export `GR8R_TOKEN` before starting Compose.

```bash
docker compose up --build -d    # app + sync API on :4180
```

The client fetches its sync token from `/api/config` at startup, so changing
`GR8R_TOKEN` just takes another `docker compose up -d` — no rebuild. Workspace
state lives in the `gr8r-data` volume (mounted at
`/app/server/data`); override paths with `GR8R_DATA` / `DIST` to mount your own.

### Open the app through Tailscale

The Compose file publishes port 4180 on loopback only. Use
[Tailscale Serve](https://tailscale.com/docs/solutions/host-private-server-docker)
on the host to provide private HTTPS access without another proxy or container.

1. Join the host to your tailnet and start the app with Docker Compose.
2. Check `tailscale serve status` so you do not replace an existing service.
3. If HTTPS port 443 is free, run `tailscale serve --bg 4180`.
   If another app uses 443, use a separate port:

   ```bash
   tailscale serve --bg --https=8443 4180
   ```

4. Open the HTTPS URL printed by Serve from a device connected to your tailnet.
   Bookmark that URL or add it to your phone's home screen.

Serve manages the HTTPS certificate and resumes after a host or Tailscale
restart. Tailnet access rules control who can reach the app. Do not enable
Tailscale Funnel, which would publish it to the internet.

Check `tailscale serve status` and `docker compose ps` after an update. To stop
only the app's HTTPS listener on port 8443, run
`tailscale serve --https=8443 off`. Do not reset all Serve routes.

## Mitch’s production deployment (`m1-mbp`)

Gr8r Studio runs natively on **`m1-mbp`** (`~/Projects/gr8r-studio`) on `127.0.0.1:4180`, served privately via Tailscale Serve at `https://m1-mbp.tail854973.ts.net:8443`. LaunchAgents in `user/$uid` (`com.fitchmultz.gr8r`, `com.fitchmultz.gr8r-backup`, `com.fitchmultz.gr8r-github-sync`) are managed by `fitchmultz/dotfiles` (`~/Library/Logs/gr8r*/`).

- **Authoritative state:** `~/Projects/gr8r-studio/server/data/state.sqlite` (WAL) and `server/data/blobs/`. Use `GET /api/backup/sqlite` for hot snapshots; never copy `state.sqlite` mid-write or overwrite/delete `server/data/` or `.env`.
- **Always build with `npm run build:server`** (`VITE_SYNC_URL=/api vite build`) on `m1-mbp`. Never deploy a bare `npm run build` (compiles standalone IndexedDB mode without `/api` sync).

```bash
ssh m1-mbp '
  set -eu
  cd ~/Projects/gr8r-studio
  git pull --ff-only origin main
  npm run build:server
  grep -q "/api/config" dist/assets/*.js
'
```

- `server/server.js` serves `dist/` directly from disk, so frontend-only rebuilds apply immediately.
- Restart the server when `server/` or Node-shared `src/` modules (`SHARED_CORE` in `eslint.config.js`) change:
  `ssh m1-mbp 'launchctl kickstart -k user/$(id -u)/com.fitchmultz.gr8r'`
- Verify after deploy: `gr8r status` reports `connected`, `https://m1-mbp.tail854973.ts.net:8443/` returns HTTP `200`, and frontend changes render live projects (not seed data) in a browser.
- Roll out changes to `cli/gr8r.js`, `extensions/gr8r.js`, or `skills/gr8r-studio/SKILL.md` across all five devices via `mitch-devices` (`pi-package-rollout`).
