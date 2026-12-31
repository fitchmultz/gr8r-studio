import { hasText } from '../core/domain/base.js';
import { ui } from './actions-state.js';
import { esc, uid } from '../core/utils.js';
import { D, captureUndo, logAct, task } from '../core/store.js';
import { applyTaskPatch } from '../core/domain/edit-task.js';
import { attachFileRecord, deleteWorkspaceFile } from '../core/domain/files.js';
import { isSyncEnabled, uploadBlobToServer } from '../core/sync/engine.js';
import { specSource } from '../components/spec-reader.js';
import { fileType, fsize, revokeAllAttachmentUrls, revokeAttachmentUrl } from '../ui/helpers.js';
import { mutate, toast } from '../ui/toast.js';
import { autosize, render } from '../shell/render.js';
import { openModal } from '../overlays/modals.js';
import { confirmDlg, element, errorMessage, isId, renderUndo } from './actions-utils.js';
/** @import { ActionTarget } from './actions-state.js' */
/** @import { PendingUpload, SpecDraft, UploadTarget } from '../../types/workspace-ui.js' */
/** @import { FileInput } from '../../types/fork-domain.js' */

// History navigation can clear the active editor without closing it explicitly.
/** @type {Map<string, SpecDraft>} */
const specDrafts = new Map();
let uploadScope = new AbortController();

/** @param {string} id */
export function restoreSpecDraft(id) {
  ui.specEdit ??= specDrafts.get(id) ?? null;
}

/** @param {ReadonlyArray<string>} ids */
export function clearTaskSpecDrafts(ids) {
  for (const id of ids) {
    specDrafts.delete(id);
  }
  if (ui.specEdit && ids.includes(ui.specEdit.id)) {
    ui.specEdit = null;
  }
}

export function resetWorkspaceFilesAndDrafts() {
  uploadScope.abort();
  uploadScope = new AbortController();
  ui.uploads = [];
  revokeAllAttachmentUrls();
  specDrafts.clear();
  ui.specEdit = null;
}

export function clearSpecEdit() {
  if (ui.specEdit) {
    specDrafts.delete(ui.specEdit.id);
  }
  ui.specEdit = null;
}
/** @param {() => void} next */
export function discardSpec(next) {
  const draft = ui.specEdit;
  const run = () => {
    clearSpecEdit();
    next();
  };
  if (!draft || draft.value === draft.base) {
    run();
    return;
  }
  confirmDlg({
    title: 'Discard specification changes?',
    body: 'Your unsaved changes to this specification will be lost.',
    ok: 'Discard changes',
    danger: true,
    run,
  });
}

/* attachments */
/** @param {ActionTarget} el */
const rmAttach = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const aid = el.dataset['aid'];
  const f = t.attachments.find(a => a.id === aid);
  if (!hasText(aid) || !f) {
    return;
  }
  const finish = captureUndo({ tasks: row => row.id === t.id && ['attachments'], files: row => row.id === aid });
  const stillUsed = D().tasks.some(ot => ot.id !== t.id && ot.attachments.some(a => a.id === aid));
  if (
    mutate(() => {
      t.attachments = t.attachments.filter(a => a.id !== aid);
      if (!stillUsed) {
        D().files = D().files.filter(x => x.id !== aid);
      }
      logAct('removed a file from', t);
    })
  ) {
    if (!stillUsed) {
      revokeAttachmentUrl(aid);
    }
    toast(`Removed ${f.name ?? 'attachment'}`, { action: 'Undo', onAction: renderUndo(finish()) });
  }
};
/** @param {ActionTarget} el */
const filePreview = el => {
  const t = task(el.dataset['tid']);
  const f = t?.attachments.find(a => a.id === el.dataset['aid']);
  if (!t || !f) {
    return;
  }
  openModal({ type: 'filePreview', file: f, tid: t.id });
};
/** @param {ActionTarget} el */
const previewFile = el => {
  const f = D().files.find(x => x.id === el.dataset['id']);
  if (f) {
    openModal({ type: 'filePreview', file: f, tid: f.task });
  }
};
/** @param {File} file @param {UploadTarget} target @returns {FileInput} */
function fileFields(file, target) {
  return {
    name: file.name,
    type: fileType(file.name),
    size: fsize(file.size),
    sizeBytes: file.size,
    ...(file.type !== '' ? { mime: file.type } : {}),
    ...(hasText(target.project) ? { project: target.project } : {}),
    ...(hasText(target.task) ? { task: target.task } : {}),
  };
}

/** @param {File} file @param {PendingUpload} pending @param {AbortSignal} signal */
async function saveUploadedFile(file, pending, signal) {
  try {
    const result = await uploadBlobToServer(file, signal);
    if (signal.aborted) {
      return;
    }
    // The sync engine decodes all four blob metadata fields before returning.
    if (result === null || result.mime.trim() === '' || result.url.trim() === '') {
      throw new Error('The server returned an invalid upload response.');
    }
    const { blobId, mime, sizeBytes, url } = result;
    mutate(() => attachFileRecord(D(), { ...fileFields(file, pending), blobId, mime, sizeBytes, url }), { render: false });
    toast(`Uploaded ${file.name}`);
  } catch (error) {
    if (!signal.aborted) {
      toast(errorMessage(error, `Upload failed for ${file.name}`), { kind: 'err' });
    }
  } finally {
    if (!signal.aborted) {
      ui.uploads = ui.uploads?.filter(upload => upload !== pending) ?? [];
      render();
    }
  }
}

/** @param {ArrayLike<File> | null | undefined} files @param {UploadTarget} [ctx] */
export function handleFiles(files, ctx = {}) {
  if (files === null || files === undefined || files.length === 0) {
    return;
  }
  if (isSyncEnabled()) {
    ui.uploads ??= [];
    const uploads = ui.uploads;
    const { signal } = uploadScope;
    for (const file of Array.from(files)) {
      const pending = { id: uid('u'), name: file.name, size: fsize(file.size), ...ctx };
      uploads.push(pending);
      saveUploadedFile(file, pending, signal).catch(
        /** @param {unknown} error */ error => {
          toast(errorMessage(error, `Upload failed for ${file.name}`), { kind: 'err' });
        },
      );
    }
    render();
    return;
  }
  for (const file of Array.from(files)) {
    try {
      mutate(() => Object.assign(attachFileRecord(D(), fileFields(file, ctx)), { file }));
      toast(`Uploaded ${file.name}`);
    } catch (error) {
      toast(errorMessage(error, `Upload failed for ${file.name}`), { kind: 'err' });
    }
  }
}
/** @param {HTMLInputElement} el */
const uploadFiles = el => {
  handleFiles(el.files, { project: el.dataset['project'], task: el.dataset['task'] });
  el.value = '';
};

/** @param {ActionTarget} el */
export const startSpecEdit = el => {
  const t = task(el.dataset['id']);
  if (!t) {
    return;
  }
  const value = specSource(t);
  ui.specEdit = specDrafts.get(t.id) ?? { id: t.id, value, base: value };
  render();
  element('#spec-editor')?.focus();
};
/** @param {HTMLTextAreaElement} el */
const specDraft = el => {
  const draft = ui.specEdit;
  if (!draft) {
    return;
  }
  draft.value = el.value;
  if (draft.value === draft.base) {
    specDrafts.delete(draft.id);
  } else {
    specDrafts.set(draft.id, draft);
  }
  autosize(el);
};
const cancelSpec = () => discardSpec(render);
const saveSpec = () => {
  const draft = ui.specEdit;
  if (!draft) {
    return;
  }
  const t = task(draft.id);
  if (!t) {
    clearSpecEdit();
    render();
    return;
  }
  const commitSpec = () => {
    const cur = task(draft.id);
    if (!cur || ui.specEdit !== draft) {
      return;
    }
    mutate(() => applyTaskPatch(D(), cur, { descMarkdown: draft.value }, { by: D().me }), { render: false });
    clearSpecEdit();
    render();
    toast('Specification saved');
  };
  const current = specSource(t);
  if (current !== draft.base && current !== draft.value) {
    confirmDlg({
      title: 'Overwrite newer specification?',
      body: 'This task’s specification was updated while you were editing. Saving will replace the newer text.',
      ok: 'Overwrite',
      danger: true,
      run: commitSpec,
    });
    return;
  }
  commitSpec();
};

/* files */
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const fileQ = el => {
  ui.fileQ = el.value;
  render();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const filterFileType = el => {
  ui.fileType = el.value;
  render();
};
/** @param {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} el */
const fileSort = el => {
  ui.fileSort = el.value;
  render();
};
/** @param {ActionTarget} el */
const renameFile = el => {
  const fid = el.dataset['id'];
  if (!hasText(fid)) {
    return;
  }
  const f = D().files.find(x => x.id === fid);
  if (!f) {
    return;
  }
  openModal({
    type: 'prompt',
    title: 'Rename file',
    label: 'File name',
    value: f.name,
    run: /** @param {string} v */ v => {
      const name = v.trim();
      if (name === '') {
        return 'Enter a file name';
      }
      const cur = D().files.find(x => x.id === fid);
      if (!cur) {
        return 'This file no longer exists.';
      }
      mutate(() => {
        const nextType = fileType(name);
        cur.name = name;
        cur.type = nextType;
        for (const t of D().tasks) {
          for (const a of t.attachments) {
            if (a.id === fid) {
              a.name = name;
              a['type'] = nextType;
            }
          }
        }
      });
      return true;
    },
  });
};
/** @param {ActionTarget} el */
const dupFile = el => {
  const f = D().files.find(x => x.id === el.dataset['id']);
  if (!hasText(f?.name)) {
    return;
  }
  const name = f.name;
  ui.pop = null;
  mutate(() => {
    const i = D().files.indexOf(f);
    D().files.splice(i + 1, 0, { ...f, id: uid('f'), name: name.replace(/(\.[^.]+)$/, ' copy$1'), at: Date.now(), by: D().me });
  });
  toast('File duplicated');
};
/** @param {ActionTarget} el */
const delFile = el => {
  const fid = el.dataset['id'];
  if (!hasText(fid)) {
    return;
  }
  const f = D().files.find(x => x.id === fid);
  if (!f) {
    return;
  }
  confirmDlg({
    title: 'Delete file?',
    body: `<b>${esc(f.name)}</b> will be removed from the project${hasText(f.task) ? ' and its task' : ''}.`,
    ok: 'Delete file',
    danger: true,
    run: () => {
      const cur = D().files.find(x => x.id === fid);
      if (!cur) {
        return;
      }
      const finish = captureUndo({ files: isId(fid), tasks: t => t.id === cur.task && ['attachments'] });
      if (
        mutate(() => {
          deleteWorkspaceFile(D(), fid, { by: D().me });
        })
      ) {
        revokeAttachmentUrl(fid);
        toast(`Deleted ${cur.name ?? 'attachment'}`, { action: 'Undo', onAction: renderUndo(finish()) });
      }
    },
  });
};

export const specUploadActions = { rmAttach, filePreview, previewFile, editSpec: startSpecEdit, cancelSpec, saveSpec, renameFile, dupFile, delFile };

export const specUploadInputs = { uploadFiles, specDraft, fileQ, fileType: filterFileType, fileSort };

export const specUploadKeys = { saveSpec };
