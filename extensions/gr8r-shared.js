export const PREVIEW_LENGTH = 160;
export const keyPattern = /^[A-Z0-9]+-\d+$/;
export const TASK_BODY_FIELDS = ['title', 'project', 'status', 'priority', 'assignee', 'parent', 'due', 'labels', 'deps', 'discoveredFrom', 'needsOwner'];

export const singleLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

// In Unicode mode this removes only unpaired halves at a cut, not intact pairs.
export const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text).replace(/\p{Surrogate}/gu, '');

export const short = (value, length = PREVIEW_LENGTH) => clip(singleLine(value), length);

// Use the same 1-based position as subtask_done, even when titles repeat or are clipped.
export function uncheckedPreview(task) {
  const index = task.subtasks?.findIndex(s => !s.done) ?? -1;
  return index < 0 ? '' : ` · unchecked #${index + 1}: ${short(task.subtasks[index].title, 80)}`;
}
