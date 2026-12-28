import { Button, Chip, CodeSnippet, CopyButton, Notice, Stack, Text } from '@earendil-works/elanor-react';
import { CodeText, ExpandLessIcon, ExpandMoreIcon, useMessages } from '@earendil-works/pi-roam/v1/web';
import type { NestedCall, ToolCall, ToolCard } from '@earendil-works/pi-roam/v1/web/transcript';
import { useMemo, useState } from 'react';
import { cardData, description, failure, label } from './card-data.ts';
import { messages } from './messages.ts';
import styles from './gr8r-card.module.css';

const PREVIEW_LINES = 12;

type SectionProps = {
  readonly name: 'comment' | 'description' | 'appendDescription' | 'body' | 'output' | 'error';
  readonly text: string;
};

function Section({ name, text }: SectionProps) {
  const { t } = useMessages(messages);
  const [visible, setVisible] = useState(true);
  const [open, setOpen] = useState(false);
  const preview = useMemo(() => {
    const lines = text.split('\n', PREVIEW_LINES + 1);
    return lines.length > PREVIEW_LINES ? lines.slice(0, PREVIEW_LINES).join('\n') : undefined;
  }, [text]);
  const cut = preview !== undefined && !open;
  const output = name === 'output' || name === 'error';
  return (
    <section className={styles.section} data-gr8r-section={name}>
      <Stack direction="row" align="center" gap="auto" className={styles.head}>
        {output ? (
          <Text className={styles.label}>{t(name)}</Text>
        ) : (
          <Button
            className={styles.disclosure}
            hierarchy="tertiary"
            density="compact"
            iconEnd={visible ? <ExpandLessIcon /> : <ExpandMoreIcon />}
            aria-expanded={visible}
            onClick={() => setVisible(!visible)}
          >
            {t(name)}
          </Button>
        )}
        <CopyButton className={styles.copy} value={text} aria-label={t('copy')} density="compact" />
      </Stack>
      <div hidden={!visible} className={styles.box} data-gr8r-cut={cut ? '' : undefined}>
        <CodeSnippet className={styles.snippet} data-gr8r-output={output ? '' : undefined}>
          <CodeText code={cut ? preview : text} language={undefined} />
        </CodeSnippet>
      </div>
      {!visible || preview === undefined ? null : (
        <Button
          className={styles.toggle}
          hierarchy="tertiary"
          density="compact"
          iconEnd={open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t('showLess') : t('showMore')}
        </Button>
      )}
    </section>
  );
}

function Gr8rCard({ call }: { readonly call: ToolCall | NestedCall }) {
  const { t } = useMessages(messages);
  const data = cardData(call);
  return (
    <Stack
      align="stretch"
      gap="small"
      className={styles.card}
      data-gr8r-card=""
      data-gr8r-action={data.action}
      data-gr8r-uncertain={data.uncertain ? '' : undefined}
    >
      <Stack direction="row" align="center" wrap="wrap" gap="xSmall">
        <Chip.Root density="compact" variant="soft">
          <Chip.Label>{t('actionTitle', data.action)}</Chip.Label>
        </Chip.Root>
        {data.targets.map(target => (
          <Chip.Root className={styles.target} density="compact" variant="soft" key={target}>
            <Chip.Label>{target}</Chip.Label>
          </Chip.Root>
        ))}
        {data.page === undefined ? null : (
          <Chip.Root density="compact" variant="soft">
            <Chip.Label>{t.render(data.page)}</Chip.Label>
          </Chip.Root>
        )}
        {data.uncertain || (data.error && data.output === '') ? (
          <Chip.Root density="compact" variant="soft" semantic={data.uncertain ? 'warning' : 'negative'}>
            <Chip.Label>{data.uncertain ? t('uncertain') : t('error')}</Chip.Label>
          </Chip.Root>
        ) : null}
      </Stack>
      {data.uncertain ? (
        <Notice.Root semantic="warning" live={false} defaultOpen>
          <Notice.Icon />
          <Notice.Title>{t('verify')}</Notice.Title>
          {data.apiBase === '' ? null : <Notice.Detail className={styles.workspace}>{t('originalWorkspace', data.apiBase)}</Notice.Detail>}
        </Notice.Root>
      ) : null}
      {data.sections.map(section => (
        <Section key={section.key} name={section.key} text={section.text} />
      ))}
      {data.output === '' ? null : <Section name={data.error ? 'error' : 'output'} text={data.output} />}
      {data.outputNotKept ? <Text className={styles.muted}>{t('outputNotKept')}</Text> : null}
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
