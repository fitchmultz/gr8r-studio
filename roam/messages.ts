import { formatNumber } from '@earendil-works/pi-roam/v1';
import { gr8rPlugin } from './plugin.ts';

function englishAction(title: string, past: string, present: string, base: string, fallback = '', preposition = '') {
  return { title, past, present, attempted: `Tried to ${base}`, fallback, preposition };
}

const englishActions = {
  status: englishAction('Workspace status', 'Checked workspace status', 'Checking workspace status', 'check workspace status'),
  projects: englishAction('Projects', 'Listed projects', 'Listing projects', 'list projects'),
  tasks: englishAction('Tasks', 'Listed tasks', 'Listing tasks', 'list tasks', '', 'in '),
  task_view: englishAction('Task details', 'Viewed', 'Viewing', 'view', 'task details'),
  task_create: englishAction('Create task', 'Created', 'Creating', 'create', 'a task'),
  task_update: englishAction('Update task', 'Updated', 'Updating', 'update', 'a task'),
  task_claim: englishAction('Claim task', 'Claimed', 'Claiming', 'claim', 'a task'),
  task_release: englishAction('Release task', 'Released', 'Releasing', 'release', 'a task'),
  task_done: englishAction('Complete task', 'Completed', 'Completing', 'complete', 'a task'),
  task_cancel: englishAction('Cancel task', 'Canceled', 'Canceling', 'cancel', 'a task'),
  subtask_done: englishAction('Complete subtask', 'Completed subtasks', 'Completing subtasks', 'complete subtasks', '', 'on '),
  comment_add: englishAction('Add comment', 'Commented', 'Commenting', 'comment', 'on a task', 'on '),
  comment_update: englishAction('Edit comment', 'Edited a comment', 'Editing a comment', 'edit a comment', '', 'on '),
  doc_view: englishAction('View document', 'Viewed', 'Viewing', 'view', 'a document'),
  doc_upsert: englishAction('Save document', 'Saved', 'Saving', 'save', 'a document'),
  inbox: englishAction('Inbox', 'Checked the inbox', 'Checking the inbox', 'check the inbox', '', 'for '),
  search: englishAction('Search', 'Searched', 'Searching', 'search', 'Gr8r Studio', 'for '),
  unknown: englishAction('Gr8r Studio', 'Used Gr8r Studio', 'Using Gr8r Studio', 'use Gr8r Studio'),
};

export type Action = keyof typeof englishActions;

export function isAction(value: string): value is Action {
  return Object.hasOwn(englishActions, value);
}

function englishLine(tense: 'past' | 'present' | 'attempted', target: string, key: Action, count: number): string {
  const words = englishActions[key];
  if (count > 1) {
    const verb = key === 'comment_update' ? { past: 'Edited comments', present: 'Editing comments', attempted: 'Tried to edit comments' }[tense] : words[tense];
    return `${verb} ${words.preposition}${formatNumber(count)} tasks`;
  }
  const object = target === '' ? words.fallback : words.preposition + target;
  return object === '' ? words[tense] : `${words[tense]} ${object}`;
}

type ActionLine = (target: string, count: number) => string;
type GermanAction = {
  readonly title: string;
  readonly past: ActionLine;
  readonly present: ActionLine;
  readonly attempted: ActionLine;
};

function germanAction(
  title: string,
  subject: string | ActionLine,
  participle: string,
  infinitive: string,
  nounForm?: 'plural' | 'ein' | 'eine' | 'einen',
): GermanAction {
  const subjectOf = (target: string, count: number) => (typeof subject === 'string' ? subject : subject(target, count));
  return {
    title,
    past: (target, count) => `${subjectOf(target, count)} ${participle}`,
    present: (target, count) => `${subjectOf(target, count)} ${nounForm === 'plural' || count > 1 ? 'werden' : 'wird'} ${participle}`,
    attempted: (target, count) => {
      const article = target === '' && count <= 1 && nounForm !== undefined && nounForm !== 'plural' ? `${nounForm} ` : '';
      return `Versucht, ${article}${subjectOf(target, count)} ${infinitive}`;
    },
  };
}

function germanTask(target: string, count: number): string {
  if (count > 1) {
    return `${formatNumber(count)} Aufgaben`;
  }
  return target === '' ? 'Aufgabe' : `Aufgabe ${target}`;
}

function germanTaskContext(target: string, count: number): string {
  if (count > 1) {
    return ` zu ${formatNumber(count)} Aufgaben`;
  }
  return target === '' ? '' : ` zu Aufgabe ${target}`;
}

function germanComment(target: string, count: number): string {
  return `${count > 1 ? 'Kommentare' : 'Kommentar'}${germanTaskContext(target, count)}`;
}

function germanDocument(target: string): string {
  return target === '' ? 'Dokument' : `Dokument „${target}“`;
}

const germanActions: Record<Action, GermanAction> = {
  status: {
    title: 'Status des Arbeitsbereichs',
    past: () => 'Status des Arbeitsbereichs geprüft',
    present: () => 'Status des Arbeitsbereichs wird geprüft',
    attempted: () => 'Versucht, den Status des Arbeitsbereichs zu prüfen',
  },
  projects: germanAction('Projekte', 'Projekte', 'aufgelistet', 'aufzulisten', 'plural'),
  tasks: germanAction('Aufgaben', target => (target === '' ? 'Aufgaben' : `Aufgaben in ${target}`), 'aufgelistet', 'aufzulisten', 'plural'),
  task_view: germanAction(
    'Aufgabendetails',
    (target, count) => (target === '' && count <= 1 ? 'Aufgabendetails' : `Details${germanTaskContext(target, count)}`),
    'abgerufen',
    'abzurufen',
    'plural',
  ),
  task_create: germanAction('Aufgabe erstellen', target => (target === '' ? 'Aufgabe' : `Aufgabe „${target}“`), 'erstellt', 'zu erstellen', 'eine'),
  task_update: germanAction('Aufgabe aktualisieren', germanTask, 'aktualisiert', 'zu aktualisieren', 'eine'),
  task_claim: germanAction('Aufgabe übernehmen', germanTask, 'übernommen', 'zu übernehmen', 'eine'),
  task_release: germanAction(
    'Übernahme aufheben',
    (target, count) => {
      if (count > 1) {
        return `Übernahmen für ${germanTask(target, count)}`;
      }
      return target === '' ? 'Übernahme' : `Übernahme der Aufgabe ${target}`;
    },
    'aufgehoben',
    'aufzuheben',
    'eine',
  ),
  task_done: germanAction('Aufgabe abschließen', germanTask, 'abgeschlossen', 'abzuschließen', 'eine'),
  task_cancel: germanAction('Aufgabe abbrechen', germanTask, 'abgebrochen', 'abzubrechen', 'eine'),
  subtask_done: germanAction(
    'Teilaufgabe abschließen',
    (target, count) => `Teilaufgaben${germanTaskContext(target, count)}`,
    'abgeschlossen',
    'abzuschließen',
    'plural',
  ),
  comment_add: germanAction('Kommentar hinzufügen', germanComment, 'hinzugefügt', 'hinzuzufügen', 'einen'),
  comment_update: germanAction('Kommentar bearbeiten', germanComment, 'bearbeitet', 'zu bearbeiten', 'einen'),
  doc_view: germanAction('Dokument ansehen', germanDocument, 'gelesen', 'zu lesen', 'ein'),
  doc_upsert: germanAction('Dokument speichern', germanDocument, 'gespeichert', 'zu speichern', 'ein'),
  inbox: {
    title: 'Posteingang',
    past: target => `Posteingang${target === '' ? '' : ` für ${target}`} geprüft`,
    present: target => `Posteingang${target === '' ? '' : ` für ${target}`} wird geprüft`,
    attempted: target => `Versucht, den Posteingang${target === '' ? '' : ` für ${target}`} zu prüfen`,
  },
  search: {
    title: 'Suche',
    past: target => (target === '' ? 'In Gr8r Studio gesucht' : `Nach „${target}“ gesucht`),
    present: target => (target === '' ? 'Suche in Gr8r Studio läuft' : `Suche nach „${target}“ läuft`),
    attempted: target => `Versucht, ${target === '' ? 'in Gr8r Studio' : `nach „${target}“`} zu suchen`,
  },
  unknown: germanAction('Gr8r Studio', 'Gr8r Studio', 'verwendet', 'zu verwenden'),
};

const germanStatuses = {
  open: 'Offen',
  backlog: 'Vorgemerkt',
  todo: 'Zu erledigen',
  progress: 'In Arbeit',
  review: 'In Prüfung',
  done: 'Erledigt',
  canceled: 'Abgebrochen',
  cancelled: 'Abgebrochen',
};
const germanPriorities = { urgent: 'dringend', high: 'hoch', medium: 'mittel', low: 'niedrig', none: 'keine' };
const germanInboxTypes = {
  all: 'alle',
  blocker: 'Benötigt Rückmeldung',
  mention: 'Erwähnung',
  assign: 'Zuweisung',
  comment: 'Kommentar',
  update: 'Aktualisierung',
};

function germanFilterValues(value: string, labels: Readonly<Record<string, string>>): string {
  return value
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '')
    .map(part => {
      const key = part.toLowerCase();
      return Object.hasOwn(labels, key) ? (labels[key] ?? part) : part;
    })
    .join(', ');
}

function germanAssignee(assignee: string): string {
  switch (assignee.trim().toLowerCase()) {
    case '':
      return '';
    case 'me':
      return 'Mir zugewiesen';
    case 'none':
    case 'unassigned':
      return 'Nicht zugewiesen';
    default:
      return `Zugewiesen an ${assignee}`;
  }
}

function filterText(...parts: string[]): string {
  return parts.filter(part => part !== '').join(' · ');
}

export const messages = gr8rPlugin.messages({
  en: {
    describe: (target: string, key: Action, count: number) => englishLine('past', target, key, count),
    running: (target: string, key: Action, count: number) => englishLine('present', target, key, count),
    attempted: (target: string, key: Action, count: number) => englishLine('attempted', target, key, count),
    actionTitle: (key: Action) => englishActions[key].title,
    summary: (count: number, place: 'first' | 'later') =>
      `${place === 'first' ? 'Ran' : 'ran'} ${formatNumber(count)} Gr8r ${count === 1 ? 'action' : 'actions'}`,
    filterSummary: (status: string, priority: string, assignee: string, readyUnread: string, type: string, archived: boolean, query: string) =>
      filterText(
        status,
        priority === '' ? '' : `${priority} priority`,
        assignee === '' ? '' : `Assigned to ${assignee}`,
        readyUnread === 'ready' ? 'Ready' : '',
        readyUnread === 'unread' ? 'Unread' : '',
        type === '' ? '' : `Type: ${type}`,
        archived ? 'Include archived' : '',
        query,
      ),
    lines: (start: number, end: number, total: number) => `Lines ${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}`,
    items: (start: number, end: number, total: number) => `${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}`,
    moreLines: 'More lines available',
    moreItems: 'More results available',
    uncertainWrite: 'Could not confirm the change',
    conflict: 'The change conflicts with what is in the workspace',
    notFound: 'The requested item was not found',
    auth: 'Sign in to Gr8r Studio or check your permissions',
    invalid: 'Gr8r Studio did not accept the request details',
    failed: 'Gr8r Studio could not finish the request',
    comment: 'Comment',
    description: 'Description',
    appendDescription: 'Appended description',
    body: 'Document body',
    note: 'Subtask note',
    subtasks: 'Initial subtasks',
    previewSection: (name: string) => `${name} (preview)`,
    output: 'Result',
    outputNotKept: 'Roam did not save the result for this step.',
    error: 'Error',
    runningStatus: 'Running…',
    originalWorkspace: (url: string) => `Workspace to check: ${url}`,
    verify: 'The change may have gone through. Check the workspace used for this request before trying again.',
    copy: (name: string) => `Copy ${name}`,
    showMore: (name: string) => `Show more ${name}`,
    showLess: (name: string) => `Show less ${name}`,
    uncertain: 'Check workspace',
  },
  de: {
    describe: (target: string, key: Action, count: number) => germanActions[key].past(target, count),
    running: (target: string, key: Action, count: number) => germanActions[key].present(target, count),
    attempted: (target: string, key: Action, count: number) => germanActions[key].attempted(target, count),
    actionTitle: (key: Action) => germanActions[key].title,
    summary: (count: number) => `${formatNumber(count)} ${count === 1 ? 'Gr8r-Aktion' : 'Gr8r-Aktionen'} ausgeführt`,
    filterSummary: (status: string, priority: string, assignee: string, readyUnread: string, type: string, archived: boolean, query: string) =>
      filterText(
        germanFilterValues(status, germanStatuses),
        priority === '' ? '' : `Priorität: ${germanFilterValues(priority, germanPriorities)}`,
        germanAssignee(assignee),
        readyUnread === 'ready' ? 'Bereit zur Bearbeitung' : '',
        readyUnread === 'unread' ? 'Ungelesen' : '',
        type === '' ? '' : `Typ: ${germanFilterValues(type, germanInboxTypes)}`,
        archived ? 'Auch archivierte Einträge' : '',
        query,
      ),
    lines: (start: number, end: number, total: number) => `Zeilen ${formatNumber(start)}–${formatNumber(end)} von ${formatNumber(total)}`,
    items: (start: number, end: number, total: number) => `${formatNumber(start)}–${formatNumber(end)} von ${formatNumber(total)}`,
    moreLines: 'Weitere Zeilen verfügbar',
    moreItems: 'Weitere Ergebnisse verfügbar',
    uncertainWrite: 'Die Änderung konnte nicht bestätigt werden',
    conflict: 'Die Änderung passt nicht zum aktuellen Stand im Arbeitsbereich',
    notFound: 'Der gesuchte Eintrag wurde nicht gefunden',
    auth: 'Bei Gr8r Studio anmelden oder Zugriffsrechte prüfen',
    invalid: 'Gr8r Studio konnte die Angaben in der Anfrage nicht verarbeiten',
    failed: 'Die Anfrage an Gr8r Studio konnte nicht abgeschlossen werden',
    comment: 'Kommentar',
    description: 'Beschreibung',
    appendDescription: 'Ergänzung zur Beschreibung',
    body: 'Dokumenttext',
    note: 'Notiz zur Teilaufgabe',
    subtasks: 'Anfängliche Teilaufgaben',
    previewSection: (name: string) => `${name} (Vorschau)`,
    output: 'Ergebnis',
    outputNotKept: 'Roam hat das Ergebnis dieses Schritts nicht gespeichert.',
    error: 'Fehler',
    runningStatus: 'Läuft…',
    originalWorkspace: (url: string) => `Hier nachsehen: ${url}`,
    verify: 'Die Änderung wurde möglicherweise übernommen. Vor einem erneuten Versuch den ursprünglichen Arbeitsbereich prüfen.',
    copy: (name: string) => `${name} kopieren`,
    showMore: (name: string) => `Mehr anzeigen: ${name}`,
    showLess: (name: string) => `Weniger anzeigen: ${name}`,
    uncertain: 'Arbeitsbereich prüfen',
  },
});

export const settingsMessages = gr8rPlugin.messages(
  {
    en: {
      title: 'Gr8r Studio',
      read: 'View Gr8r Studio settings',
      readTokenDestination: 'View the Gr8r Studio token status and destination',
      edit: 'Edit Gr8r Studio settings and API token',
      hidden: 'The gr8r tool is unavailable here.',
      enable: 'Enable gr8r tool',
      url: 'Server URL',
      urlHint: 'Leave blank to use the environment or config file. A token stored in Roam requires HTTPS.',
      agent: 'Agent name',
      agentHint: 'Leave blank to use GR8R_AGENT or the session identity.',
      agentError: 'Enter an agent name, or leave it blank.',
      timeout: 'Request timeout (ms)',
      timeoutHint: 'Leave blank to use the default timeout.',
      timeoutError: 'Enter a positive whole number of milliseconds (up to 2,147,483,647).',
      urlError: 'Enter an absolute HTTP or HTTPS URL without credentials or a query string.',
      fallback: 'Use fallback',
      save: 'Save connection settings',
      saveWithToken: 'Save settings and token',
      token: 'API token',
      configured: 'Configured',
      savedInactive: 'Saved (inactive)',
      notConfigured: 'Not configured',
      set: 'Set token',
      replace: 'Replace token',
      remove: 'Remove token',
      vaultAuth: 'Requests use the token stored in Roam. If you change the server origin, enter its new token or save without one.',
      workerAuth: 'Requests use GR8R_TOKEN, the conversation’s Gr8r config file, or the server’s trusted access, when available.',
      tokenNeedsHttps: 'Enter an HTTPS server URL to store a token in Roam.',
      tokenDestination: (origin: string) => `This token will only be sent to ${origin}.`,
      tokenAfterMake: 'You can set an API token after creating these settings.',
    },
    de: {
      title: 'Gr8r Studio',
      read: 'Gr8r-Studio-Einstellungen ansehen',
      readTokenDestination: 'Status und Ziel des Gr8r Studio API-Tokens ansehen',
      edit: 'Gr8r-Studio-Einstellungen und API-Token bearbeiten',
      hidden: 'Das gr8r-Werkzeug ist hier nicht verfügbar.',
      enable: 'gr8r-Werkzeug aktivieren',
      url: 'Server-URL',
      urlHint: 'Leer lassen, um die Umgebung oder Konfigurationsdatei zu verwenden. Ein in Roam gespeichertes Token erfordert HTTPS.',
      agent: 'Agentenname',
      agentHint: 'Leer lassen, um GR8R_AGENT oder die Sitzungsidentität zu verwenden.',
      agentError: 'Einen Agentennamen eingeben oder das Feld leer lassen.',
      timeout: 'Zeitlimit pro Anfrage (ms)',
      timeoutHint: 'Leer lassen, um das Standardzeitlimit zu verwenden.',
      timeoutError: 'Eine positive ganze Zahl in Millisekunden eingeben (höchstens 2.147.483.647).',
      urlError: 'Eine absolute HTTP- oder HTTPS-URL ohne Anmeldedaten oder Abfrageparameter eingeben.',
      fallback: 'Vorgabe verwenden',
      save: 'Verbindungseinstellungen speichern',
      saveWithToken: 'Einstellungen und Token speichern',
      token: 'API-Token',
      configured: 'Eingerichtet',
      savedInactive: 'Gespeichert (inaktiv)',
      notConfigured: 'Nicht eingerichtet',
      set: 'Token hinterlegen',
      replace: 'Token ersetzen',
      remove: 'Token entfernen',
      vaultAuth: 'Anfragen verwenden das in Roam gespeicherte Token. Bei einer neuen Server-Origin das neue Token eingeben oder ohne Token speichern.',
      workerAuth: 'Anfragen verwenden GR8R_TOKEN, die Gr8r-Konfigurationsdatei der Sitzung oder den vertrauenswürdigen Serverzugriff, sofern verfügbar.',
      tokenNeedsHttps: 'Eine HTTPS-Server-URL eingeben, um ein Token in Roam zu speichern.',
      tokenDestination: (origin: string) => `Dieses Token wird nur an ${origin} gesendet.`,
      tokenAfterMake: 'Nach dem Anlegen dieser Einstellungen kann ein API-Token hinterlegt werden.',
    },
  },
  'settings',
);
