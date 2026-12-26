'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Loader2, CheckCircle2, ChevronDown, XCircle, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import { useLocale, useTranslations } from 'next-intl';
import { AppIcon } from '@youeye/branding/app-icon';
import { provisioningActions, type PickerApp } from '@/lib/setup/app-picks-view';
import { useWindowFit } from './use-window-fit';

type StepStatus = 'pending' | 'running' | 'done' | 'error';

interface SetupStep {
  id: string;
  label: string;
  status: StepStatus;
  message?: string;
}

interface Props {
  steps: SetupStep[];
  isComplete: boolean;
  isRestarting?: boolean;
  isChecking?: boolean;
  statusOnlyRetry?: boolean;
  error: string;
  onRetry: () => void;
  onComplete: () => void;
  /** The Control Panel answers again after setup: "Your server is ready." and Continue. */
  serverReady?: boolean;
  /** The app picker between the progress and the actions; it stays through the whole step (docs/control-panel.md). */
  picker?: ReactNode;
  /** The apps picked so far, in the list's order; undefined while there is no list to pick from. */
  picked?: PickerApp[];
  onContinue?: () => void;
  /** Shown with a failed Continue: go on without passing the picks on now (the hand-off tries again). */
  onContinueAnyway?: () => void;
  continuing?: boolean;
  continueError?: string;
}

/** How many of the picked apps show their icon beside the count. */
const PICKED_ICONS = 5;

export default function SetupProvisioning({
  steps,
  isComplete,
  isRestarting = false,
  isChecking = false,
  statusOnlyRetry = false,
  error,
  onRetry,
  onComplete,
  serverReady = false,
  picker,
  picked,
  onContinue,
  onContinueAnyway,
  continuing = false,
  continueError = '',
}: Props) {
  const t = useTranslations('setup');
  const tf = useTranslations('firstRun');
  const ts = useTranslations('starterApps');
  const ready = isComplete && serverReady && !error;
  const actions = provisioningActions({ error: Boolean(error), isComplete, serverReady });
  const hasCompleted = useRef(false);
  const locale = useLocale();
  const screen = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const fits = useWindowFit(scroller);

  // Where the page scrolls as a whole, a failed step far down the list would go unseen.
  const failed = Boolean(error);
  useEffect(() => {
    if (failed && !fits) screen.current?.scrollIntoView({ block: 'start' });
  }, [failed, fits]);

  // Only the actual completion receipt initiates the connection readback.
  useEffect(() => {
    if (isComplete && !error && !hasCompleted.current) {
      hasCompleted.current = true;
      onComplete();
    }
  }, [isComplete, error, onComplete]);

  // Calculate progress
  const completedSteps = steps.filter(s => s.status === 'done').length;
  const totalSteps = steps.length;
  const progress = totalSteps > 0 ? (completedSteps / totalSteps) * 100 : 0;

  const failedStep = error ? steps.find((step) => step.status === 'error')?.label : undefined;

  // The bar and the current step say enough; the server's own step list folds away and opens on an error.
  const details = steps.length > 0 && (
    <details className="first-run-disclosure" open={error ? true : undefined}>
      <summary>{tf('showDetails')}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
      <ol className="first-run-group mt-3 text-sm">
        {steps.map(step => <li key={step.id} className="px-4 py-3">
          <div className="flex items-center gap-3">
            {step.status === 'done' ? <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" />
              : step.status === 'error' ? <XCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-destructive" />
                : step.status === 'running' ? <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" /> : <span aria-hidden="true" className="h-4 w-4 shrink-0 rounded-full border border-muted-foreground/40" />}
            <span className={step.status === 'pending' ? 'text-muted-foreground' : 'text-foreground'}>{step.label}</span><span className="sr-only">: {t(`stepState.${step.status}`)}</span>
          </div>
          {step.message && <p className="mt-1 pl-7 break-words text-xs text-muted-foreground">{step.message}</p>}
        </li>)}
      </ol>
    </details>
  );

  // The picks and Continue, off with its reason until the server is ready; after a failed step, Try again.
  const bar = (
    <FirstRunActions>
      {continueError && actions === 'continue' && <p role="alert" className="first-run-note first-run-error" data-tone="danger">{continueError}</p>}
      {(picked || actions === 'waiting') && (
        <div className="setup-picked">
          {picked && picked.length > 0 && (
            <span className="setup-picked-icons" aria-hidden="true">
              {picked.slice(0, PICKED_ICONS).map((app) => <AppIcon key={app.id} id={app.id} icon={app.icon} iconDark={app.iconDark} size={24} />)}
            </span>
          )}
          <div>
            {picked && (picked.length > 0 ? (
              <p>
                <span aria-hidden="true">{ts('pickedCount', { count: picked.length })}</span>
                <span className="sr-only">{ts('picked', { count: picked.length, names: new Intl.ListFormat(locale, { type: 'conjunction' }).format(picked.map((app) => app.name)) })}</span>
              </p>
            ) : <p>{ts('nothingPicked')}</p>)}
            {actions === 'waiting' && <p id="setup-continue-when">{ts('continueWhenReady')}</p>}
          </div>
        </div>
      )}
      {actions === 'retry' && (
        <Button onClick={onRetry} className="first-run-primary gap-2">
          <RotateCw className="h-4 w-4" />
          {statusOnlyRetry ? t('checkSetupStatus') : t('tryAgain')}
        </Button>
      )}
      {actions === 'continue' && continueError && !continuing && onContinueAnyway && (
        <Button variant="outline" onClick={onContinueAnyway} className="first-run-secondary">
          {ts('continueAnyway')}
        </Button>
      )}
      {actions !== 'retry' && (
        <Button
          onClick={onContinue}
          disabled={actions === 'waiting' || continuing}
          aria-describedby={actions === 'waiting' ? 'setup-continue-when' : undefined}
          aria-busy={continuing || undefined}
          className="first-run-primary gap-2"
        >
          {continuing && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
          {continuing ? ts('continuing') : ts('continue')}
        </Button>
      )}
    </FirstRunActions>
  );
  // Where the page scrolls as a whole, a failed step's Try again stands right below it, not after the whole list.
  const barFirst = failed && !fits;

  return (
    <div ref={screen} className="setup-screen" data-fit={fits ? 'window' : 'page'}>
      {/* The step, the count and the bar: they stay in place while the list between them and the actions scrolls. */}
      <div className="setup-progress">
        <FirstRunHeader title={t('settingUpHome')} />
        <div className="setup-status">
          <div role={error ? 'alert' : 'status'}>
            {error ? <XCircle aria-hidden="true" className="text-destructive" />
              : ready || (isComplete && !isRestarting) ? <CheckCircle2 aria-hidden="true" className="setup-status-done" />
                : <Loader2 aria-hidden="true" className="animate-spin text-muted-foreground motion-reduce:animate-none" />}
            {isComplete && !error ? (
              <p className="font-medium text-foreground">
                {ready ? ts('serverReady') : isRestarting ? t('restartingServerInterface') : t('allDone')}
              </p>
            ) : error ? (
              <div className="text-destructive">{failedStep && <p className="font-medium">{failedStep}</p>}<p>{error}</p></div>
            ) : (
              <p>{isChecking ? t('checkingSetupStatus') : steps.find(step => step.status === 'running')?.label || t('settingUpHome')}</p>
            )}
          </div>
          {/* Steps the server reported done, of the steps it runs. */}
          {totalSteps > 0 && <p className="setup-count">{completedSteps} / {totalSteps}<span className="sr-only"> {t('stepsComplete')}</span></p>}
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={`h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none ${
              error ? 'bg-destructive' : 'first-run-progress-fill'
            }`}
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
      {barFirst && bar}
      <div ref={scroller} className="setup-scroll">
        {error && details}
        {picker}
        {!error && details}
      </div>
      {!barFirst && bar}
    </div>
  );
}
