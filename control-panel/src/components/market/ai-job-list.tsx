'use client';

import { useId, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import type { AIJobKind, AIJobModel, AIJobPreview } from '@/lib/pointer/model-jobs';

/** The jobs' names, in YouEye AI's own words. */
export function useAIJobText() {
  const t = useTranslations('aiJobs');
  return {
    t,
    name: (kind: AIJobKind) => t(`kind.${kind}`),
    model: (model: AIJobModel) => model.provider ? t('model', { model: model.name, provider: model.provider }) : model.name,
  };
}

export interface AIJobRow {
  kind: AIJobKind;
  text: ReactNode;
  /** The app has it, or gets it; the others are said more quietly. */
  works: boolean;
  /** It should work and doesn't. */
  broken?: boolean;
}

/** What an app does with AI, one line per job: the model it uses, or why it has none. */
export function AIJobList({ title, rows, note }: { title: string; rows: AIJobRow[]; note?: ReactNode }) {
  const t = useTranslations('aiJobs');
  const heading = useId();
  return (
    <div className="min-w-0 space-y-2">
      <p id={heading} className="text-[13px] font-medium text-foreground">{title}</p>
      <dl aria-labelledby={heading} className="space-y-1.5 text-[13px] leading-relaxed">
        {rows.map((row) => (
          <div key={row.kind} data-ai-job={row.kind} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 sm:grid-cols-[8.5rem_minmax(0,1fr)]">
            <dt className="hyphens-auto text-muted-foreground [overflow-wrap:anywhere]">{t(`kind.${row.kind}`)}</dt>
            <dd className={`[overflow-wrap:anywhere] ${row.broken ? 'text-destructive' : row.works ? 'text-foreground' : 'text-muted-foreground'}`}>{row.text}</dd>
          </div>
        ))}
      </dl>
      {note && <p className="text-[13px] leading-relaxed text-muted-foreground">{note}</p>}
    </div>
  );
}

/** The same list before the app is connected: what it gets from the picked group. */
export function AIJobPreviewList({ jobs, app }: { jobs: AIJobPreview[]; app: string }) {
  const { t, model } = useAIJobText();
  return (
    <AIJobList
      title={t('gets', { app })}
      note={t('spends', { app })}
      rows={jobs.map((job) => ({
        kind: job.kind,
        works: job.state === 'gets' || job.state === 'chat' || job.state === 'kept',
        text: job.state === 'gets' ? model(job.model!)
          : job.state === 'kept' ? t('kept', { model: model(job.model!) })
          : job.state === 'chat' ? t('chat')
          : job.state === 'older' ? t('older')
          : job.kind === 'chat' ? t('noChat') : t('none'),
      }))}
    />
  );
}
