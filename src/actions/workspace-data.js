import { A, IN, confirmDlg } from './actions.js';
import { D, S, getPendingSave, save } from '../core/store.js';
import { workspaceApi as base, workspaceHeaders } from '../features/workspace-api.js';
import { createDefaultState } from '../core/domain.js';
import { go } from '../shell/render.js';
import { toast } from '../ui/toast.js';

// A synced browser holds only the recent feed window. Export and replace the
// full server snapshot, using its revision to protect concurrent agent work.
async function serverSnapshot() {
  if (getPendingSave()) throw new Error('Wait for local changes to sync first.');
  const headers = await workspaceHeaders();
  const r = await fetch(base + '/state', { headers });
  if (!r.ok) throw new Error('Cannot read the workspace. Check sync sign-in.');
  return { ...(await r.json()), headers };
}
A.exportWorkspace = async () => {
  try {
    const state = base ? (await serverSnapshot()).state : { data: D(), prefs: S.prefs, views: S.views, collapsed: S.ui.collapsed };
    const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gr8r-workspace.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch (e) {
    toast(e.message, { kind: 'err' });
  }
};
IN.importWorkspace = async el => {
  const file = el.files?.[0];
  if (!file) return;
  try {
    const json = JSON.parse(await file.text()),
      state = json.state ?? json;
    const template = createDefaultState().data;
    if (
      !state.data?.ws?.name ||
      !state.data.members?.some(m => m.id === state.data.me) ||
      Object.keys(template).some(k => Array.isArray(template[k]) && !Array.isArray(state.data[k])) ||
      'activityTotal' in state.data
    )
      throw new Error('Choose a full Gr8r workspace JSON export.');
    const current = base ? await serverSnapshot() : null;
    confirmDlg({
      title: 'Replace workspace records?',
      body: `Import ${state.data.projects.length} projects and ${state.data.tasks.length} tasks. Existing records will be replaced.`,
      danger: true,
      ok: 'Import JSON',
      run: async () => {
        try {
          if (current) {
            const r = await fetch(base + '/sync', {
              method: 'POST',
              headers: { ...current.headers, 'content-type': 'application/json' },
              body: JSON.stringify({ baseRev: current.rev, state }),
            });
            if (!r.ok) throw new Error(r.status === 409 ? 'The workspace changed. Select the file again.' : 'Workspace import failed.');
            location.reload();
          } else {
            S.data = state.data;
            Object.assign(S.prefs, state.prefs);
            S.views = state.views || {};
            S.ui.collapsed = !!state.collapsed;
            save();
            go('home');
            toast('Workspace imported');
          }
        } catch (e) {
          toast(e.message, { kind: 'err' });
        }
      },
    });
  } catch (e) {
    toast(e.message, { kind: 'err' });
  }
  el.value = '';
};
