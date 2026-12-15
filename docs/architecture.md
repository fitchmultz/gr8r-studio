# Gr8r Studio architecture

The browser runs plain JavaScript modules bundled by Vite. In standalone mode, `src/core/idb.js` stores the workspace in IndexedDB. In the server build, `src/core/sync.js` keeps a local cache and sends changes to the server. See [deployment](deployment.md) for build modes, access and backups.

## Browser

```
src/
  main.js               entry: imports styles and modules, then boots the app
  styles/
    index.css           imports every stylesheet in cascade order
    tokens.css          colours, spacing, type, radius, the shared --gutter
    base.css  components.css  shell.css  panels.css  overlays.css  states.css  motion.css  responsive.css
    views/              list, board, table, calendar, timeline, projects, files, docs
    pages/              settings, projects, inbox, members, and more
  core/                 shared domain/markdown/dates/constants, icons, store (state + lookups), theme, optional sync
  data/seed.js          starter workspace data
  ui/                   shared render helpers, toasts, the select dropdown
  shell/                render loop and router, sidebar/topbar layout, skeletons, view engine
  components/           task list renderer
  pages/                one module per route (home, inbox, my-tasks, projects, activity, settings, …)
  views/                project views: board, table, calendar, timeline, files, docs, overview
  overlays/             task drawer, modals, popovers, context menu, command palette
  features/             teams, subtasks, archive (rendering)
  actions/              user actions, event wiring, keyboard shortcuts, drag and drop
```

### Layers

Dependencies point downward:

1. `core/` and `data/` provide shared utilities and state. `core/sync.js` also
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

The Pi tool in `extensions/gr8r.js` loads `extensions/gr8r-actions.js` on demand. It uses the same client as `cli/gr8r.js`. Both go through `server/api.js`, which uses the browser's domain rules in `src/core/domain.js`. The server stores records in SQLite (`server/store-sqlite.js`) and attachments separately (`server/blobs.js`).

`POST /api/sync` seeds the
initial workspace at revision `0`; once synced, browsers cache snapshots in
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
workspace revision and notifying connected SSE clients.

GitHub PR auto-linking (`POST /api/github/pull-requests` with `GR8R_TOKEN` or
`POST /api/webhooks/github` signed with `GR8R_GITHUB_WEBHOOK_SECRET`) links
PRs referencing `KEY-123` in their title, branch, or `Closes`/`Refs` clauses
and transitions task status (`progress` on draft, `review` when ready, `done`
when merged).
