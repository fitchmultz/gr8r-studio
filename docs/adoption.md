# Standards Adoption Record

- **Baseline:** [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) (agent instructions link [latest](https://fitchhub.com/standards/agent-baseline.md)).
- **JavaScript/TypeScript standard:** [Strict Oxlint and Oxfmt Engineering Standard v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md) (agent instructions link [latest](https://fitchhub.com/standards/oxlint-oxfmt.md)).
- **Repository type:** Upstream fork of `gr8rstudio/gr8r-studio` (`upstream/main` at `b432d9e`, fork base `origin/main` at `49aebf0`).
- **Package manager and runtime:** `npm` (`npm ci --ignore-scripts`), `engines.node >= 24.5.0`, `.nvmrc` = `26.15.1`, CI and local verification on Node `v26.15.1`; Node 24 remains within the declared engine range but is not CI-qualified.

## Resolved toolchain

| Tool             | Pinned version / digest                                                                                                                                                              | Role                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `oxlint`         | `1.99.0`                                                                                                                                                                             | Type-aware lint on Tier 2 fork-owned JS                 |
| `oxfmt`          | `0.84.0`                                                                                                                                                                             | Formatting on Tier 2 fork-owned supported files         |
| `tsrs`           | `7.1.0`                                                                                                                                                                              | Type-aware lint backend for Oxlint                      |
| `typescript`     | `7.1.2`                                                                                                                                                                              | Reference compiler for fork JS and declaration projects |
| `@types/node`    | `24.19.5`                                                                                                                                                                            | Node 24.5+ compatible ambient types                     |
| `actionlint`     | `1.7.12` (`amd64`: `sha256:8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8`, `arm64`: `sha256:325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6`)    | GitHub Actions workflow linting                         |
| `shellcheck`     | `0.12.0` (`x86_64`: `sha256:28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754`, `aarch64`: `sha256:ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491`) | Inline workflow shell linting                           |
| `node:26-alpine` | `sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33`                                                                                                            | Multi-arch build and runtime base image in `Dockerfile` |

## Ownership split (base `49aebf0` vs `upstream/main` `b432d9e`)

Note on live git inventory: `HEAD` at `49aebf0` has **137** tracked files: **24** untouched upstream (Tier 1, of which 7 are `.js`), **57** added fork-owned (Tier 2, of which 38 are `.js`), **56** modified mixed-ownership (Tier 3, of which 42 are `.js`), plus **7** deleted upstream files. All **87** pre-existing `.js` files divide into **38** Tier 2 fork-owned and **49** non-fork-owned (7 Tier 1 + 42 Tier 3).

### Formatting and linting ownership

- **Tier 1 (untouched upstream):** Keep upstream ESLint/Prettier native checks. Excluded from `.oxlintrc.json` and `.oxfmtrc.json`. Upstream `.prettierrc.json`, `.prettierignore`, and `.editorconfig` remain pristine.
- **Tier 2 (fork-owned):** **127** total Tier 2 files on this branch vs `upstream/main` (**69** `.js`, **6** `.mjs`, **4** `.ts`, **3** `.tsx`, **13** `.d.ts`, and **32** other docs/config/image/style files; base `49aebf0` had **57** total with **38** `.js`). Enforced via `.oxlintrc.json` (v6.2 Appendix A, `typeAware: true`, `denyWarnings: true`, selecting all **95** Tier 2 lint targets: **69** `.js`, **6** `.mjs`, **4** `.ts`, **3** `.tsx`, and **13** `.d.ts` files; 0 untouched or mixed `.js` files), `.oxfmtrc.json` (`printWidth: 160`, 2 spaces, `singleQuote: true`, `trailingComma: "all"`, `arrowParens: "avoid"`, LF, final newline, `sortImports: false`), `tsconfig.fork-node.json`, `tsconfig.fork-browser.json`, `tsconfig.fork-types.json` (`skipLibCheck: false`), and `roam/tsconfig.json`.
- **Tier 3 (mixed ownership):** Checked by ESLint (`eslint .`) and Prettier (`prettier --ignore-path .prettierignore.fork --check .`). Axes 1 to 4 enforced on fork-changed hunks and seams (including `src/core/store.js`).
- **Seam declarations (new Tier 2 `.d.ts`):** Sibling `.d.ts` files type the 11 directly imported upstream `.js` modules so `tsc` checks strictly the fork-owned JS/TS files (out of **127** total Tier 2 files) without modifying upstream sources or using `@ts-nocheck`: `types/fork-domain.d.ts`, `src/actions/actions.d.ts`, `src/core/constants.d.ts`, `src/core/icons.d.ts`, `src/core/store.d.ts`, `src/core/utils.d.ts`, `src/data/seed.d.ts`, `src/overlays/modals.d.ts`, `src/shell/layout.d.ts`, `src/shell/render.d.ts`, `src/ui/helpers.d.ts`, `src/ui/toast.d.ts` (plus `types/vite-env.d.ts` for **13** `.d.ts` files total).
- **Scoped `skipLibCheck: true`:** Confined solely to `tsconfig.fork-node.json` because transitive dependency `node_modules/@google/genai/dist/node/node.d.ts` (via `@earendil-works/pi-ai`) fails on missing browser globals (`RequestInfo`, `ErrorEvent`, `HeadersInit`). All maintained `.d.ts` declarations are checked with `skipLibCheck: false` in `tsconfig.fork-types.json`.

### Tier 1 — Untouched upstream files (24)

- `.editorconfig`
- `.gitattributes`
- `.prettierignore`
- `.prettierrc.json`
- `docs/preview.png`
- `index.html`
- `public/favicon.svg`
- `src/features/archive.js`
- `src/features/subtasks.js`
- `src/pages/errors.js`
- `src/pages/favorites.js`
- `src/shell/skeletons.js`
- `src/styles/base.css`
- `src/styles/motion.css`
- `src/styles/pages/settings.css`
- `src/styles/responsive.css`
- `src/styles/states.css`
- `src/styles/views/calendar.css`
- `src/styles/views/list.css`
- `src/styles/views/table.css`
- `src/styles/views/timeline.css`
- `src/ui/select.js`
- `vercel.json`
- `vite.config.js`

### Tier 2 — Fork-owned files from base `49aebf0` (57)

- `.dockerignore`
- `AGENTS.md`
- `Dockerfile`
- `cli/gr8r.js`
- `cli/transports.js`
- `docker-compose.yml`
- `docs/architecture.md`
- `docs/deployment.md`
- `docs/screenshots/personal-seed/after-board.png`
- `docs/screenshots/personal-seed/after-home.png`
- `docs/screenshots/personal-seed/after-members.png`
- `docs/screenshots/personal-seed/before-home.png`
- `docs/screenshots/personal-seed/before-members.png`
- `extensions/gr8r-actions.js`
- `extensions/gr8r-recovery.js`
- `extensions/gr8r-shared.js`
- `extensions/gr8r-view.js`
- `extensions/gr8r.js`
- `screenshots/settings-appearance-after.png`
- `screenshots/settings-before.png`
- `screenshots/user-menu-after.png`
- `screenshots/user-menu-before.png`
- `server/api.js`
- `server/atomic-file.js`
- `server/blobs.js`
- `server/package.json`
- `server/server.js`
- `server/store-sqlite.js`
- `server/test/cli.test.js`
- `server/test/domain.test.js`
- `server/test/eslint-boundaries.test.js`
- `server/test/extension.test.js`
- `server/test/inbox-pages.test.js`
- `server/test/server.test.js`
- `server/test/sync.test.js`
- `server/test/ui-mission-control.test.js`
- `server/workspace-draft.js`
- `skills/gr8r-studio/SKILL.md`
- `src/actions/workspace-data.js`
- `src/components/spec-reader.js`
- `src/components/work-row.js`
- `src/core/dates.js`
- `src/core/domain.js`
- `src/core/idb.js`
- `src/core/inbox-pages.js`
- `src/core/markdown.js`
- `src/core/sync.js`
- `src/features/mission-control.js`
- `src/features/needs-inbox.js`
- `src/features/workspace-api.js`
- `src/overlays/popover-interaction.js`
- `src/pages/shipped.js`
- `src/shell/router.js`
- `src/styles/pages/mission-control.css`
- `src/ui/execution.js`
- `src/views/docs.js`

Added by this conformance migration:

- `.oxlintrc.json`, `.oxfmtrc.json`, `.prettierignore.fork`
- `tsconfig.json`, `tsconfig.fork-node.json`, `tsconfig.fork-browser.json`, `tsconfig.fork-types.json`
- `docs/adoption.md`
- `types/fork-domain.d.ts`
- `types/vite-env.d.ts`
- `cli/client.js`, `cli/commands-tasks.js`, `cli/commands-workspace.js`, `cli/format.js`, `cli/help.js`, `cli/json.js`
- `server/test/json-helpers.js`
- `src/core/domain/{actions,activity,base,diff,edit-task,files,github,import,links,lookups,merge,projects,query,tasks,validation}.js`
- `src/actions/actions.d.ts`
- `src/core/constants.d.ts`
- `src/core/icons.d.ts`
- `src/core/store.d.ts`
- `src/core/utils.d.ts`
- `src/data/seed.d.ts`
- `src/overlays/modals.d.ts`
- `src/shell/layout.d.ts`
- `src/shell/render.d.ts`
- `src/ui/helpers.d.ts`
- `src/ui/toast.d.ts`

Added for Pi 6-cell compatibility (Durable export, Roam plugin, idempotency, and verification matrix, 27 files):

- `cli/client-helpers.js`, `cli/task-format.js`
- `extensions/gr8r-action-core.js`, `extensions/gr8r-schema.js`
- `extensions/durable/index.js`, `extensions/durable/core.js`, `extensions/durable/http-client.js`
- `roam/README.md`, `roam/package.json`, `roam/plugin.json`, `roam/plugin.ts`, `roam/tsconfig.json`, `roam/worker.ts`, `roam/web.tsx`, `roam/gr8r-card.tsx`, `roam/gr8r-card.module.css`, `roam/card-data.ts`, `roam/messages.ts`
- `scripts/verify-6cell-matrix.mjs`, `scripts/compat-matrix/{cell-coding-agent,cell-durable,cell-roam,common,fork-host-hook}.mjs`
- `server/test/durable-compat.test.js`, `server/test/roam-card.test.tsx`, `server/test/roam-ui.test.js`

### Tier 3 — Mixed-ownership patched upstream files (56)

- `.github/workflows/ci.yml`
- `.gitignore`
- `.nvmrc`
- `README.md`
- `eslint.config.js`
- `package-lock.json`
- `package.json`
- `src/actions/actions.js`
- `src/actions/archive.js`
- `src/actions/drag-drop.js`
- `src/actions/events.js`
- `src/actions/keyboard.js`
- `src/actions/subtasks.js`
- `src/components/task-list.js`
- `src/core/constants.js`
- `src/core/icons.js`
- `src/core/store.js`
- `src/core/theme.js`
- `src/core/utils.js`
- `src/data/seed.js`
- `src/main.js`
- `src/overlays/context-menu.js`
- `src/overlays/drawer.js`
- `src/overlays/modals.js`
- `src/overlays/palette.js`
- `src/overlays/popovers.js`
- `src/pages/activity.js`
- `src/pages/home.js`
- `src/pages/inbox.js`
- `src/pages/my-tasks.js`
- `src/pages/notifications.js`
- `src/pages/overview.js`
- `src/pages/project.js`
- `src/pages/projects.js`
- `src/pages/search.js`
- `src/pages/settings.js`
- `src/pages/tasks.js`
- `src/shell/layout.js`
- `src/shell/render.js`
- `src/shell/view-engine.js`
- `src/styles/components.css`
- `src/styles/index.css`
- `src/styles/overlays.css`
- `src/styles/panels.css`
- `src/styles/shell.css`
- `src/styles/tokens.css`
- `src/styles/views/board.css`
- `src/styles/views/projects-files.css`
- `src/ui/helpers.js`
- `src/ui/toast.js`
- `src/views/board.js`
- `src/views/calendar.js`
- `src/views/files.js`
- `src/views/project-overview.js`
- `src/views/table.js`
- `src/views/timeline.js`

## Verification commands

- `npm run format:check`: `prettier --ignore-path .prettierignore.fork --check . && oxfmt --check .`
- `npm run lint`: `eslint . && oxlint --type-aware --deny-warnings .`
- `npm run typecheck`: `tsc -p tsconfig.fork-types.json --noEmit && tsc -p tsconfig.fork-node.json --noEmit && tsc -p tsconfig.fork-browser.json --noEmit && tsc -p roam/tsconfig.json --noEmit`
- `actionlint -shellcheck "$(command -v shellcheck)" .github/workflows/ci.yml`
- `npm test`: `node --test 'server/test/*.test.js'`
- `npm run test:roam`: `node --import @earendil-works/pi-roam/v1/testing/register --test server/test/roam-card.test.tsx`
- `node scripts/verify-6cell-matrix.mjs`: 6-cell compatibility harness across Official and Fitch Pi coding-agent, Durable, and Roam hosts
- `npm run build`: `vite build`
- Tier 1 check: `git diff --quiet upstream/main HEAD -- <all 24 Tier 1 paths>`

## Axes 1 to 4 fixes completed on branch `chore/standards-v1-5`

- `server/server.js`: strict `isValidSyncState` validation on `POST /api/sync` (reusing `UNSAFE_OBJECT_IDS` and `isPlainObject` from `src/core/domain.js`, validating `baseRev`, all keyed collections, `projOrder`, `prefs`, `views`, `collapsed`); listener cleanup in `readRawBody`; unified `sendPayloadTooLarge` across `/api/auth`, `/api/blobs`, `/api/webhooks/github`, `/api/sync`, and catch fallback; destroy failed streaming responses after headers sent.
- `server/api.js`: validate every item in batch `POST /api/tasks` is a plain object (returning HTTP 400 `DomainError`).
- `src/core/sync.js`: idempotent teardown returned by `initSync()` clearing the 30 s interval, `online`/`storage`/`visibilitychange` listeners, retry timer, `eventAbort`, and `setOnSave`; reuse canonical token helpers from `src/features/workspace-api.js`; track background tasks.
- `src/features/workspace-api.js`: export canonical `TOKEN_KEY`, `readSavedToken`, `writeSavedToken` guarding `localStorage`.
- `src/core/idb.js`: reset `opening` on transient failure, synchronous throw, `onblocked`, and `onversionchange`; track `abandoned` so late `onsuccess` connections close immediately.
- `src/core/store.js` (Tier 3 seam): surface persistence failures (both rejections and `false` return) via `S.ui.persistError`; restrict `tables` in `applyDeltas` to `WORKSPACE_TABLE_KEYS` and `liteFeeds.counts` to `FEED_COUNT_KEYS` (non-negative safe integers); validate delta array shape, upsert rows, bounded unique `positions` tuples, and `data.prWatermarks` entries; reject `data`, `state.data`, and unsafe prototype keys; return `null` (and `adoptDeltas` returns `false`, triggering full `/state?lite=1` refresh in `src/core/sync.js`) on metadata changes/deletions targeting `WORKSPACE_TABLE_KEYS` or `STRUCTURED_DATA_KEYS` while keeping own data property `__proto__` safe inside non-collection nested metadata patches.
- `extensions/gr8r-recovery.js`: unsubscribe `pi.events` on `session_shutdown`, attach a terminal `.catch(() => undefined)` handler on launched refreshes, and drain `inflightRefreshes` asynchronously during `session_shutdown`.
- `src/overlays/popover-interaction.js`: return an idempotent cleanup handle removing viewport and `visualViewport` listeners.
- `src/core/dates.js`: replace module-global mutable `cachedZone` with an immutable `KNOWN_ZONES` map and pure on-demand custom zone formatting.
- `src/core/domain.js`: make `ensureTeams` and `ensureLabels` read-pure (no mutation on read); isolate write initialization in private `mutableTeams` / `mutableLabels`; export `UNSAFE_OBJECT_IDS` and `isPlainObject`.
- `server/test/sync.test.js`: register `t.after(stop)` for `initSync()` tests to prevent stale `clearInterval` handles from corrupting Node 26 `mock.timers` across tests; align `server/test/extension.test.js` fake `EventBus` with `on(): () => void`.

## Verification status (branch `chore/standards-v1-5`)

All strict conformance gates pass with zero errors, zero warnings, zero `@ts-nocheck`, and zero `oxlint-suppressions.json` baselines:

- `npm run typecheck`: 0 errors across `tsconfig.fork-types.json` (`skipLibCheck: false`), `tsconfig.fork-node.json`, and `tsconfig.fork-browser.json`.
- `npm run lint`: 0 errors and 0 warnings across `eslint .` and `oxlint --type-aware --deny-warnings .` (73 Tier 2 files selected, 0 Tier 1/Tier 3 leaks).
- `npm run format:check`: 0 errors across `prettier --ignore-path .prettierignore.fork --check .` and `oxfmt --check .` (87 files).
- `actionlint -shellcheck "$(command -v shellcheck)" .github/workflows/ci.yml`: 0 errors (checksum-verified `amd64` and `arm64`/`aarch64` downloads).
- `npm test`: 205 pass, 0 fail.
- `npm run build`: succeeded (`vite build` in 393ms).
- Tier 1 check: 24/24 untouched upstream files have zero diff vs `upstream/main`.

## Narrow tool-level exceptions

- `QX-001` (`src/core/store.d.ts`): `import/no-mutable-exports` on `export declare let TODAY: Date;` matches upstream `src/core/store.js`'s live `export let TODAY` binding without modifying the mixed-ownership upstream module.
