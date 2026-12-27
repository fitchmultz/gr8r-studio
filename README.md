# Gr8r Studio

Gr8r Studio is a project tracker for people and coding agents. Keep tasks, specs and files together, see what's blocked, and check who's working on what. A linked GitHub pull request can move a task into review and mark it done when merged.

This fork of [gr8rstudio/gr8r-studio](https://github.com/gr8rstudio/gr8r-studio) adds a shared workspace you can host yourself, a command-line client and a [Pi](https://github.com/earendil-works/pi) integration.

## Choose where your work lives

Use Node.js 24.5 or later (the repo pins Node 26). From the repository root, run `npm ci` once.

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

You can also ask Pi: “Use Gr8r to list tasks that are unblocked and unclaimed.” The [Gr8r skill](skills/gr8r-studio/SKILL.md) covers claiming work, posting updates and linking pull requests.

## Working on Gr8r Studio

See the [architecture guide](docs/architecture.md) for how the browser and server share changes. AI agents exploring or editing the repo should start with [AGENTS.md](AGENTS.md).

We test on macOS, Linux and Android (Termux). Windows support for the Pi extension and skill is best effort. Issues and pull requests for Windows bugs are welcome.
