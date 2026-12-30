import { Button, Chip, CodeSnippet, CopyButton, Notice, Stack, Text } from '@earendil-works/elanor-react';
import { CodeText, ExpandLessIcon, ExpandMoreIcon, useMessages } from '@earendil-works/pi-roam/v1/web';
import type { NestedCall, ToolCall, ToolCard } from '@earendil-works/pi-roam/v1/web/transcript';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cardData, description, failure, label } from './card-data.ts';
import { messages } from './messages.ts';
import styles from './gr8r-card.module.css';

const PREVIEW_LINES = 12;

type SectionProps = {
  readonly name: 'comment' | 'description' | 'appendDescription' | 'body' | 'note' | 'subtasks' | 'output' | 'error';
  readonly text: string;
  readonly previewOnly?: boolean;
};

function usePreview(text: string, visible: boolean, open: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [wrapped, setWrapped] = useState(false);
  const preview = useMemo(() => {
    const lines = text.split('\n', PREVIEW_LINES + 1);
    return lines.length > PREVIEW_LINES ? lines.slice(0, PREVIEW_LINES).join('\n') : undefined;
  }, [text]);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || !visible || open || preview !== undefined) {
      return;
    }
    const observer = new ResizeObserver(() => setWrapped(element.scrollHeight > element.clientHeight));
    observer.observe(element);
    if (element.firstElementChild !== null) {
      observer.observe(element.firstElementChild);
    }
    return () => observer.disconnect();
  }, [visible, open, preview]);
  return { box, foldable: preview !== undefined || wrapped, code: open ? text : (preview ?? text) };
}

function Section({ name, text, previewOnly = false }: SectionProps) {
  const { t } = useMessages(messages);
  const [visible, setVisible] = useState(true);
  const [open, setOpen] = useState(false);
  const { box, foldable, code } = usePreview(text, visible, open);
  const output = name === 'output' || name === 'error';
  const labelText = previewOnly ? t('previewSection', t(name)) : t(name);
  return (
    <section className={styles['section']} data-gr8r-section={name} data-gr8r-preview={previewOnly ? '' : undefined} aria-label={labelText}>
      <Stack direction="row" align="center" gap="auto" className={styles['head']}>
        {output ? (
          <Text className={styles['label']}>{labelText}</Text>
        ) : (
          <Button
            className={styles['disclosure']}
            hierarchy="tertiary"
            density="compact"
            iconEnd={visible ? <ExpandLessIcon /> : <ExpandMoreIcon />}
            aria-expanded={visible}
            onClick={() => setVisible(!visible)}
          >
            {labelText}
          </Button>
        )}
        <CopyButton className={styles['copy']} value={text} aria-label={t('copy', labelText)} density="compact" />
      </Stack>
      <div ref={box} hidden={!visible} className={styles['box']} data-gr8r-cut={foldable && !open ? '' : undefined} data-gr8r-open={open}>
        <CodeSnippet className={styles['snippet']} data-gr8r-output={output ? '' : undefined}>
          <CodeText code={code} language={undefined} />
        </CodeSnippet>
      </div>
      {!visible || !foldable ? null : (
        <Button
          className={styles['toggle']}
          hierarchy="tertiary"
          density="compact"
          iconEnd={open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t('showLess', labelText) : t('showMore', labelText)}
        </Button>
      )}
    </section>
  );
}

function isRunningCall(status: ToolCall['status'], output: string): boolean {
  return output === '' && (status === 'pending' || status === 'running');
}

function Gr8rCard({ call }: { readonly call: ToolCall | NestedCall }) {
  const { t } = useMessages(messages);
  const data = cardData(call);
  const failureBadge = data.uncertain || (data.error && data.output === '');
  return (
    <Stack
      align="stretch"
      gap="small"
      className={styles['card']}
      data-gr8r-card=""
      data-gr8r-action={data.action}
      data-gr8r-uncertain={data.uncertain ? '' : undefined}
    >
      <Stack direction="row" align="center" wrap="wrap" gap="xSmall">
        <Chip.Root density="compact" variant="soft">
          <Chip.Label>{t('actionTitle', data.action)}</Chip.Label>
        </Chip.Root>
        {data.targets.map(target => (
          <Chip.Root className={styles['target']} density="compact" variant="soft" key={target}>
            <Chip.Label>{target}</Chip.Label>
          </Chip.Root>
        ))}
        {data.page === undefined ? null : (
          <Chip.Root density="compact" variant="soft">
            <Chip.Label>{t.render(data.page)}</Chip.Label>
          </Chip.Root>
        )}
        {data.filters === undefined ? null : (
          <Chip.Root className={styles['filter']} density="compact" variant="soft" data-gr8r-filters="">
            <Chip.Label>{t.render(data.filters)}</Chip.Label>
          </Chip.Root>
        )}
        {failureBadge ? (
          <Chip.Root density="compact" variant="soft" semantic={data.uncertain ? 'warning' : 'negative'}>
            <Chip.Label>{data.uncertain ? t('uncertain') : t('error')}</Chip.Label>
          </Chip.Root>
        ) : null}
      </Stack>
      {isRunningCall(call.status, data.output) ? <Text className={styles['muted']}>{t('runningStatus')}</Text> : null}
      {data.uncertain ? (
        <Notice.Root semantic="warning" live={false} defaultOpen>
          <Notice.Icon />
          <Notice.Title>{t('verify')}</Notice.Title>
          {data.apiBase === '' ? null : <Notice.Detail className={styles['workspace']}>{t('originalWorkspace', data.apiBase)}</Notice.Detail>}
        </Notice.Root>
      ) : null}
      {data.sections.map(section => (
        <Section key={section.key} name={section.key} text={section.text} previewOnly={section.preview} />
      ))}
      {data.output === '' ? null : <Section name={data.error ? 'error' : 'output'} text={data.output} />}
      {data.outputNotKept ? <Text className={styles['muted']}>{t('outputNotKept')}</Text> : null}
    </Stack>
  );
}

export const gr8rToolCard = {
  describe: call => label(call, 'describe'),
  running: call => label(call, 'running'),
  description,
  failure,
  summary: (count, place) => ({ message: messages.message('summary', count, place), count }),
  input: () => null,
  detail: Gr8rCard,
  callDetail: Gr8rCard,
} satisfies ToolCard;
