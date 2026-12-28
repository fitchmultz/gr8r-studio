---
name: gr8r-studio
description: Read, search, create, and update Gr8r Studio projects, tasks, claims, subtasks, comments, and docs through the gr8r Pi tool or CLI. Use for personal project work in Gr8r Studio.
---

# Gr8r Studio (`gr8r`)

Make targeted workspace changes through the `gr8r` Pi tool or CLI. Never overwrite the whole workspace via `/api/sync`.

## Pi Tool vs CLI

- **Pi tool (preferred for routine task and doc work):** Supports `status`, `inbox`, `projects`, `tasks`, `task_view`, `task_create`, `task_update`, `task_done`, `task_cancel`, `task_claim`, `task_release`, `comment_add`, `comment_update`, `subtask_done`, `doc_view`, `doc_upsert`, and `search`.
  - **Coding agent (Official Pi and Fitch Pi):** `gr8r` is registered with deferred exposure. Load it with `tool_search` (`"gr8r"`), or call `tools.gr8r(...)` from `codemode`.
  - **Pi Roam:** `gr8r` is exposed directly as a tool (`gr8r(...)`) and in codemode (`tools.gr8r(...)`). There is no `tool_search` in Pi Roam.
  - **Pi Durable:** Install `createGr8rDurableExtension` from `gr8r-studio/durable` into your Durable registry (`registry.install(createGr8rDurableExtension({ url, token }))`).
  - Pass `keys: ["PID-201", "PID-202"]` to batch `task_view`, `task_update`, `task_done`, or `task_cancel`; batches stop at the first error, so inspect affected tasks before retrying.
  - Pass returned `offset` values to page long results. Claims and receipts automatically attribute to the current Pi session.
  - `doc` identifies a document by ID, slug, or exact title. It’s required for `doc_view` and optional for `doc_upsert`. Use `project` to disambiguate. Without `doc`, `doc_upsert` requires `project` and `title`.
  - For `tasks`, filter by `open` or comma-separated statuses and priorities. Inbox `type` accepts a comma-separated list or `all`.
- **CLI (`gr8r`):** Use for operations outside the Pi tool schema: `project create|update|delete|view`, `doc delete`, `comment delete`, `labels`/`label *`, `task claim --next`, `task reopen|delete`, `subtask add|update|undone|promote|remove`, `inbox read|unread`, `attach`/`files`/`file *`, `pr-sync`, and `activity`. Run `gr8r --help` or `gr8r <cmd> --help` for exact flags.
  - **CLI installation prerequisite:** Do not assume `./cli/gr8r.js` exists in an arbitrary working directory. Install the `gr8r` binary on `PATH` (for example via `npm link` or a global install of `gr8r-studio`). Only fall back to `node <SKILL_DIR>/../../cli/gr8r.js` when this skill is loaded from an installed `gr8r-studio` package or repo checkout; a standalone copy of `SKILL.md` outside the repo requires `gr8r` on `PATH`.

## Tracking results

- Reuse the checklist or pass `subtasks` to `task_create` for multiple requested results. Name outcomes, not just phases. Skip this for one-offs.
- One PR can prove several results. Mark those together with `subtask_done` using IDs or 1-based positions, e.g. `targets: ["2", "4"]`. After each milestone, account for the other requested results.
- Receipts and rollover evidence can show one unchecked item in list order. For parallel changes to the same task, the higher `rev` is newer even if it appears first. Use `task_view` for the full current list. The tracker shows progress, not permission or priority. Respect the latest request and holds. Link to the checklist from your task note instead of copying it.

## Handling `uncertain` interrupted writes

- In Pi Durable and Pi Roam, if a mutating call crashes or loses connectivity after dispatch against a legacy server (without `Idempotency-Key` support), a changed endpoint, or an expired recovery window, `gr8r` fails closed with `isError: true`, `status: "uncertain"` (`outcomeUnknown: true`), and the original `apiBase` endpoint.
- Do not blindly retry an `uncertain` write. Reconcile state on the reported workspace (`apiBase`) first:
  - `task_create`: check `tasks` or `search` to verify whether the task was created.
  - `doc_upsert`: check `doc_view` or `search` to verify whether the document was saved.
  - All other mutations (`task_update`, `task_claim`, `task_release`, `task_done`, `task_cancel`, `comment_add`, `comment_update`, `subtask_done`): check `task_view` on the target task key(s) before retrying.

## Connectivity & Auth

- Set `GR8R_URL` to your server’s base URL before starting Pi or the CLI. Without an override or saved URL, the CLI defaults to Mitch’s server.
- On tailnet/loopback routes, `gr8r` auto-fetches `GR8R_TOKEN` from `GET /api/config`. Non-tailnet routes require `GR8R_TOKEN` or `--token`.
- Run `gr8r config show` and `gr8r status` to verify endpoint and auth. Set `GITHUB_TOKEN` when `gr8r pr-sync` inspects private GitHub repositories.

## Key CLI Patterns

- Commands accept human keys (`PID`, `PID-201`, `me`, `none`) and `--json`.
- Pass multiline Markdown over stdin with `-` and a single-quoted heredoc so backticks and `$` survive shell parsing:

```bash
gr8r task create "Slice 1: Usage Ledger" -p PID --priority high -a me --desc - <<'EOF'
#### Goal
Surface **UsageDoc** totals in `chat-projection.ts`.
EOF

gr8r task claim --next -p PID
gr8r task done PID-201 --commit abc1234 --pr fitchmultz/pi-durable#42 --verified "Verified live"
gr8r comment add PID-201 "Need approval before rotating webhook secret." --needs-owner
gr8r attach PID-201 ./qa-screenshot.png
gr8r pr-sync --url https://github.com/fitchmultz/pi-durable/pull/447
```

## Optional: Mitch’s Tailscale and device routing

- Client devices connect to `https://m1-mbp.tail854973.ts.net:8443` (never target `127.0.0.1:4180` remotely).
- When split-Tailscale DNS or routing requires a local proxy, `gr8r` falls back to `http://127.0.0.1:1055`.
- **Pi Durable (app) cloud sessions (off-tailnet):** Run `gr8r` through `local_device` (`action: "execute"`, `tool: "bash"`) on an online connected device (`m1-mbp`, `mitchs-m5-mbp`, or `alienarchy`).

## Pi Runtimes & Compatibility

- **Coding agent (Official Pi and Fitch Pi):** Loaded via `package.json#pi`, providing the deferred `gr8r` tool (discovered via `tool_search`), the `/gr8r` quick view, and Posthorse recovery evidence.
- **Pi Durable (`@earendil-works/pi-durable`):** Import `createGr8rDurableExtension` from `gr8r-studio/durable` and register it with `registry.install(createGr8rDurableExtension({ url, token }))`. Uses `Idempotency-Key` receipts for safe crash recovery on upgraded servers and fails closed as `uncertain` otherwise.
- **Pi Roam (`@earendil-works/pi-roam`):** Install the repository as a Chord plugin (`fitchmultz.gr8r`, declared via `package.json#chord.plugins`). Exposes `gr8r` directly (and `tools.gr8r()` in codemode, with no `tool_search`) plus a transcript tool card. For CLI fallback in Roam, install `gr8r` on `PATH`, optionally place this skill under `~/.config/pi/skills` or `<repo>/.pi/skills`, and pass `GR8R_URL`/`GR8R_TOKEN` (plus `--agent` or `GR8R_AGENT` when attributing claims, since Roam does not inject `PI_SESSION_ID`).
