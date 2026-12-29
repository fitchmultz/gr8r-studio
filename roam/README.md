# Gr8r Studio

Read and update Gr8r Studio projects, tasks, claims, comments, subtasks, and docs. Open a step in Roam to review the changes, copy the result, or check which workspace to verify after an interrupted write.

Load the Gr8r Studio repository as a Roam plugin source. The worker facet registers `fitchmultz.gr8r` by default. Its `gr8r` tool works with codemode on or off.

On Fitch Pi Roam, mention `@gr8r-studio` before or during a session to load the bundled skill. On Roam without plugin skills, install `skills/gr8r-studio` under `~/.config/pi/skills/` on the execution machine to use the same mention.

Open **Global Settings → Tools & Plugins → Gr8r Studio** to enable or disable the tool, set the server URL and agent name, change the request timeout, or manage the API token. Admins can edit settings and make a place-specific override. Viewers can see the settings and whether a token is configured, but nobody can read a saved token back.

Leave the URL, agent name, or timeout blank to use the existing defaults. When Server URL is blank, the worker uses `GR8R_URL` or the URL in `~/.config/gr8r/config.json` in the conversation's execution environment. It uses `GR8R_TOKEN` only at the origin of `GR8R_URL`, and a config file's token only at the origin of the URL in that same file. If neither token matches, it tries the server's trusted access. The agent name falls back to `GR8R_AGENT` and then the session identity. The default request timeout is 20,000 ms.

Set or replace an API token in Roam to use its secret vault. You can save a new URL and its token together. The Roam server sends authenticated requests over HTTPS; the token is never sent to a worker. If the URL is blank, configure an HTTPS URL in `GR8R_URL` or the Gr8r config file on the Roam **server**, where requests are made. A vaulted token belongs to the server origin it was saved for. Saving a different origin without a new token clears the old binding. If the fallback origin changes outside Roam, Settings shows the new destination and marks the old token as **Saved (inactive)**. You can remove it without changing the server URL. New tool calls use the worker's existing authentication until you save a token for the new origin.

Start with `gr8r({ action: "status" })` to check the workspace. Recent tasks in the prompt are reminders, not live state. If an interrupted write reports an uncertain outcome, inspect the task or document before retrying.

From the repository root, run `node --test server/test/roam-ui.test.js server/test/roam-settings.test.js` for the plugin bundle, rendering, and native settings checks. Run `npm run test:roam` for desktop and phone interactions in headless Chrome or Chromium. Set `CHROMIUM_BIN` if Roam cannot find your browser.
