---
name: gr8r-studio
description: Read, search, create, and update Gr8r Studio projects, tasks, claims, subtasks, comments, and docs through the gr8r Pi tool or CLI. Use for personal project work in Gr8r Studio.
---

# Gr8r Studio (`gr8r`)

Use `gr8r` to make targeted workspace changes. Never overwrite the whole workspace through `/api/sync`. The tool, CLI, and domain endpoints update the same records and keep open browser tabs in sync.

## Using the Pi tool

Find the deferred `gr8r` tool with `tool_search` using query `"gr8r"`. Inside codemode, call `tools.gr8r({ action: "tasks", project: "PID", status: "open" })`. Run `status` to check the connection, then `tasks` or `search` to find keys. Use `task_view` to find subtask and comment IDs. When a result shows a continuation, pass its `offset` in the same read call.

Use `keys: ["PID-201", "PID-202"]` to view, update, complete, or cancel several tasks. Changes run in order and stop at the first error; inspect the affected tasks before retrying. Claims and receipts use the current Pi session automatically. Use the CLI for commands the Pi tool does not expose, such as project creation, attachments, and PR sync.

## Running the CLI

Run `gr8r` directly (installed at `~/.local/bin/gr8r`), or invoke the bundled script relative to this skill directory if `~/.local/bin` is not on `PATH`:

```bash
gr8r status
# Fallback when ~/.local/bin is not on PATH:
node <SKILL_DIR>/../../cli/gr8r.js status
```

In cloud `pi-durable` chats (which are not directly on the tailnet), run `gr8r` through `local_device` (`action: "execute"`, `tool: "bash"`, `args: { command: "gr8r ..." }`) on an online personal device (`m1-mbp`, `mitchs-m5-mbp`, or `alienarchy`).

## Endpoint, Auth, and Tailscale Proxy Resolution

Gr8r Studio runs on the M1 and is served privately across the tailnet via Tailscale Serve at `https://m1-mbp.tail854973.ts.net:8443` (do not target `127.0.0.1:4180` from client devices). `gr8r` resolves connection settings automatically:

1. **Server URL:** `--url <url>`, `GR8R_URL`, `~/.config/gr8r/config.json` (`"url"`), or `https://m1-mbp.tail854973.ts.net:8443`.
2. **Token:** `--token`, `GR8R_TOKEN`, `~/.config/gr8r/config.json`, or fetched automatically from `GET <url>/api/config` on private Tailscale Serve / loopback routes (refreshing once on `401`). Non-Tailscale routes withhold `/api/config` bootstrap and require `GR8R_TOKEN` or `--token`.
3. **Proxy:** `--proxy`, `GR8R_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, or `~/.config/gr8r/config.json` (`"proxy"`), routed through Node's built-in `http.Agent` / `https.Agent` `proxyEnv` support. When a `*.ts.net` hostname cannot connect directly (for example on split-Tailscale machines running `ts-personal`), `gr8r` automatically falls back to `http://127.0.0.1:1055`.

Check connectivity and configured defaults at any time:

```bash
gr8r config show
gr8r status
```

## Common Workflows

All commands accept human keys (`PID`, `PID-201`, `me`, `none`) as well as internal IDs, and support `--json` for structured output.

- Familiar aliases work: `project list`, `task show`, `task edit`, `task complete`, and `doc list`. Status aliases like `in_progress` and `in-review` map to `progress` and `review`.
- For multiline Markdown, use `--desc - <<'EOF'`. Quote `EOF` so the shell leaves backticks and `$` expressions intact. Task and doc creation and comment add/update also read piped text when omitted; task update only reads stdin when explicitly asked with `-`.

Run `gr8r task create --help` (or add `--help` to another command) for usage, flags, and examples.

### Inspect projects and tasks

```bash
gr8r projects
gr8r project view PID
gr8r tasks -p PID,OTHER -s open -n 20
gr8r tasks -p PID --ready
gr8r task view PID-201 PID-202
gr8r search "UsageDoc"
gr8r inbox --unread
gr8r activity -p PID --limit 20
```

### Create a project or task (with Markdown descriptions)

Pass multi-line Markdown descriptions over stdin (`--desc -`) so headings (`####`), bold (`**`), inline code (`` ` ``), fenced code blocks, lists, and `https://` links convert cleanly into the drawer's rich-text format without shell-quoting issues:

```bash
gr8r project create "Pi Durable" --key PID --status active

gr8r task create "Slice 1: Usage Ledger" \
  -p PID \
  --priority high \
  -a me \
  -l backend,frontend \
  --due 2026-11-16 \
  --subtask "Wire projection" \
  --subtask "Add tests and verify live" \
  --desc - <<'EOF'
#### Goal

Surface **UsageDoc** totals in `chat-projection.ts`.

- Include root turns and child runs
- Verify light and dark themes
EOF
```

CLI vocabulary:

- **Task status:** `backlog`, `todo`, `progress`, `review`, `done`, `canceled` (`open` is accepted as a filter on `gr8r tasks` and excludes both `done` and `canceled`)
- **Priority:** `urgent`, `high`, `medium`, `low`, `none`
- **Labels:** workspace-editable (`gr8r labels` lists current labels; `gr8r label create <name> [--color indigo]` adds custom labels)
- **Project status:** `planning`, `active`, `risk`, `hold`, `complete`

### Track progress, subtasks, and verification receipts

```bash
# Atomically claim a specific ready task (or --next highest-priority ready slice) for this agent session
gr8r task claim PID-201 --ttl 4h
gr8r task claim --next -p PID

# Release a claim (for example when pausing or handing off)
gr8r task release PID-201 --status todo

# Move a task to In Progress
gr8r task start PID-201 -a me

# Check off subtasks by ID, index, or exact title
gr8r subtask list PID-201
gr8r subtask done PID-201 1 "Verify live"
gr8r subtask done PID-201 --all

# Add a new subtask or promote one to a full task
gr8r subtask add PID-201 "Run production smoke check"
gr8r subtask promote PID-201 s_01_2

# Create or filter parent/child sub-issues inside a project
gr8r task create "Sub-slice: Schema migration" -p PID --parent PID-201
gr8r tasks -p PID --parent PID-201
gr8r tasks -p PID --parent none

# Link a follow-up to the task that uncovered it, and optionally block on that task
gr8r task create "Follow-up slice" -p PID --discovered-from PID-201 --dep PID-201

# Complete one or more tasks with a verification receipt
gr8r task done PID-201 PID-202 --commit abc1234 --pr owner/repo#42 --verified "Verified live"

# Cancel a superseded or out-of-scope task without deleting its rationale
gr8r task cancel PID-201 --comment "Superseded by PID-204."

# Update fields, dependencies, or append Markdown notes
gr8r task update PID-202 --add-dep PID-201 --due 2026-11-18 --append-desc - <<'EOF'
#### Follow-up

Confirmed SSE updates land immediately.
EOF

# Fetch current GitHub PR metadata, or refresh every PR already linked to a task
gr8r pr-sync --url https://github.com/fitchmultz/pi-durable/pull/447
gr8r pr-sync --task PID-206

# Escalate a blocker or decision directly to the owner's Inbox
gr8r comment add PID-201 "Need approval before rotating production webhook secret." --needs-owner
gr8r comment update PID-201 c_01_1 "Approved and rotated." --clear-needs-owner

# Triage and clear Inbox notifications
gr8r inbox --unread
gr8r inbox read --all -p PID

# Attach persisted screenshots / QA artifacts directly to a task or project
gr8r attach PID-201 ./qa-screenshot.png
gr8r files -t PID-201

# Create and update Markdown Project Docs (architecture specs, runbooks, decisions)
gr8r doc create "Architecture & Runbook" -p PID --pinned --body - <<'EOF'
#### Service Topology

Authoritative state lives in `server/data/state.sqlite` (WAL mode, backed up via `GET /api/backup/sqlite`) with binary blobs in `server/data/blobs/`.
EOF
gr8r docs -p PID
gr8r doc view architecture-runbook -p PID
```

For private GitHub pull requests, set `GITHUB_TOKEN` with repository access. The Gr8r token is used only for the Gr8r server.
