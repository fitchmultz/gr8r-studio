# Standards Adoption and Fork Ownership Boundaries

- **Authoritative pinned record:** [.fitchhub/standards-record.json](../.fitchhub/standards-record.json) is the sole machine-verified record of pinned FitchHub standards, standing waivers, and per-file size overrides. Agent instructions link the canonical latest documents ([agent baseline](https://fitchhub.com/standards/agent-baseline.md) and [Strict Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md)).
- **Authoritative versions and receipts:** `package.json`, `package-lock.json`, `actions.lock.json`, `.nvmrc`, and live `.github/workflows/ci.yml` run logs own exact dependency/tool versions, container and GitHub Actions digests, and verification outputs. Do not duplicate point-in-time version tables, file counts, or test receipts in prose.
- **Repository type:** Upstream fork of `gr8rstudio/gr8r-studio` (pinned untouched upstream baseline commit `b432d9e660c9e2431d7189985fc0c64df5616ea1`).

## Three-tier ownership split

### Tier 1 — Untouched upstream files (16)

Guarded byte-for-byte against upstream commit `b432d9e660c9e2431d7189985fc0c64df5616ea1` by `scripts/check-tier1-upstream.sh`. Upstream `.prettierrc.json`, `.prettierignore`, and `.editorconfig` remain pristine, and Tier 1 files stay excluded from `.oxlintrc.json` and `.oxfmtrc.json`:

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
- `src/styles/states.css`
- `src/styles/views/table.css`
- `vercel.json`
- `vite.config.js`

### Tier 2 — Fork-owned files

Includes all fork-added files (server, CLI, Pi coding-agent/Durable/Roam integrations, policy/CI tooling, tests, docs, and seam `.d.ts` declarations), decomposed `src/actions/` modules, and heavily modified (>50%) upstream units graduated into fork ownership. Enforced by:

- **Lint and format:** `oxlint --type-aware --deny-warnings .` (`.oxlintrc.json`) and `oxfmt --check .` (`.oxfmtrc.json`).
- **Type checking:** All five projects inherit `tsconfig.base.json` and are referenced from the root `tsconfig.json`. `tsconfig.fork-browser-tests.json` provides Node and DOM types to the five tests that import browser modules, so the Node project stays DOM-free. Compiler flag waivers are recorded and probed in `.fitchhub/standards-record.json`.
- **Policy and supply-chain gates:** `sh tools/check-size.sh`, `node tools/check-waivers.mjs --probe`, `node scripts/check-action-pins.mjs`, `bash scripts/check-tier1-upstream.sh`, `bash scripts/ci/install-lint-tools.sh`, `node scripts/check-packed-consumer.mjs`, and `npm audit`.

### Tier 3 — Remaining mixed-ownership upstream files (<50% fork delta)

Remaining modified upstream browser modules, styles, and root upstream config files (excluded from `.oxlintrc.json` and `.oxfmtrc.json`) remain checked by ESLint (`eslint .`) and Prettier (`prettier --ignore-path .prettierignore.fork --check .`) to minimize upstream merge friction. Fork-authored hunks and seams in Tier 3 still follow baseline correctness, boundary-validation, and deterministic-lifetime invariants.
