'use client';

import { useEffect, useRef } from 'react';
import { Loader2, CheckCircle2, ChevronDown, XCircle, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import { useTranslations } from 'next-intl';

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
}

export default function SetupProvisioning({
  steps,
  isComplete,
  isRestarting = false,
  isChecking = false,
  statusOnlyRetry = false,
  error,
  onRetry,
  onComplete,
}: Props) {
  const t = useTranslations('setup');
  const tf = useTranslations('firstRun');
  const hasCompleted = useRef(false);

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

  return (
    <div>
      <FirstRunHeader title={t('settingUpHome')} />

      <div className="first-run-body">
        <div role={error ? 'alert' : 'status'} className="flex items-start gap-3">
          {error ? <XCircle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
            : isComplete && !isRestarting ? <CheckCircle2 aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              : <Loader2 aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />}
          {isComplete && !error ? (
            <p className="font-medium text-foreground">
              {isRestarting ? t('restartingServerInterface') : t('allDone')}
            </p>
          ) : error ? (
            <p className="text-destructive">{error}</p>
          ) : (
            <p className="text-muted-foreground">{isChecking ? t('checkingSetupStatus') : steps.find(step => step.status === 'running')?.label || t('settingUpHome')}</p>
          )}
        </div>

        {/* Progress: steps the server reported done, of the steps it runs. */}
        <div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div
              className={`h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none ${
                error ? 'bg-destructive' : 'first-run-progress-fill'
              }`}
              style={{ width: `${progress}%` }}
            />
          </div>
          <p className="first-run-hint mt-2 tabular-nums">
            {completedSteps} / {totalSteps} {t('stepsComplete')}
          </p>
        </div>
        {/* The bar and the current step say enough; the server's own step list folds away and opens on an error. */}
        {steps.length > 0 && <details className="first-run-disclosure" open={error ? true : undefined}>
          <summary>{tf('showDetails')}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
          <ol className="first-run-group mt-3 text-sm">
          {steps.map(step => <li key={step.id} className="px-4 py-3">
            <div className="flex items-center gap-3">
              {step.status === 'done' ? <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" />
                : step.status === 'error' ? <XCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-destructive" />
                  : step.status === 'running' ? <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" /> : <span aria-hidden="true" className="h-4 w-4 shrink-0 rounded-full border border-muted-foreground/40" />}
              <span className={step.status === 'pending' ? 'text-muted-foreground' : 'text-foreground'}>{step.label}</span><span className="sr-only">: {step.status}</span>
            </div>
            {step.message && <p className="mt-1 pl-7 break-words text-xs text-muted-foreground">{step.message}</p>}
          </li>)}
          </ol>
        </details>}
      </div>

      {/* Error retry */}
      {error && (
        <FirstRunActions>
          <Button onClick={onRetry} className="first-run-primary gap-2">
            <RotateCw className="h-4 w-4" />
            {statusOnlyRetry ? t('checkSetupStatus') : t('tryAgain')}
          </Button>
        </FirstRunActions>
      )}
    </div>
  );
}
