# Gr8r Studio

Read and update Gr8r Studio projects, tasks, claims, comments, subtasks, and docs. Open a step in Roam to review the changes, copy the result, or check which workspace to verify after an interrupted write.

Load the Gr8r Studio repository as a Roam plugin source. The worker facet registers `fitchmultz.gr8r` by default. Its `gr8r` tool works with codemode on or off.

On Fitch Pi Roam, mention `@gr8r-studio` before or during a session to load the bundled skill. On Roam without plugin skills, install `skills/gr8r-studio` under `~/.config/pi/skills/` on the execution machine to use the same mention.

Set `GR8R_URL` and, if required, `GR8R_TOKEN` in the worker environment (setting `GR8R_TOKEN` requires `GR8R_URL`). If neither is set, the plugin looks for `~/.config/gr8r/config.json` in the conversation's execution environment. Set `GR8R_AGENT` to override the session identity used for claims.

Start with `gr8r({ action: "status" })` to check the workspace. Recent tasks in the prompt are reminders, not live state. If an interrupted write reports an uncertain outcome, inspect the task or document before retrying.

From the repository root, run `npm test` for the bundle and rendering checks. Run `npm run test:roam` for the desktop and phone interactions in headless Chrome or Chromium. Set `CHROMIUM_BIN` if Roam cannot find your browser.
