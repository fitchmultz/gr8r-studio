import { Button, Field, Input, Stack } from '@earendil-works/elanor-react';
import { checkValue, type InputOf, type ThingId } from '@earendil-works/pi-roam/v1';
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
  type MakeProps,
  type ThingSettingsProps,
} from '@earendil-works/pi-roam/v1/web';
import { useEffect, useEffectEvent, useState, type ReactElement, type SubmitEvent } from 'react';
import { parseApiBase } from '../cli/client-helpers.js';
import { settingsMessages } from './messages.ts';
import { defaults, fields, Gr8rSettingsKind, settingsRead, type Gr8rSettings } from './settings.ts';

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

function parseConnection(draft: Draft) {
  const url = draft.url.trim();
  if (url !== '' && parseApiBase(url) === undefined) {
    return { error: 'urlError' } as const;
  }
  const timeoutMs = draft.timeoutMs.trim() === '' ? null : Number(draft.timeoutMs);
  if (checkValue(fields.timeoutMs, timeoutMs) !== undefined) {
    return { error: 'timeoutError' } as const;
  }
  const agent = draft.agent.trim();
  return { value: { url: url === '' ? null : url, agent: agent === '' ? null : agent, timeoutMs } };
}

function ConnectionFields({
  values,
  pending,
  change,
}: {
  readonly values: Draft;
  readonly pending: boolean;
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
        <Field.Root key={key}>
          <Field.Label>{t(labels[key])}</Field.Label>
          <Input
            disabled={pending}
            type={key === 'url' ? 'url' : 'text'}
            inputMode={key === 'timeoutMs' ? 'numeric' : undefined}
            value={values[key]}
            onValueChange={value => change(key, value)}
          />
          <Field.Description>{t(descriptions[key])}</Field.Description>
        </Field.Root>
      ))}
    </Stack>
  );
}

function useTokenOrigin(held: HeldSettings, edit: Editable, url: string | null | undefined) {
  const action = useAction(held);
  const readFallbackOrigin = useEffectEvent(() => action.overlap(ctx => edit.fallbackTokenOrigin(ctx)));
  const [revision, setRevision] = useState(0);
  const [fallback, setFallback] = useState<{ revision: number; origin: string | null }>();
  const usesFallback = url === null;
  useEffect(() => {
    if (!usesFallback) {
      return;
    }
    let current = true;
    readFallbackOrigin()
      .then(result => {
        if (current) {
          setFallback({ revision, origin: result.kind === 'done' ? result.value : null });
        }
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [edit, usesFallback, revision]);
  const fallbackOrigin = fallback?.revision === revision ? fallback.origin : undefined;
  const origin = usesFallback ? fallbackOrigin : URL.parse(url ?? '')?.origin;
  return {
    origin: origin?.startsWith('https://') === true && !action.pending ? origin : undefined,
    refreshFallback: () => {
      setRevision(current => current + 1);
    },
  };
}

function AuthStatus({ configured }: { readonly configured: boolean }): ReactElement {
  const { t } = useMessages(settingsMessages);
  return (
    <>
      <RowHeading>{t('token')}</RowHeading>
      <RowNote>{t(configured ? 'configured' : 'notConfigured')}</RowNote>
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
  const action = useAction(held);
  const [overrides, setOverrides] = useState<Partial<Draft>>({});
  const [typedFor, setTypedFor] = useState<string>();
  const saved = toDraft(held.data);
  const draft = { ...saved, ...overrides };
  const dirty = connectionFields.some(field => draft[field] !== saved[field]);
  const parsed = parseConnection(draft);
  const { origin: tokenOrigin, refreshFallback } = useTokenOrigin(held, edit, parsed.value?.url);
  const hasToken = tokenOrigin !== undefined && tokenOrigin === typedFor;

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
    if (input instanceof HTMLInputElement) {
      input.value = '';
    }
    setTypedFor(undefined);
    const { value } = parsed;
    const patch = {
      ...(draft.url !== saved.url ? { url: value.url } : {}),
      ...(draft.agent !== saved.agent ? { agent: value.agent } : {}),
      ...(draft.timeoutMs !== saved.timeoutMs ? { timeoutMs: value.timeoutMs } : {}),
    };
    action
      .run(ctx =>
        token !== '' && tokenOrigin !== undefined ? edit.setToken({ ...patch, token, expectedOrigin: tokenOrigin }, ctx) : edit.configure(patch, ctx),
      )
      .then(result => {
        if (result.kind === 'done') {
          setOverrides({});
        } else if (result.kind === 'failed' && token !== '' && value.url === null) {
          refreshFallback();
        }
      })
      .catch(() => undefined);
  }
  return (
    <Stack align="stretch" gap="small" data-gr8r-settings="">
      <RowList>
        <SwitchRow
          label={t('enable')}
          checked={enabled}
          disabled={action.pending}
          onChange={next => {
            action.run(ctx => edit.configure({ enabled: next }, ctx)).catch(() => undefined);
          }}
        />
      </RowList>
      <form onSubmit={save}>
        <Stack align="stretch" gap="small">
          <ConnectionFields pending={action.pending} values={draft} change={(key, value) => setOverrides(state => ({ ...state, [key]: value }))} />
          <AuthStatus configured={tokenConfigured} />
          <Field.Root>
            <Field.Label>{t('token')}</Field.Label>
            <Input
              key={tokenOrigin}
              type="password"
              name="token"
              autoComplete="new-password"
              disabled={action.pending || tokenOrigin === undefined}
              onValueChange={value => setTypedFor(value.trim() === '' ? undefined : tokenOrigin)}
            />
            <Field.Description>{tokenOrigin === undefined ? t('tokenNeedsHttps') : t('tokenDestination', tokenOrigin)}</Field.Description>
          </Field.Root>
          <ErrorLine text={parsed.error === undefined ? action.error : t(parsed.error)} />
          <Stack direction="row" align="center" gap="small">
            <Button type="submit" disabled={(!dirty && !hasToken) || parsed.error !== undefined} pending={action.pending}>
              {t(saveLabel(dirty, hasToken, tokenConfigured))}
            </Button>
            {tokenConfigured ? (
              <Button
                type="button"
                hierarchy="secondary"
                disabled={action.pending}
                onClick={() => {
                  action.run(ctx => edit.clearToken(ctx)).catch(() => undefined);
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
      <AuthStatus configured={held.data.tokenConfigured} />
    </Stack>
  );
}

function MakeSettings({ start, prefill, blocked, onState }: SettingsMakeProps & { readonly start: Gr8rSettings }): ReactElement {
  const { t } = useMessages(settingsMessages);
  const [enabled, setEnabled] = useState(prefill?.enabled ?? start.enabled);
  const [draft, setDraft] = useState(() => toDraft({ ...start, ...prefill }));
  const parsed = parseConnection(draft);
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
      <ConnectionFields pending={blocked} values={draft} change={(key, value) => setDraft(state => ({ ...state, [key]: value }))} />
      <ErrorLine text={parsed.error === undefined ? undefined : t(parsed.error)} />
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
