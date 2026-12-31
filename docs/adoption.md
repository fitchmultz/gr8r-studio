# Standards adoption and fork ownership

[The standards record](../.fitchhub/standards-record.json) pins the [agent baseline](https://fitchhub.com/standards/agent-baseline.md), [Oxlint and Oxfmt](https://fitchhub.com/standards/oxlint-oxfmt.md), the waiver schema, and any standing waivers or size overrides. CI executes `tools/check-waivers.mjs --probe` and the shared size gate, extended to classify Dockerfiles with the shell limits. Dependency versions, action commits, and image digests live in the manifests and locks. This private npm package is installed from Git, with no release workflow.

## Ownership

- **Tier 1:** [The upstream check](../scripts/check-tier1-upstream.sh) owns the pinned `gr8rstudio/gr8r-studio` revision and exact pristine paths. It checks that each path exists as an upstream blob and a tracked file here, then compares the two revisions. Leave these files out of the fork's Ox profiles.
- **Tier 2:** Standalone fork modules (2a), additions inside the browser package (2b), and graduated files use the full fork checks. The root package itself is fork-maintained. ESLint also enforces the shared domain's import boundary and keeps external runtime dependencies out of the CLI and server. `src/main.js` loads styles, event listeners, and action registrations in order; its side-effect imports are intentional.
- **Tier 3:** Mixed upstream modules and styles keep upstream ESLint and Prettier settings. The Ox configs and `.prettierignore.fork` partition formatter ownership. Reassess edited files against the pinned revision on change or sync. Graduate a file when surviving fork additions and replacements exceed half its current lines, excluding mechanical moves, or when sync ends. Keep the baseline's correctness and ownership guarantees on every changed seam.

## Compiler and host boundaries

`npm run typecheck` builds the project graph from `tsconfig.json`. Every project checks maintained sources with exact optional properties. The Node project has no DOM globals. Browser code and browser tests use their own projects, including the Chrome lab. `tsconfig.fork-types.json` strictly checks all maintained declarations, including the upstream browser seams. Browser-only state lives in `types/workspace-ui.d.ts`, outside the domain types shipped to Node.

Only these host programs use the declaration accommodation in §4.2. On SDK changes, run `node_modules/.bin/tsc -p <config> --noEmit --skipLibCheck false` for each, and remove the setting when clean:

- `roam/tsconfig.json`: Roam's plugin and its JS, TS, and browser fixtures. Chord `dist/contracts/evolve.d.ts` (member shapes) and Roam `dist/src/app.d.ts` and `dist/src/things/jobs.d.ts` (principal and job JSON fields) fail TS2344. Pi Env `dist/remote-env.d.ts` imports the removed `node:path` type `PlatformPath` (TS2305).
- `tsconfig.fork-node-hosts.json`: the Pi and Durable extensions, their host tests and compatibility scripts, and ESLint's config. Chord has the same TS2344 conflict. Pi coding-agent `dist/core/tools/find.d.ts` references `path.PlatformPath` (TS2694). Google GenAI `dist/node/node.d.ts` expects `RequestInfo` and `HeadersInit` in the DOM-free Node host (TS2552 and TS2304). `eslint-plugin-import-x/lib/` and `eslint-import-context/lib/types.d.ts` reference optional TypeScript ESLint peers (TS2307) whose compiler peer range excludes this TypeScript release.

These hosts do not replace strict declaration checks. `scripts/check-packed-consumer.mjs` installs the tarball and real host peers outside the checkout, exercises both JavaScript exports and the CLI, and compiles the installed declaration inventory with strict Node resolution. The application and host tests exercise the runtime contracts.

The root npm override updates only `ws@8.23.2`, pinned by the official Roam host, to `8.23.4` for [GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w) and [GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525). Remove it when the official host resolves a fixed version and `npm audit` and the Roam tests pass without it.

## Browser verification

After `npm run build`, run `node scripts/browser-lab.mjs` with Google Chrome installed. The lab drives task creation from the keyboard through validation, saving, and reload at desktop and narrow widths. It measures interaction duration and layout shifts separately from the axe WCAG 2.2 A/AA scans. These are controlled lab results, not field percentiles. See [AGENTS.md](../AGENTS.md) for the remaining local and CI checks.
