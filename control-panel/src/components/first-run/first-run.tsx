'use client';

import type { ReactNode } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { YOUEYE_SYMBOL_DATA_URL } from '@/lib/youeye-symbol';

/**
 * First run as one journey: the owner's claim, setup and setup-complete, and each person's onboarding share
 * one frame, one step indicator and one action bar. The look lives in globals.css (`.onboarding-shell`, `.first-run-*`).
 */

export type FirstRunStep =
  | 'account' | 'start' | 'address' | 'title' | 'review' | 'setUp' | 'connect' | 'restore'
  | 'welcome' | 'picture' | 'timeline' | 'confirm';

/**
 * The owner's way through: claim (/login on the setup address), /setup, then /setup-complete. There is no language
 * step: setup speaks the browser's language, and Settings changes it later.
 */
export const SETUP_JOURNEY: readonly FirstRunStep[] = ['account', 'start', 'address', 'title', 'review', 'setUp', 'connect'];
/** Restoring a backup instead: it ends at sign-in with a restored account. */
export const RESTORE_JOURNEY: readonly FirstRunStep[] = ['account', 'start', 'restore'];
/** Each person's first visit (/onboarding). */
export const PERSONAL_JOURNEY: readonly FirstRunStep[] = ['welcome', 'picture', 'timeline', 'confirm'];

function useStepNames(): Record<FirstRunStep, string> {
  const t = useTranslations('firstRun.steps');
  return {
    account: t('account'),
    start: t('start'),
    address: t('address'),
    title: t('title'),
    review: t('review'),
    setUp: t('setUp'),
    connect: t('connect'),
    restore: t('restore'),
    welcome: t('welcome'),
    picture: t('picture'),
    timeline: t('timeline'),
    confirm: t('confirm'),
  };
}

/** Names every step and marks where you are. `current: 'complete'` marks them all done. */
export function FirstRunSteps({ journey, current, personal = false }: {
  journey: readonly FirstRunStep[];
  current: FirstRunStep | 'complete';
  personal?: boolean;
}) {
  const t = useTranslations('firstRun');
  const names = useStepNames();
  const index = current === 'complete' ? journey.length : journey.indexOf(current);
  return (
    <nav className="first-run-steps" aria-label={personal ? t('personalSteps') : t('setupSteps')}>
      <p className="first-run-steps-summary" aria-hidden="true">
        <span className="first-run-steps-name">{current === 'complete' ? t('allStepsDone') : names[current]}</span>
        {current !== 'complete' && <span className="first-run-steps-count">{t('stepOf', { current: index + 1, total: journey.length })}</span>}
      </p>
      <ol className="first-run-steps-list">
        {journey.map((id, position) => {
          const state = position < index ? 'done' : position === index ? 'current' : 'upcoming';
          return (
            <li key={id} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="first-run-step-mark" aria-hidden="true">
                {state === 'done' ? <Check className="h-3.5 w-3.5" strokeWidth={2.5} /> : position + 1}
              </span>
              <span className="first-run-step-name">
                {names[id]}
                {state === 'done' && <span className="sr-only">, {t('stepDone')}</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/**
 * The centred column: YouEye's symbol and the step indicator (beside the card on a wide screen), and the card holding
 * one step. The symbol is the logo kit's file, unchanged, carried in the page (YOUEYE_SYMBOL_DATA_URL): onboarding
 * runs on the dashboard's address, where /icons/ belongs to the dashboard, not the Control Panel. It stands alone,
 * without the word "YouEye" beside it.
 */
export function FirstRunFrame({ journey, current, personal, wide = false, children }: {
  journey?: readonly FirstRunStep[];
  current?: FirstRunStep | 'complete';
  personal?: boolean;
  /** Only for a step that needs the room (the title studio). */
  wide?: boolean;
  children: ReactNode;
}) {
  const steps = journey && current;
  return (
    <div className={`first-run-frame${wide ? ' first-run-wide' : ''}`} data-steps={steps ? '' : undefined}>
      <div className="first-run-side">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="first-run-brand" src={YOUEYE_SYMBOL_DATA_URL} alt="" width={40} height={40} />
        {steps && <FirstRunSteps journey={journey} current={current} personal={personal} />}
      </div>
      <div className="first-run-card">{children}</div>
    </div>
  );
}

/**
 * The classes around a step: it fades out towards where the person goes (`leaving`) and the next one fades in. Only the
 * fade and the shift are animated, never the layout: a step as high as the window measures what its bars take
 * (use-window-fit.ts), and half-grown bars never fit. Settled there is no shift at all, so the title studio's bottom
 * sheet (position: fixed) stays on the screen's edge.
 */
export function stepMotion(leaving: 'forward' | 'back' | null): string {
  const motion = 'transition-[opacity,translate] motion-reduce:transition-none motion-reduce:translate-none';
  if (!leaving) return `opacity-100 duration-300 ${motion}`;
  return `opacity-0 duration-200 ${motion} ${leaving === 'forward' ? '-translate-x-4' : 'translate-x-4'}`;
}

/** The step's heading and its one-line purpose. */
export function FirstRunHeader({ title, lead, children }: { title: ReactNode; lead?: ReactNode; children?: ReactNode }) {
  return (
    <header className="first-run-header">
      {children}
      <h1 className="first-run-title">{title}</h1>
      {lead && <p className="first-run-lead">{lead}</p>}
    </header>
  );
}

/**
 * The step's actions. Give the one primary action `first-run-primary`, Back `first-run-back` and any other choice
 * `first-run-secondary`. A phone keeps the bar in view at the bottom.
 */
export function FirstRunActions({ children }: { children: ReactNode }) {
  return <div className="first-run-actions">{children}</div>;
}

/** Waiting for the first answer from the server: a spinner, and what it waits for when the step says so. */
export function FirstRunLoading({ label }: { label?: string }) {
  const t = useTranslations('firstRun');
  return (
    <div className="first-run-center gap-3 text-sm" role="status">
      <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin motion-reduce:animate-none" />
      <span className={label ? undefined : 'sr-only'}>{label || t('loading')}</span>
    </div>
  );
}
