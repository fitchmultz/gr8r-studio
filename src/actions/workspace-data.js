import { A, IN, confirmDlg } from './actions.js';
import { D, S, getPendingSave, save } from '../core/store.js';
import { workspaceApi as base, workspaceHeaders } from '../features/workspace-api.js';
import { validateWorkspaceImport } from '../core/domain.js';
import { go } from '../shell/render.js';
import { toast } from '../ui/toast.js';

const IMPORT_NOTICE_KEY = 'gr8r.importNotice';

/** @param {unknown} value @returns {string[]} */
function stringList(value) {
  /** @type {string[]} */
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.length > 0) {
        out.push(item);
      }
    }
  }
  return out;
}

/** @returns {string[]} */
function takeImportNotice() {
  try {
    if (typeof sessionStorage === 'undefined') {
      return [];
    }
    const raw = sessionStorage.getItem(IMPORT_NOTICE_KEY) ?? '';
    if (raw.length === 0) {
      return [];
    }
    sessionStorage.removeItem(IMPORT_NOTICE_KEY);
    return stringList(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** @param {string[]} dropped */
function rememberImportNotice(dropped) {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(IMPORT_NOTICE_KEY, JSON.stringify(dropped));
    }
  } catch {
    /* storage blocked */
  }
}

const restoredNotice = takeImportNotice();
if (restoredNotice.length > 0) {
  setTimeout(() => {
    toast(
      `Workspace imported, but ${restoredNotice.length} attachment${restoredNotice.length === 1 ? '' : 's'} could not be restored: ${restoredNotice.join(', ')}. Re-attach them to restore access.`,
      { kind: 'err', ms: 10000 },
    );
  }, 0);
}

/**
 * @typedef {{ rev: number; state: unknown; headers: { authorization: string } }} ServerSnapshot
 */

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

// A synced browser holds only the recent feed window. Export and replace the
// full server snapshot, using its revision to protect concurrent agent work.
/** @returns {Promise<ServerSnapshot>} */
async function serverSnapshot() {
  if (getPendingSave()) {
    throw new Error('Wait for local changes to sync first.');
  }
  const headers = await workspaceHeaders();
  const r = await fetch(`${base}/state`, { headers });
  if (!r.ok) {
    throw new Error('Cannot read the workspace. Check sync sign-in.');
  }
  /** @type {unknown} */
  const body = await r.json();
  if (typeof body !== 'object' || body === null || !('rev' in body) || typeof body.rev !== 'number') {
    throw new Error('Invalid workspace snapshot response.');
  }
  const state = 'state' in body && body.state !== undefined ? body.state : null;
  return { rev: body.rev, state, headers };
}

A.exportWorkspace = async () => {
  try {
    const snapshot = base.length > 0 ? await serverSnapshot() : null;
    const state = snapshot?.state ?? { data: D(), prefs: S.prefs, views: S.views, collapsed: S.ui.collapsed };
    const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gr8r-workspace.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch (e) {
    toast(errorMessage(e), { kind: 'err' });
  }
};

IN.importWorkspace = async el => {
  if (!(el instanceof HTMLInputElement)) {
    return;
  }
  const file = el.files?.[0];
  if (!file) {
    return;
  }
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(await file.text());
    const state = validateWorkspaceImport(parsed);
    const current = base.length > 0 ? await serverSnapshot() : null;
    confirmDlg({
      title: 'Replace workspace records?',
      body: `Import ${state.data.projects.length} projects and ${state.data.tasks.length} tasks. This replaces ${
        current
          ? 'the entire shared workspace, including members, teams, labels, docs, comments, file records, activity, notifications, saved views, and preferences'
          : 'all local records, preferences, and saved views'
      }. Attachment files are not included in JSON exports and must be stored separately.`,
      danger: true,
      ok: 'Import JSON',
      run: async () => {
        try {
          if (current) {
            const r = await fetch(`${base}/sync`, {
              method: 'POST',
              headers: { ...current.headers, 'content-type': 'application/json' },
              body: JSON.stringify({ baseRev: current.rev, state }),
            });
            if (!r.ok) {
              throw new Error(r.status === 409 ? 'The workspace changed. Select the file again.' : 'Workspace import failed.');
            }
            /** @type {unknown} */
            const result = await r.json().catch(() => null);
            const resultRecord = typeof result === 'object' && result !== null ? result : null;
            const dropped = resultRecord && 'droppedFiles' in resultRecord ? stringList(resultRecord.droppedFiles) : [];
            if (dropped.length > 0) {
              rememberImportNotice(dropped);
            }
            location.reload();
          } else {
            S.data = state.data;
            Object.assign(S.prefs, state.prefs);
            S.views = state.views;
            S.ui.collapsed = state.collapsed;
            save();
            go('home');
            toast('Workspace imported');
          }
        } catch (e) {
          toast(errorMessage(e), { kind: 'err' });
        }
      },
    });
  } catch (e) {
    toast(errorMessage(e), { kind: 'err' });
  }
  el.value = '';
};
