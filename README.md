# Gr8r Studio

Gr8r Studio is a project tracker for people and coding agents. Keep tasks, specs and files together, see what's blocked, and check who's working on what. A linked GitHub pull request can move a task into review and mark it done when merged.

This fork of [gr8rstudio/gr8r-studio](https://github.com/gr8rstudio/gr8r-studio) adds a shared workspace you can host yourself, a command-line client and a [Pi](https://github.com/earendil-works/pi) integration.

## Choose where your work lives

Use Node.js 26.15.1, which CI qualifies; the declared engine range is `>=24.5.0` (Node 24 is not CI-qualified). From the repository root, run `npm ci --ignore-scripts` once.

### Just this browser

Run `npm run dev` and open the local URL Vite prints. Your work stays in this browser's IndexedDB. Each browser has its own copy, even if you publish the static site built by `npm run build`.

### A shared workspace

Use the server if you want to work across devices or let agents update the same tasks you see in the browser. Start it locally:

```bash
npm run build:server
export GR8R_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
npm --prefix server start
```

Open [localhost:4180](http://127.0.0.1:4180) to initialize the workspace. The server stores your work in SQLite and saves attachments on disk. The command above generates a temporary token. For a permanent setup, see [deployment, backups and private access](docs/deployment.md).

## Use the CLI and Pi

In a second terminal at the repository root, point the CLI at your server. **Without a configured URL, the CLI defaults to my personal server.** Direct local connections get the token automatically. For other routes, set `GR8R_TOKEN` if required.

```bash
export GR8R_URL=http://127.0.0.1:4180
node cli/gr8r.js status
node cli/gr8r.js projects
node cli/gr8r.js tasks --ready
```

To try the same workflow in Pi, start it from that shell with the local extension and skill:

```bash
pi -e ./extensions/gr8r.js --skill ./skills/gr8r-studio/SKILL.md
```

Type `/gr8r` to browse claimed and in-progress tasks without a model turn. Use `/gr8r GS` to filter by project or `/gr8r GS-106` to open a task directly. Scroll with the arrow or page keys. Press Esc, Enter or `q` to go back.

You can also ask Pi: “Use Gr8r to list tasks that are unblocked and unclaimed.” In the coding agent, `gr8r` is deferred and discovered via `tool_search`. The [Gr8r skill](skills/gr8r-studio/SKILL.md) covers claiming work, posting updates, reconciling interrupted writes, and linking pull requests.

### Pi Durable and Pi Roam

- **Pi Durable (`gr8r-studio/durable`):** Import `createGr8rDurableExtension` from `gr8r-studio/durable` and register it with your Durable registry. The server's SQLite `Idempotency-Key` support enables safe crash recovery on upgraded servers.
- **Pi Roam (`roam/`):** Load this repository as a Chord plugin (`fitchmultz.gr8r`, declared in `package.json#chord.plugins`). Roam registers `gr8r` directly via `roam/worker.ts` (plus `tools.gr8r()` in codemode, without `tool_search`), manages per-workspace connection settings and secrets via `roam/server.ts` and `roam/settings.ts`, and adds both the settings UI (`roam/settings-ui.tsx`) and transcript tool card (`roam/gr8r-card.tsx`) through `roam/web.tsx`.

## Working on Gr8r Studio

See the [architecture guide](docs/architecture.md) for how the browser, server, and Pi runtimes share changes. AI agents exploring or editing the repo should start with [AGENTS.md](AGENTS.md). Run `npm test` for Node unit/API/CLI/extension/Roam-settings tests (`server/test/*.test.js`, including `roam-settings.test.js` and `roam-ui.test.js`), `npm run test:roam` for Roam browser UI tests (`server/test/roam-card.test.tsx` and `server/test/roam-settings.test.tsx`), and `node scripts/verify-6cell-matrix.mjs` (when the 6 provisioned Pi 1.12.0 hosts are available locally) to verify across Official and Fitch Pi coding-agent, Durable, and Roam hosts.

We test on macOS, Linux and Android (Termux). Windows support for the Pi extension and skill is best effort. Issues and pull requests for Windows bugs are welcome.
