# Standards Adoption Record

- **Baseline:** [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) (agent instructions link [latest](https://fitchhub.com/standards/agent-baseline.md)).
- **JavaScript/TypeScript standard:** [Strict Oxlint and Oxfmt Engineering Standard v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md) (agent instructions link [latest](https://fitchhub.com/standards/oxlint-oxfmt.md)).
- **Repository type:** Upstream fork of `gr8rstudio/gr8r-studio` (`upstream/main` at `b432d9e`, fork base `origin/main` at `49aebf0`).
- **Package manager and runtime:** `npm` (`npm ci --ignore-scripts`), `engines.node >= 24.5.0`, `.nvmrc` = `26`, local verification on Node `v26.15.1`.

## Resolved toolchain

| Tool             | Pinned version / digest                                                              | Role                                                    |
| ---------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `oxlint`         | `1.99.0`                                                                             | Type-aware lint on Tier 2 fork-owned JS                 |
| `oxfmt`          | `0.84.0`                                                                             | Formatting on Tier 2 fork-owned supported files         |
| `tsrs`           | `7.1.0`                                                                              | Type-aware lint backend for Oxlint                      |
| `typescript`     | `7.1.2`                                                                              | Reference compiler for fork JS and declaration projects |
| `@types/node`    | `24.19.5`                                                                            | Node 24.5+ compatible ambient types                     |
| `actionlint`     | `1.7.12` (`sha256:8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8`) | GitHub Actions workflow linting                         |
| `shellcheck`     | `0.12.0` (`sha256:28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754`) | Inline workflow shell linting                           |
| `node:26-alpine` | `sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33`            | Multi-arch build and runtime base image in `Dockerfile` |

## Ownership split (base `49aebf0` vs `upstream/main` `b432d9e`)

Note on live git inventory: `HEAD` at `49aebf0` has **137** tracked files: **24** untouched upstream (Tier 1, of which 7 are `.js`), **57** added fork-owned (Tier 2, of which 38 are `.js`), **56** modified mixed-ownership (Tier 3, of which 42 are `.js`), plus **7** deleted upstream files. All **87** pre-existing `.js` files divide into **38** Tier 2 fork-owned and **49** non-fork-owned (7 Tier 1 + 42 Tier 3).

### Formatting and linting ownership

- **Tier 1 (untouched upstream):** Keep upstream ESLint/Prettier native checks. Excluded from `.oxlintrc.json` and `.oxfmtrc.json`. Upstream `.prettierrc.json`, `.prettierignore`, and `.editorconfig` remain pristine.
- **Tier 2 (fork-owned):** Enforced via `.oxlintrc.json` (v6.2 Appendix A, `typeAware: true`, `denyWarnings: true`, selecting the 38 fork-owned `.js` files plus the 12 fork-owned `.d.ts` seam declarations; 0 untouched or mixed `.js` files), `.oxfmtrc.json` (`printWidth: 160`, 2 spaces, `singleQuote: true`, `trailingComma: "all"`, `arrowParens: "avoid"`, LF, final newline, `sortImports: false`), `tsconfig.fork-node.json`, `tsconfig.fork-browser.json`, and `tsconfig.fork-types.json` (`skipLibCheck: false`).
- **Tier 3 (mixed ownership):** Checked by ESLint (`eslint .`) and Prettier (`prettier --ignore-path .prettierignore.fork --check .`). Axes 1 to 4 enforced on fork-changed hunks and seams (including `src/core/store.js`).
- **Seam declarations (new Tier 2 `.d.ts`):** Sibling `.d.ts` files type the 11 directly imported upstream `.js` modules so `tsc` checks strictly the 38 fork-owned `.js` files without modifying upstream sources or using `@ts-nocheck`: `types/fork-domain.d.ts`, `src/actions/actions.d.ts`, `src/core/constants.d.ts`, `src/core/icons.d.ts`, `src/core/store.d.ts`, `src/core/utils.d.ts`, `src/data/seed.d.ts`, `src/overlays/modals.d.ts`, `src/shell/layout.d.ts`, `src/shell/render.d.ts`, `src/ui/helpers.d.ts`, `src/ui/toast.d.ts`.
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
- `src/styles/pages/design-system.css`
- `src/styles/pages/mission-control.css`
- `src/ui/execution.js`
- `src/views/docs.js`

Added by this conformance migration:

- `.oxlintrc.json`, `.oxfmtrc.json`, `.prettierignore.fork`
- `tsconfig.json`, `tsconfig.fork-node.json`, `tsconfig.fork-browser.json`, `tsconfig.fork-types.json`
- `docs/adoption.md`
- `types/fork-domain.d.ts`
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

- `npm run format:check` — `prettier --ignore-path .prettierignore.fork --check . && oxfmt --check .`
- `npm run lint` — `eslint . && oxlint --type-aware --deny-warnings .`
- `npm run typecheck` — `tsc -p tsconfig.fork-types.json --noEmit && tsc -p tsconfig.fork-node.json --noEmit && tsc -p tsconfig.fork-browser.json --noEmit`
- `actionlint -shellcheck "$(command -v shellcheck)" .github/workflows/ci.yml`
- `npm test` — `node --test 'server/test/*.test.js'`
- `npm run build` — `vite build`
- Tier 1 check — `git diff --quiet upstream/main HEAD -- <all 24 Tier 1 paths>`

## Axes 1 to 4 fixes completed on branch `chore/standards-v1-5`

- `server/server.js`: strict `isValidSyncState` validation on `POST /api/sync` (reusing `UNSAFE_OBJECT_IDS` and `isPlainObject` from `src/core/domain.js`, validating `baseRev`, all keyed collections, `projOrder`, `prefs`, `views`, `collapsed`); listener cleanup in `readRawBody`; unified `sendPayloadTooLarge` across `/api/auth`, `/api/blobs`, `/api/webhooks/github`, `/api/sync`, and catch fallback; destroy failed streaming responses after headers sent.
- `server/api.js`: validate every item in batch `POST /api/tasks` is a plain object (returning HTTP 400 `DomainError`).
- `src/core/sync.js`: idempotent teardown returned by `initSync()` clearing the 30 s interval, `online`/`storage`/`visibilitychange` listeners, retry timer, `eventAbort`, and `setOnSave`; reuse canonical token helpers from `src/features/workspace-api.js`; track background tasks.
- `src/features/workspace-api.js`: export canonical `TOKEN_KEY`, `readSavedToken`, `writeSavedToken` guarding `localStorage`.
- `src/core/idb.js`: reset `opening` on transient failure, synchronous throw, `onblocked`, and `onversionchange`; track `abandoned` so late `onsuccess` connections close immediately.
- `src/core/store.js` (Tier 3 seam): surface persistence failures (both rejections and `false` return) via `S.ui.persistError`; validate delta array shape, upsert rows, bounded unique `positions` tuples, safe own keys, and reject `state.data` overwrites in `applyDeltas` while keeping own data property `__proto__` safe inside nested metadata patches.
- `extensions/gr8r-recovery.js`: unsubscribe `pi.events` on `session_shutdown` and track in-flight `refresh` promises.
- `src/overlays/popover-interaction.js`: return an idempotent cleanup handle removing viewport and `visualViewport` listeners.
- `src/core/dates.js`: replace module-global mutable `cachedZone` with an immutable `KNOWN_ZONES` map and pure on-demand custom zone formatting.
- `src/core/domain.js`: make `ensureTeams` and `ensureLabels` read-pure (no mutation on read); isolate write initialization in private `mutableTeams` / `mutableLabels`; export `UNSAFE_OBJECT_IDS` and `isPlainObject`.
- `server/test/sync.test.js`: register `t.after(stop)` for `initSync()` tests to prevent stale `clearInterval` handles from corrupting Node 26 `mock.timers` across tests; align `server/test/extension.test.js` fake `EventBus` with `on(): () => void`.

## Outstanding migration work (not suppressed or waived)

Strict configs are installed unweakened (`typeAware: true`, `denyWarnings: true`, strict compiler options, zero `@ts-nocheck`, zero `oxlint-suppressions.json`). Remaining work to bring the 38 Tier 2 `.js` files (19,907 lines) to green under `oxlint --type-aware --deny-warnings .` and `tsc`:

- Add JSDoc types and resolve type-checking diagnostics in `tsconfig.fork-node.json` (3,492 errors across 31 fork-owned files, 0 upstream errors) and `tsconfig.fork-browser.json` (1,399 errors across 16 fork-owned files, 0 upstream errors). Largest files: `src/core/domain.js` (1,070), `server/test/server.test.js` (370), `cli/gr8r.js` (341), `server/test/cli.test.js` (199), `server/test/domain.test.js` (184), `server/test/extension.test.js` (174), `server/api.js` (134).
- Resolve 16,488 `oxlint --type-aware --deny-warnings .` diagnostics across the 38 fork-owned `.js` files (mostly cascading `typescript/no-unsafe-*` from untyped JS, `strict-boolean-expressions`, `curly`, `restrict-template-expressions`, `no-floating-promises`, 4 `import/no-cycle` edges across `src/core/sync.js` and `src/features/needs-inbox.js`, and 2 `max-lines` findings on `src/core/domain.js` and `cli/gr8r.js`).

## Narrow tool-level exceptions

- `QX-001` (`src/core/store.d.ts`): `import/no-mutable-exports` on `export declare let TODAY: Date;` matches upstream `src/core/store.js`'s live `export let TODAY` binding without modifying the mixed-ownership upstream module.
