/* ---------- vocab ---------- */
export const STATUSES = [
  { id: 'backlog', name: 'Backlog' },
  { id: 'todo', name: 'To Do' },
  { id: 'progress', name: 'In Progress' },
  { id: 'review', name: 'Review' },
  { id: 'done', name: 'Done' },
  { id: 'canceled', name: 'Canceled' },
];
export const ST = Object.fromEntries(STATUSES.map(s => [s.id, s]));
export const isClosedStatus = s => s === 'done' || s === 'canceled';
export const PRIOS = [
  { id: 'urgent', name: 'Urgent', w: 4 },
  { id: 'high', name: 'High', w: 3 },
  { id: 'medium', name: 'Medium', w: 2 },
  { id: 'low', name: 'Low', w: 1 },
  { id: 'none', name: 'No priority', w: 0 },
];
export const PR = Object.fromEntries(PRIOS.map(p => [p.id, p]));
export const LABELS = [
  { id: 'design', name: 'Design', c: 'var(--violet)' },
  { id: 'frontend', name: 'Frontend', c: 'var(--blue)' },
  { id: 'backend', name: 'Backend', c: 'var(--teal)' },
  { id: 'research', name: 'Research', c: 'var(--amber)' },
  { id: 'content', name: 'Content', c: 'var(--rose)' },
  { id: 'bug', name: 'Bug', c: 'var(--red)' },
  { id: 'qa', name: 'QA', c: 'var(--green)' },
  { id: 'growth', name: 'Growth', c: 'var(--orange)' },
];
export const LB = Object.fromEntries(LABELS.map(l => [l.id, l]));
export const PSTAT = {
  planning: { name: 'Planning', c: 'var(--gray)' },
  active: { name: 'In Progress', c: 'var(--blue)' },
  risk: { name: 'At Risk', c: 'var(--red)' },
  hold: { name: 'On Hold', c: 'var(--amber)' },
  complete: { name: 'Completed', c: 'var(--green)' },
};
export const PCOLORS = {
  indigo: '#5A67D8',
  blue: '#3B82C4',
  violet: '#8662C9',
  teal: '#23918A',
  rose: '#C54B78',
  amber: '#C48A1E',
  green: '#3D8E5F',
  slate: '#6B7280',
};
export const PICONS = [
  'globe',
  'smartphone',
  'megaphone',
  'rocket',
  'component',
  'building-2',
  'layout-grid',
  'palette',
  'code',
  'briefcase',
  'target',
  'layers',
  'zap',
  'heart',
  'folder',
  'sparkles',
];
export const ROLES = ['Owner', 'Admin', 'Member', 'Guest'];
export const VIEW_FILTER_FIELD_KEYS = ['status', 'assignee', 'priority', 'due', 'project', 'labels', 'created', 'updated'];
export const VIEW_SORT_OPTIONS = [
  ['manual', 'Manual', true],
  ['priority', 'Priority', true],
  ['due', 'Due date', true],
  ['start', 'Start date', true],
  ['title', 'Title', true],
  ['status', 'Status', true],
  ['assignee', 'Assignee', true],
  ['created', 'Created', true],
  ['updated', 'Updated', true],
  ['completed', 'Completed', true],
  ['estimate', 'Estimate', false],
  ['project', 'Project', false],
];
export const VIEW_SORT_LABELS = Object.fromEntries(VIEW_SORT_OPTIONS.map(([id, label]) => [id, label]));
export const sortableColumnField = col => (Object.hasOwn(VIEW_SORT_LABELS, col) ? col : 'manual');
export const VIEW_GROUP_OPTIONS = [
  ['status', 'Status', 'circle-dot'],
  ['priority', 'Priority', 'signal-high'],
  ['assignee', 'Assignee', 'user'],
  ['project', 'Project', 'folder'],
  ['due', 'Due date', 'calendar'],
  ['none', 'No grouping', 'minus', 'None'],
];
export const VIEW_GROUP_LABELS = Object.fromEntries(VIEW_GROUP_OPTIONS.map(([id, label, , shortLabel]) => [id, shortLabel || label]));
export const VIEW_MODES = ['list', 'board', 'table'];
export const TEAMS_SEED = [
  { id: 'design', name: 'Design', icon: 'palette', c: '#8662C9', desc: 'Product design, brand, and research' },
  { id: 'eng', name: 'Engineering', icon: 'code', c: '#3B82C4', desc: 'Web, mobile, and platform engineering' },
  { id: 'mkt', name: 'Marketing', icon: 'megaphone', c: '#C54B78', desc: 'Campaigns, content, and growth' },
  { id: 'product', name: 'Product', icon: 'target', c: '#C48A1E', desc: 'Roadmap, planning, and QA' },
];
