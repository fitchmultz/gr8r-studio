# Gr8r Studio — Agent Guide

## Remotes & PRs

- `origin` is `fitchmultz/gr8r-studio`; `upstream` is `gr8rstudio/gr8r-studio`.
- Always target `origin` explicitly (`gh-personal pr ... -R fitchmultz/gr8r-studio`, `gh stack --remote origin`).

## Domain & Tool Alignment

- Keep domain rules and mutations in `src/core/domain.js` so the browser UI, REST API (`server/api.js`), and CLI (`cli/gr8r.js`) enforce identical invariants.
- Keep `extensions/gr8r.js` aligned with `cli/gr8r.js` when task, claim, comment, subtask, inbox, or doc capabilities change.

## Production Deployment (`m1-mbp`)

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
