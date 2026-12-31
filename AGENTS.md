# Gr8r Studio — Agent Guide

## Overview

This fork extends `gr8rstudio/gr8r-studio` with a self-hosted workspace, task claims, GitHub PR syncing, the `gr8r` CLI, and Pi integrations for coding-agent, Durable (`gr8r-studio/durable`), and Roam (`roam/`). The browser can run standalone; CLI and Pi operations require a server.

Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.

Follow the [agent baseline](https://fitchhub.com/standards/agent-baseline.md) and [Strict Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md) for fork-owned additions. Pinned standard versions and approved standing waivers live in [.fitchhub/standards-record.json](.fitchhub/standards-record.json); see [docs/adoption.md](docs/adoption.md) for the three-tier fork ownership split. Preserve the upstream architecture and JavaScript toolchain for untouched and remaining mixed-ownership upstream files.

## Architecture and code map

- Browser: `src/main.js` boots the app. Follow `src/actions/events.js` -> handlers in `src/actions/` -> `src/core/store.js`. See `src/pages/home.js`, `src/pages/inbox.js`, and `src/pages/shipped.js` for work queues and outcomes.
- Persistence: `src/core/idb.js` stores local data. `src/core/sync/` exchanges changes with `server/server.js`; `server/store-sqlite.js` stores workspace data (including the `idempotency_keys` table for atomic `Idempotency-Key` replay) and `server/blobs.js` stores attachments.
- Agent requests: Coding agent (`extensions/gr8r.js` -> `extensions/gr8r-actions.js` + `extensions/gr8r-action-{args,format}.js` -> `cli/client.js`, with `extensions/gr8r-recovery.js` + `extensions/gr8r-recovery-parse.js`), Pi Durable (`extensions/durable/index.js` -> `extensions/durable/core.js` + `http-client.js`), and Pi Roam (`roam/server.ts`, `roam/settings.ts`, `roam/settings-ui.tsx`, `roam/gr8r-card.tsx`, `roam/worker.ts`, and `roam/web.tsx`, typed by `roam/tsconfig.json`) all share `extensions/gr8r-schema.js` and `extensions/gr8r-action-core.js`, calling `server/api.js` and `src/core/domain/`. CLI commands live under `cli/commands-{task-items,subtasks-comments,pr-sync,config,projects-labels,files-docs,inbox-search}.js`.

## Documentation map

- [README](README.md): standalone and shared setup. [Gr8r skill](skills/gr8r-studio/SKILL.md): tool actions, CLI-only operations, and task workflows.
- [Roam plugin](roam/README.md): worker/server facets, settings UI, transcript card, and browser test setup.
- [Architecture](docs/architecture.md): rendering, sync, and PR updates.
- [Adoption](docs/adoption.md): three-tier fork ownership boundaries and toolchain delegation.
- [Deployment](docs/deployment.md): authentication, backups, Docker, Tailscale, and Mitch’s production runbook.

## Invariants and gotchas

- Keep mutations in `src/core/domain/` so browser, API, and CLI enforce identical rules. Keep Pi actions, CLI commands, and the skill aligned when task, claim, comment, subtask, inbox, or doc behavior changes.
- Set `GR8R_URL` before starting Pi or the CLI. Check `gr8r config show` and `gr8r status` before writing. The fallback URL is personal. Use targeted operations, never whole-workspace sync for task edits.
- `npm run build` produces standalone assets. A shared deployment requires `npm run build:server`. Preserve `server/data/` and `.env`; use `GET /api/backup/sqlite` for live database snapshots.
- Target `origin` (`fitchmultz/gr8r-studio`) explicitly: `gh-personal pr ... -R fitchmultz/gr8r-studio`, `gh stack --remote origin`. `upstream` is the original project.

## Verification

From the root on Node 26, run `npm ci --ignore-scripts` to install dependencies, then:

```bash
npm run format:check
npm run lint
npm run typecheck
npm test
npm run test:roam
npm run build
node scripts/browser-lab.mjs
sh tools/check-size.sh
node tools/check-waivers.mjs --probe
node scripts/check-action-pins.mjs
bash scripts/check-tier1-upstream.sh
node scripts/check-packed-consumer.mjs
docker build .
```

These match `.github/workflows/ci.yml` (which also runs `bash scripts/ci/install-lint-tools.sh` for checksum-verified `actionlint` and `shellcheck`, `npm audit`, and a live Docker container smoke test; `npm run typecheck` includes `roam/tsconfig.json`). Tests live in `server/test/`; run `node --test server/test/extension-view.test.js server/test/extension-actions.test.js server/test/extension-recovery.test.js server/test/cli.test.js server/test/cli-pr-sync.test.js server/test/durable-compat.test.js server/test/roam-ui.test.js server/test/roam-settings.test.js` for focused agent-interface checks. Run `npm run test:roam` locally when headless Chromium is available to verify `server/test/roam-card.test.tsx` and `server/test/roam-settings-ui.test.tsx`, and run `node scripts/verify-6cell-matrix.mjs` locally when the 6 provisioned Pi 1.12.0 hosts are available.
