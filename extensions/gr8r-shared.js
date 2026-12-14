export const PREVIEW_LENGTH = 160;
export const TASK_BODY_FIELDS = ['title', 'project', 'status', 'priority', 'assignee', 'parent', 'due', 'labels', 'deps', 'discoveredFrom', 'needsOwner'];

export const singleLine = value =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

// In Unicode mode this removes only unpaired halves at a cut, not intact pairs.
export const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text).replace(/\p{Surrogate}/gu, '');

export const short = (value, length = PREVIEW_LENGTH) => clip(singleLine(value), length);
