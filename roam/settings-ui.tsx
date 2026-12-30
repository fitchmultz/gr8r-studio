import { Button, Field, Input, Stack } from '@earendil-works/elanor-react';
import { checkValue, isChordError, type InputOf, type ThingId } from '@earendil-works/pi-roam/v1';
import {
  CheckRow,
  ErrorLine,
  RowHeading,
  RowList,
  RowNote,
  SwitchRow,
  ValueRow,
  useAction,
  useMakeState,
  useMessages,
  useOverriddenStart,
  useWatch,
  type MakeProps,
  type ThingSettingsProps,
} from '@earendil-works/pi-roam/v1/web';
import { useCallback, useState, type ReactElement, type SubmitEvent } from 'react';
import { parseApiBase } from '../cli/client-helpers.js';
import { asRecord } from '../cli/json.js';
import { settingsMessages } from './messages.ts';
import { defaults, fields, Gr8rSettingsKind, settingsRead, tokenOriginChanged, type Gr8rSettings } from './settings.ts';

const connectionFields = ['url', 'agent', 'timeoutMs'] as const;
type ConnectionField = (typeof connectionFields)[number];
type Draft = Record<ConnectionField, string>;
type SettingsInput = InputOf<typeof Gr8rSettingsKind>;
type SettingsMakeProps = MakeProps<SettingsInput>;
type HeldSettings = ThingSettingsProps<typeof Gr8rSettingsKind, typeof settingsRead>['held'];
type Editable = NonNullable<HeldSettings['can']['edit']>;

function toDraft(values: Gr8rSettings): Draft {
  return { url: values.url ?? '', agent: values.agent ?? '', timeoutMs: values.timeoutMs?.toString() ?? '' };
}

function parseConnectionUrl(input: string): string | null | undefined {
  const url = input.trim();
  if (url === '') {
    return null;
  }
  return parseApiBase(url) === undefined ? undefined : url;
}

function parseConnection(draft: Draft, url: string | null | undefined) {
  if (url === undefined) {
    return { error: 'urlError', field: 'url' } as const;
  }
  const rawTimeout = draft.timeoutMs.trim();
  if (rawTimeout !== '' && !/^\d+$/u.test(rawTimeout)) {
    return { error: 'timeoutError', field: 'timeoutMs' } as const;
  }
  const timeoutMs = rawTimeout === '' ? null : Number(rawTimeout);
  if (checkValue(fields.timeoutMs, timeoutMs) !== undefined) {
    return { error: 'timeoutError', field: 'timeoutMs' } as const;
  }
  const agent = draft.agent.trim();
  return { value: { url, agent: agent === '' ? null : agent, timeoutMs } };
}

function reportAction(promise: Promise<unknown>): void {
  promise.catch((error: unknown) => {
    reportError(error);
  });
}

function ConnectionFields({
  values,
  pending,
  invalidField,
  change,
}: {
  readonly values: Draft;
  readonly pending: boolean;
  readonly invalidField?: ConnectionField | undefined;
  readonly change?: (key: ConnectionField, value: string) => void;
}): ReactElement {
  const { t } = useMessages(settingsMessages);
  const descriptions = { url: 'urlHint', agent: 'agentHint', timeoutMs: 'timeoutHint' } as const;
  const labels = { url: 'url', agent: 'agent', timeoutMs: 'timeout' } as const;
  if (change === undefined) {
    return (
      <RowList>
        {connectionFields.map(key => (
          <ValueRow key={key} label={t(labels[key])} value={values[key] === '' ? t('fallback') : values[key]} />
        ))}
      </RowList>
    );
  }
  return (
    <Stack gap="small" align="stretch">
      {connectionFields.map(key => (
        <Field.Root key={key} invalid={invalidField === key}>
          <Field.Label>{t(labels[key])}</Field.Label>
          <Input
            disabled={pending}
            type={key === 'url' ? 'url' : 'text'}
            inputMode={key === 'timeoutMs' ? 'numeric' : undefined}
            aria-invalid={invalidField === key ? true : undefined}
            value={values[key]}
            onValueChange={value => change(key, value)}
          />
          <Field.Description>{t(descriptions[key])}</Field.Description>
        </Field.Root>
      ))}
    </Stack>
  );
}

function useTokenOrigin(edit: Editable, url: string | null | undefined): string | undefined {
  const fallback = useWatch(edit.fallbackTokenOrigin);
  const origin = url === null ? fallback : URL.parse(url ?? '')?.origin;
  return origin?.startsWith('https://') === true ? origin : undefined;
}

function AuthStatus({ configured, saved = false }: { readonly configured: boolean; readonly saved?: boolean }): ReactElement {
  const { t } = useMessages(settingsMessages);
  const inactiveStatus = saved ? 'savedInactive' : 'notConfigured';
  return (
    <>
      <RowNote>{t(configured ? 'configured' : inactiveStatus)}</RowNote>
      <RowNote>{t(configured ? 'vaultAuth' : 'workerAuth')}</RowNote>
    </>
  );
}

function saveLabel(dirty: boolean, hasToken: boolean, configured: boolean) {
  if (dirty) {
    return hasToken ? 'saveWithToken' : 'save';
  }
  return configured ? 'replace' : 'set';
}

function EditSettings({ held, edit }: { readonly held: HeldSettings; readonly edit: Editable }): ReactElement {
  const { t } = useMessages(settingsMessages);
  const { enabled, tokenConfigured } = held.data;
  const tokenSaved = useWatch(edit.tokenSaved) === true;
  const action = useAction(held);
  const [overrides, setOverrides] = useState<Partial<Draft>>({});
  const [typedFor, setTypedFor] = useState<string>();
  const saved = toDraft(held.data);
  const draft = { ...saved, ...overrides };
  const dirty = connectionFields.some(field => draft[field] !== saved[field]);
  const url = parseConnectionUrl(draft.url);
  const parsed = parseConnection(draft, url);
  const tokenOrigin = useTokenOrigin(edit, url);
  const hasToken = tokenOrigin !== undefined && tokenOrigin === typedFor;
  const tokenInputRef = useCallback(
    () => () => {
      setTypedFor(current => (current === tokenOrigin ? undefined : current));
    },
    [tokenOrigin],
  );

  function save(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (parsed.value === undefined || action.pending) {
      return;
    }
    const input = event.currentTarget.elements.namedItem('token');
    const token = input instanceof HTMLInputElement ? input.value.trim() : '';
    if (token === '' ? !dirty : tokenOrigin === undefined) {
      return;
    }
    function clearTokenDraft() {
      if (input instanceof HTMLInputElement) {
        input.value = '';
      }
      setTypedFor(undefined);
    }
    const { value } = parsed;
    const patch = {
      ...(draft.url !== saved.url ? { url: value.url } : {}),
      ...(draft.agent !== saved.agent ? { agent: value.agent } : {}),
      ...(draft.timeoutMs !== saved.timeoutMs ? { timeoutMs: value.timeoutMs } : {}),
    };
    const runSave = async (): Promise<void> => {
      const result = await action.run(async ctx => {
        if (token === '' || tokenOrigin === undefined) {
          return edit.configure(patch, ctx);
        }
        try {
          return await edit.setToken({ ...patch, token, expectedOrigin: tokenOrigin }, ctx);
        } catch (error) {
          if (isChordError(error, 'invalid') && asRecord(error.details)['code'] === tokenOriginChanged) {
            clearTokenDraft();
          }
          throw error;
        }
      });
      if (result.kind === 'done') {
        clearTokenDraft();
        setOverrides({});
      }
    };
    reportAction(runSave());
  }
  const errorText = parsed.error === undefined ? action.error : t(parsed.error);
  return (
    <Stack align="stretch" gap="small" data-gr8r-settings="">
      <RowList>
        <SwitchRow
          label={t('enable')}
          checked={enabled}
          disabled={action.pending}
          onChange={next => {
            reportAction(action.run(ctx => edit.configure({ enabled: next }, ctx)));
          }}
        />
      </RowList>
      <form onSubmit={save}>
        <Stack align="stretch" gap="small">
          <ConnectionFields
            pending={action.pending}
            values={draft}
            invalidField={parsed.field}
            change={(key, value) => setOverrides(state => ({ ...state, [key]: value }))}
          />
          <Field.Root>
            <Field.Label>{t('token')}</Field.Label>
            <Input
              key={tokenOrigin}
              ref={tokenInputRef}
              type="password"
              name="token"
              autoComplete="new-password"
              disabled={action.pending || tokenOrigin === undefined}
              onValueChange={value => setTypedFor(value.trim() === '' ? undefined : tokenOrigin)}
            />
            <Field.Description>{tokenOrigin === undefined ? t('tokenNeedsHttps') : t('tokenDestination', tokenOrigin)}</Field.Description>
          </Field.Root>
          <AuthStatus configured={tokenConfigured} saved={tokenSaved} />
          {errorText === undefined ? null : <ErrorLine text={errorText} />}
          <Stack direction="row" align="center" gap="small">
            <Button type="submit" disabled={(!dirty && !hasToken) || parsed.error !== undefined} pending={action.pending}>
              {t(saveLabel(dirty, hasToken, tokenConfigured))}
            </Button>
            {tokenSaved ? (
              <Button
                type="button"
                hierarchy="secondary"
                disabled={action.pending}
                onClick={() => {
                  reportAction(action.run(ctx => edit.clearToken(ctx)));
                }}
              >
                {t('remove')}
              </Button>
            ) : null}
          </Stack>
        </Stack>
      </form>
    </Stack>
  );
}

export function Gr8rSettingsPage({ held, readOnly }: ThingSettingsProps<typeof Gr8rSettingsKind, typeof settingsRead>): ReactElement {
  const { t } = useMessages(settingsMessages);
  const edit = readOnly ? undefined : held.can.edit;
  if (edit !== undefined) {
    return <EditSettings held={held} edit={edit} />;
  }
  return (
    <Stack align="stretch" gap="small" data-gr8r-settings="">
      <RowList>
        <SwitchRow label={t('enable')} checked={held.data.enabled} />
      </RowList>
      <ConnectionFields pending={false} values={toDraft(held.data)} />
      <RowHeading>{t('token')}</RowHeading>
      <AuthStatus configured={held.data.tokenConfigured} />
    </Stack>
  );
}

function MakeSettings({ start, prefill, blocked, onState }: SettingsMakeProps & { readonly start: Gr8rSettings }): ReactElement {
  const { t } = useMessages(settingsMessages);
  const [enabled, setEnabled] = useState(prefill?.enabled ?? start.enabled);
  const [draft, setDraft] = useState(() => toDraft({ ...start, ...prefill }));
  const parsed = parseConnection(draft, parseConnectionUrl(draft.url));
  useMakeState(
    onState,
    () => (parsed.value === undefined ? { kind: 'missing', line: t(parsed.error) } : { kind: 'ready', input: { ...parsed.value, enabled } }),
    [enabled, draft, t],
  );
  return (
    <Stack align="stretch" gap="small">
      <RowList>
        <CheckRow checked={enabled} disabled={blocked} label={t('enable')} onChange={setEnabled} />
      </RowList>
      <ConnectionFields pending={blocked} values={draft} invalidField={parsed.field} change={(key, value) => setDraft(state => ({ ...state, [key]: value }))} />
      {parsed.error === undefined ? null : <ErrorLine text={t(parsed.error)} />}
      <RowNote>{t('tokenAfterMake')}</RowNote>
    </Stack>
  );
}

function MakeOverride({ from, ...props }: SettingsMakeProps & { readonly from: ThingId }): ReactElement | null {
  const { start } = useOverriddenStart(
    Gr8rSettingsKind,
    props.workspace,
    from,
    settingsRead,
    ({ enabled, url, agent, timeoutMs }) => ({ enabled, url, agent, timeoutMs }),
    defaults,
  );
  return start === undefined ? null : <MakeSettings {...props} start={start} />;
}

export function Gr8rSettingsMake({ overrides, ...props }: SettingsMakeProps): ReactElement {
  return overrides === undefined ? <MakeSettings {...props} start={defaults} /> : <MakeOverride {...props} from={overrides} />;
}
