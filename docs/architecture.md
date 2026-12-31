# Gr8r Studio architecture

The browser runs plain JavaScript modules bundled by Vite. In standalone mode, `src/core/idb.js` stores the workspace in IndexedDB. In the server build, `src/core/sync/` keeps a local cache and sends changes to the server. See [deployment](deployment.md) for build modes, access and backups.

## Browser

```
src/
  main.js               entry: imports styles and modules, then boots the app
  styles/
    index.css           imports every stylesheet in cascade order
    tokens.css          colours, spacing, type, radius, the shared --gutter
    base.css  components.css  shell.css  panels.css  overlays.css  states.css  motion.css  responsive.css
    views/              board.css, calendar.css, list.css, projects-files.css, table.css, timeline.css
    pages/              mission-control.css, settings.css
  core/                 shared domain/markdown/dates/constants, icons, store (state + lookups), theme, optional sync
  data/seed.js          starter workspace data
  ui/                   shared render helpers, toasts, the select dropdown
  shell/                render loop and router, sidebar/topbar layout, skeletons, view engine
  components/           task list renderer
  pages/                one module per route (home, inbox, my-tasks, projects, activity, settings, …)
  views/                project views: board, table, calendar, timeline, files, docs, project-overview
  overlays/             task drawer, modals, popovers, context menu, command palette
  features/             archive, mission-control, needs-inbox, subtasks, workspace-api
  actions/              user actions, event wiring, keyboard shortcuts, drag and drop
```

### Layers

Dependencies point downward:

1. `core/` and `data/` provide shared utilities and state. `core/sync/` also
   uses the render loop and toasts when it loads server state or reports a conflict.
2. `ui/`, `shell/`, `components/`, `pages/`, `views/`, `overlays/` and `features/` render HTML from state.
3. `actions/` change state and re-render. Each action module registers its handlers on the
   shared action table (`A`) when it loads, so `main.js` imports them after `actions/actions.js`.

Task specifications use GitHub Flavored Markdown (`descMd`); the reader also renders legacy HTML descriptions and Markdown comments. Press **E** in the reader to edit the spec and **Cmd/Ctrl+Enter** to save.

## Conventions

- **Rendering:** each page or view is a function that returns an HTML string from the store
  (`S`). `render()` rebuilds the shell and keeps focus and scroll positions.
- **Interactions:** elements declare `data-a="actionName"`. `actions/events.js` delegates the
  click to `A.actionName`. Inputs use `data-in`, blur handlers use `data-blur`.
- **Layout:** every page edge uses `var(--gutter)`, so the breadcrumb, page header, toolbar,
  list, table and board start on the same line.
- **Dropdowns:** write a normal `<select class="select">`. `ui/select.js` renders it as the
  design-system menu and keeps the native element as the source of truth.
- **Icons:** call `ic('name')` with any [Lucide](https://lucide.dev) icon name. The
  `virtual:icons` plugin bundles only the icons the source uses.

## Shared workspace

Agent integrations share the tool schema (`extensions/gr8r-schema.js`) and action executor (`extensions/gr8r-action-core.js`), targeting the same server API (`server/api.js`) backed by the browser's domain rules (`src/core/domain/`), SQLite persistence (`server/store-sqlite.js`), and disk attachments (`server/blobs.js`):

- **CLI (`cli/`):** `cli/gr8r.js` dispatches through focused command modules (`cli/commands-{task-items,subtasks-comments,pr-sync,config,projects-labels,files-docs,inbox-search}.js`) backed by `cli/client.js` and `cli/transports.js`.
- **Pi coding agent:** `extensions/gr8r.js` loads `extensions/gr8r-actions.js` (with `extensions/gr8r-action-{args,format}.js`) on demand using the same HTTP client as `cli/gr8r.js`, provides the `/gr8r` view (`extensions/gr8r-view.js`), and emits Posthorse recovery evidence (`extensions/gr8r-recovery.js` + `extensions/gr8r-recovery-parse.js`).
- **Pi Durable (`gr8r-studio/durable`):** `extensions/durable/index.js` exports `createGr8rDurableExtension` (implemented in `extensions/durable/core.js` with `extensions/durable/http-client.js`), persisting rewindable `asOf` conversation state (`fitchmultz.gr8r.session`), prompt sections, and `gr8r.intent`/`gr8r.receipt` crash-recovery memos.
- **Pi Roam (`roam/`):** Declared via `package.json#chord.plugins`, `roam/worker.ts` contributes the `fitchmultz.gr8r` harness extension (direct `gr8r` tool plus codemode support), `roam/server.ts` and `roam/settings.ts` provide server-side settings and token persistence (tested by `server/test/roam-settings.test.js`), and `roam/web.tsx` contributes both the settings UI (`roam/settings-ui.tsx`) and transcript tool card (`roam/gr8r-card.tsx`), all typed by `roam/tsconfig.json` and browser-tested via `npm run test:roam` (`server/test/roam-card.test.tsx` and `server/test/roam-settings-ui.test.tsx`).
- **Compatibility matrix:** `scripts/verify-6cell-matrix.mjs` and `scripts/compat-matrix/*` verify Official and Fitch Pi 1.12.0 coding-agent, Durable, and Roam hosts end to end against live ephemeral Gr8r servers when the 6 provisioned Pi 1.12.0 hosts are available locally.

A fresh server starts at revision `0` with no state; the first `POST /api/sync`
at `baseRev: 0` commits revision `1`. Once synced, browsers cache snapshots in
IndexedDB, fetch `GET /api/state?lite=1` on cold boot and `GET /api/changes?since=<rev>`
on SSE/poll updates, and send field-level workspace deltas to `PATCH /api/workspace`.

Clients save locally on each change and debounce uploads. Pending uploads
survive reloads and retry at boot, every 30 seconds, and on reconnection.
Open tabs also subscribe to `GET /api/events` (SSE) so server-side updates
from another device or API client appear immediately instead of waiting for
the 30-second fallback poll.
A response for an older upload cannot overwrite a newer local save.

When a browser and another device or CLI agent edit concurrently (or reconnect
after offline edits), `PATCH /api/workspace` merges project, task, subtask,
comment, reaction, activity, and preference changes atomically on the server
(reassigning colliding task or project keys automatically) instead of
discarding either device's edits.

Domain API routes (`/api/workspace`, `/api/projects`, `/api/tasks`,
`/api/search`, `/api/activity`) apply single-entity mutations atomically on
the server using the same domain invariants as the browser UI, advancing the
workspace revision and notifying connected SSE clients. Mutating routes also
accept an `Idempotency-Key` header. SQLite saves the response in
`idempotency_keys` in the same transaction as the workspace commit. The
table retains the newest 4,000 receipts (`REV_LOG_WINDOW`) in FIFO order.
Receipts do not expire while the workspace is idle. Identical retries
receive the stored response with `x-idempotent-replay: true`. Reusing a key
for a different request returns HTTP 409.

`GET /api/config` and `GET /api/status` advertise `idempotencyKeys: true`
and `idempotencyReplayOnly: true`. To recover a response without risking
another write, send `POST /api/idempotency/replay` with the original
`Idempotency-Key`, agent, and session headers. The JSON request contains
the original `method`, `path` (including `/api/` and the query string), and
`body` as the exact UTF-8 string sent on the wire (omit for an empty body).
The probe waits for earlier requests with that key, including uploads still
in progress. If no receipt exists, it returns HTTP 404 with
`code: "idempotency_miss"`. The replay route never executes a mutation.

SQLite checks the workspace revision under the write lock before changing
rows. On a competing commit, the server refreshes its cached workspace and
rebuilds an atomic mutation once, rechecking any explicit `ifRev` guard.
A second collision returns HTTP 409. Full syncs and partially completed
unkeyed batches are not retried.

GitHub PR auto-linking (`POST /api/github/pull-requests` with `GR8R_TOKEN` or
`POST /api/webhooks/github` signed with `GR8R_GITHUB_WEBHOOK_SECRET`) links
PRs referencing `KEY-123` in their title, branch, or `Closes`/`Refs` clauses
and transitions task status (`progress` on draft, `review` when ready, `done`
when merged).
