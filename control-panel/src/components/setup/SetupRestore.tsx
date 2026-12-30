'use client';

import {useLocale} from "next-intl";


import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useState, useEffect, useRef } from 'react';
import { ArrowLeft, Loader2, CheckCircle2, XCircle, Lock, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import { appsWithAIOff, homeFoldersNotRestored, recoverableRestoreSelection, sharedFoldersNotRestored, waitForSetupRestoreStatus, type SetupRestoreSelection } from './restore-status';
import { randomBrowserUUID } from '@/lib/browser-random';
import { useLatestRef } from '@/lib/use-latest-ref';

type StepStatus = 'pending' | 'running' | 'done' | 'error';

interface RestoreStep {
  stage: string;
  message: string;
  status: StepStatus;
}

interface Props {
  /** A restore is started (or resumed): what was chosen for a new setup no longer counts. */
  onStart: () => void;
  onComplete: () => void;
  onBack: () => void;
}

interface RecoveryPoint {
  backupId: string;
  createdAt: string;
  apps: string[];
  mediaId?: string;
  driveName?: string;
  /** Read back from the drive after the drive's list of recovery points was lost or lacked it. */
  foundOnDrive?: boolean;
}

/** A drive whose list of recovery points was lost or damaged; its points are read back with the recovery key. */
interface UnreadableDrive { mediaId: string; driveName: string }

export default function SetupRestore({ onStart, onComplete, onBack }: Props) {
  const locale = useLocale();

  const translateInterface = useInterfaceTranslations("interface");
  const recoveryText = useInterfaceTranslations("setupRestoreRecovery");
  const listText = useInterfaceTranslations("backupDriveList");
  const translationRef = useLatestRef({ translateInterface, recoveryText });

  const [recoveryPoints, setRecoveryPoints] = useState<RecoveryPoint[]>([]);
  const [unreadable, setUnreadable] = useState<UnreadableDrive[]>([]);
  const [readingDrive, setReadingDrive] = useState<string | null>(null);
  const [driveNote, setDriveNote] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [selectedApps, setSelectedApps] = useState<string[]>([]);
  const [passphrase, setPassphrase] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [steps, setSteps] = useState<RestoreStep[]>([]);
  const [isComplete, setIsComplete] = useState(false);
  // Shared folders the restore went on without: shown, and setup waits for the owner to go on.
  const [foldersLeft, setFoldersLeft] = useState<ReturnType<typeof sharedFoldersNotRestored>>([]);
  // And how many people's Homes it went on without.
  const [homesLeft, setHomesLeft] = useState(0);
  // And the apps that are back with their AI off.
  const [aiOff, setAiOff] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [recovery, setRecovery] = useState<'resume' | 'finalize' | null>(null);
  const retainedSelection = useRef<SetupRestoreSelection | null>(null);
  // What the render shows of the two refs, set with them (React reads no ref during render).
  const [retainedChoice, setRetainedChoice] = useState<SetupRestoreSelection | null>(null);
  const [checking, setChecking] = useState(false);
  const hasCompleted = useRef(false);
  const operationId = useRef<string | null>(null);
  const [hasOperation, setHasOperation] = useState(false);
  const submitting = useRef(false);

  const checkRestoreStatus = async (id: string, attempts?: number) => {
    setError('');
    setChecking(true);
    try {
      const status = await waitForSetupRestoreStatus(id, { attempts });
      if (status.status === 'completed') {
        sessionStorage.removeItem('youeye-setup-restore-operation');
        setFoldersLeft(sharedFoldersNotRestored(status));
        setHomesLeft(homeFoldersNotRestored(status));
        setAiOff(appsWithAIOff(status));
        setIsComplete(true);
        setPassphrase('');
      } else {
        const selected = recoverableRestoreSelection(status, id);
        retainedSelection.current = selected;
        setRetainedChoice(selected);
        setRecovery(selected ? status.recovery as 'resume' | 'finalize' : null);
        if (selected) {
          setSelectedKey(JSON.stringify([selected.mediaId, selected.backupId]));
          setSelectedApps(selected.appIds);
          setRestoring(false);
        }
        setError(translationRef.current.recoveryText(selected ? 'canResume' : 'needsReconciliation'));
      }
    } catch (err) {
      setError(translationRef.current.translateInterface("m367bc30f5104"));
      setRecovery(null);
    } finally { setChecking(false); }
  };

  useEffect(() => {
    const pending = sessionStorage.getItem('youeye-setup-restore-operation');
    if (pending && /^[0-9a-f-]{36}$/.test(pending)) {
      operationId.current = pending;
      setHasOperation(true);
      setRestoring(true);
      void checkRestoreStatus(pending);
    }
    fetch('/api/setup/restore', { cache: 'no-store' })
      .then(response => response.ok ? response.json() : { recoveryPoints: [] })
      .then(body => {
        const points = Array.isArray(body.recoveryPoints) ? body.recoveryPoints as RecoveryPoint[] : [];
        setRecoveryPoints(points);
        setUnreadable(Array.isArray(body.unreadableDrives) ? body.unreadableDrives as UnreadableDrive[] : []);
        if (points[0] && !operationId.current) {
          setSelectedKey(JSON.stringify([points[0].mediaId, points[0].backupId]));
          setSelectedApps(points[0].apps);
        }
      })
      .catch(() => {});
  }, []);

  // Auto-advance on completion
  useEffect(() => {
    if (isComplete && !hasCompleted.current && foldersLeft.length === 0 && homesLeft === 0 && aiOff.length === 0) {
      const timer = setTimeout(() => {
        hasCompleted.current = true;
        onComplete();
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [isComplete, foldersLeft, homesLeft, aiOff, onComplete]);

  const choices = [...recoveryPoints];
  if (retainedChoice && !choices.some(point => point.mediaId === retainedChoice.mediaId && point.backupId === retainedChoice.backupId)) {
    choices.push({ ...retainedChoice, apps: retainedChoice.appIds, createdAt: '' });
  }
  const selectedPoint = choices.find(point => JSON.stringify([point.mediaId, point.backupId]) === selectedKey);
  const canStart = Boolean(selectedPoint && passphrase.trim().length >= 12);

  // Reads a drive's recovery points back from the drive with the key typed below, when the drive's list was lost or
  // lacks some of them.
  const readDrive = async (mediaId: string) => {
    setReadingDrive(mediaId);
    setError('');
    setDriveNote('');
    try {
      const csrfResponse = await fetch('/api/auth/csrf', { cache: 'no-store' });
      const csrfBody = await csrfResponse.json().catch(() => ({}));
      if (!csrfResponse.ok || typeof csrfBody.csrfToken !== 'string') throw new Error(listText('readFailed'));
      const response = await fetch('/api/setup/restore/drive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfBody.csrfToken },
        body: JSON.stringify({ mediaId, passphrase: passphrase.trim() }),
      });
      const body = await response.json().catch(() => ({})) as { recoveryPoints?: unknown; code?: string };
      if (!response.ok || !Array.isArray(body.recoveryPoints)) {
        throw new Error(body.code === 'wrong-key' ? listText('wrongKey') : body.code === 'busy' ? listText('busy') : listText('readFailed'));
      }
      const found = body.recoveryPoints as RecoveryPoint[];
      const points = [...recoveryPoints.filter(point => point.mediaId !== mediaId), ...found]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      setRecoveryPoints(points);
      setUnreadable(current => current.filter(drive => drive.mediaId !== mediaId));
      if (!selectedPoint && points[0] && !operationId.current) {
        setSelectedKey(JSON.stringify([points[0].mediaId, points[0].backupId]));
        setSelectedApps(points[0].apps);
      }
      if (found.length === 0) setDriveNote(listText('readDone', { count: 0 }));
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : listText('readFailed'));
    } finally {
      setReadingDrive(null);
    }
  };

  const handleStartRestore = async () => {
    if (submitting.current || (operationId.current !== null && recovery === null)) return;
    submitting.current = true;
    setRestoring(true);
    setError('');
    setSteps([]);
    setIsComplete(false);
    const resuming = recovery !== null;
    const selection = resuming ? retainedSelection.current : selectedPoint
      ? { mediaId: selectedPoint.mediaId, backupId: selectedPoint.backupId, appIds: selectedApps } : null;
    if (!selection || (resuming && !operationId.current)) {
      setRestoring(false);
      setError(recoveryText('needsReconciliation'));
      submitting.current = false;
      return;
    }
    let submitted = false;

    try {
      const csrfResponse = await fetch('/api/auth/csrf', { cache: 'no-store' });
      const csrfBody = await csrfResponse.json().catch(() => ({}));
      if (!csrfResponse.ok || typeof csrfBody.csrfToken !== 'string') throw new Error(translateInterface("ma40ce2df5560"));
      const id = resuming ? operationId.current! : operationId.current ?? randomBrowserUUID();
      operationId.current = id;
      setHasOperation(true);
      sessionStorage.setItem('youeye-setup-restore-operation', id);
      submitted = true;
      onStart();
      const res = await fetch('/api/setup/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfBody.csrfToken },
        body: JSON.stringify({
          operationId: id,
          action: resuming ? 'resume' : 'start',
          ...selection,
          passphrase: passphrase.trim(),
        }),
      });

      if (!res.ok) {
        // The operation identity remains retained even when admission rejects
        // or a response is lost. Only its status can authorize the next step.
        // A rejected admission may have no receipt. Observe once and retain
        // the identity for explicit reconciliation instead of polling a
        // nonexistent operation for the full restore window.
        await checkRestoreStatus(id, 1);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error(translateInterface("mfc992827aa0d"));

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6);
          if (data === '[DONE]') {
            continue;
          }
          try {
            const event = JSON.parse(data);
            if (event.stage && event.message) {
              setSteps(prev => {
                const existing = prev.find(s => s.stage === event.stage);
                const status: StepStatus =
                  event.status === 'completed' ? 'done' :
                  event.status === 'error' ? 'error' :
                  'running';
                if (existing) {
                  return prev.map(s =>
                    s.stage === event.stage
                      ? { ...s, message: event.message, status }
                      : s
                  );
                }
                return [...prev, { stage: event.stage, message: event.message, status }];
              });
            }
            if (event.complete) {
              // Durable terminal status below is authoritative.
            }
            if (event.error) {
              setError(event.error);
            }
          } catch {
            // Ignore malformed lines
          }
        }
      }
      await checkRestoreStatus(id);
    } catch (err) {
      if (submitted && operationId.current) await checkRestoreStatus(operationId.current);
      else {
        setError(translateInterface("mb8476ceedfdd"));
        setRecovery(resuming ? recovery : null);
        setRestoring(false);
      }
    } finally {
      submitting.current = false;
    }
  };

  // Input form (before restore starts)
  if (!restoring) {
    return (
      <div>
        <FirstRunHeader
          title={translateInterface("mbbeffac3e6f3")}
          lead={recovery ? recoveryText('boundSelection') : translateInterface("mc3b19020e587")}
        />

        <div className="first-run-body">
          <div className="first-run-field">
            <Label htmlFor="recoveryPoint">{translateInterface("mf62ce57b485b")}</Label>
            <select
              id="recoveryPoint"
              value={selectedKey}
              disabled={recovery !== null || checking}
              onChange={(event) => {
                const point = choices.find(item => JSON.stringify([item.mediaId, item.backupId]) === event.target.value);
                setSelectedKey(event.target.value);
                setSelectedApps(point?.apps ?? []);
              }}
              className="flex w-full rounded-md border bg-background px-3 py-2 text-base disabled:opacity-60"
            >
              {choices.length === 0 && <option value="">{translateInterface("m79c8a214bc8e")}</option>}
              {choices.map(point => <option key={JSON.stringify([point.mediaId, point.backupId])} value={JSON.stringify([point.mediaId, point.backupId])}>{point.createdAt ? new Date(point.createdAt).toLocaleString(locale) : point.backupId}{point.driveName ? ` — ${point.driveName}` : ''}{point.foundOnDrive ? ` (${listText('foundShort')})` : ''}</option>)}
            </select>
            <p className="first-run-hint">{translateInterface("m95e51ec4b042")}</p>
          </div>

          {selectedPoint && selectedPoint.apps.length > 0 && <fieldset>
            <legend className="mb-2 text-sm font-medium">{translateInterface("m98e33b0f3104")}</legend>
            <div className="first-run-group px-4">
              {selectedPoint.apps.map(appId => <label key={appId} className="first-run-check-row text-sm">
                <input type="checkbox" checked={selectedApps.includes(appId)} disabled={recovery !== null || checking} onChange={event => setSelectedApps(current => event.target.checked ? [...current, appId] : current.filter(item => item !== appId))} />
                <span className="font-mono">{appId}</span>
              </label>)}
            </div>
          </fieldset>}

          <div className="first-run-field">
            <Label htmlFor="passphrase">{translateInterface("m69b9692f78a4")}</Label>
            <div className="relative">
              <Lock aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="passphrase"
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                autoComplete="off"
                className="pl-10"
              />
            </div>
          </div>

          {recovery === null && unreadable.map(drive => (
            <div key={drive.mediaId} className="first-run-box space-y-3 p-4 text-sm">
              <p>{listText('unreadable', { drive: drive.driveName })}</p>
              <Button variant="outline" className="gap-2" onClick={() => void readDrive(drive.mediaId)}
                disabled={readingDrive !== null || checking || passphrase.trim().length < 12}>
                {readingDrive === drive.mediaId && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
                {readingDrive === drive.mediaId ? listText('reading') : listText('readDrive')}
              </Button>
            </div>
          ))}

          {driveNote && <p role="status" className="first-run-note">{driveNote}</p>}
          {error && <p role="alert" className="first-run-note" data-tone="danger">{error}</p>}
        </div>

        <FirstRunActions>
          <Button variant="ghost" className="first-run-back gap-2" onClick={onBack} disabled={hasOperation}>
            <ArrowLeft className="h-4 w-4" />
            {translateInterface("m76900f1bfd16")}</Button>
          <Button className="first-run-primary" onClick={handleStartRestore} disabled={!canStart || checking}>
            {recovery ? recoveryText(recovery === 'finalize' ? 'finish' : 'resume') : translateInterface("me91ee8913c7c")}</Button>
        </FirstRunActions>
      </div>
    );
  }

  // Progress display (during/after restore). The restore reports its stages as it reaches them, so there is no total
  // to measure against: the list shows each reported stage and its state, without a percentage.
  return (
    <div>
      <FirstRunHeader title={translateInterface("m1e5b2cdade84")} />

      <div className="first-run-body">
        <div className="flex items-start gap-3" role="status" aria-live="polite">
          {isComplete ? (
            <CheckCircle2 aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          ) : error ? (
            <XCircle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
          ) : (
            <Loader2 aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
          )}
          {isComplete ? (
            <p className="font-medium text-foreground">{translateInterface("m615e618f33d1")}</p>
          ) : error ? (
            <p className="text-destructive">{error}</p>
          ) : (
            <p className="text-muted-foreground">{steps.at(-1)?.message || translateInterface("m01bee24a83ff")}</p>
          )}
        </div>

        {/* Step list */}
        {steps.length > 0 && (
          <ol className="first-run-group text-sm">
            {steps.map((s) => (
              <li key={s.stage} className="flex items-center gap-3 px-4 py-3">
                {s.status === 'done' ? (
                  <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" />
                ) : s.status === 'error' ? (
                  <XCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-destructive" />
                ) : (
                  <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
                )}
                <span className={s.status === 'error' ? 'text-destructive' : 'text-foreground'}>
                  {s.message}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>

      {isComplete && (foldersLeft.length > 0 || homesLeft > 0 || aiOff.length > 0) && (
        <>
          <div className="first-run-body mt-5 text-sm">
            {foldersLeft.length > 0 && <div className="first-run-box space-y-3 p-4">
              <p className="font-medium">{recoveryText('sharedFoldersNotRestored')}</p>
              <ul className="space-y-1">
                {foldersLeft.map(entry => (
                  <li key={entry.group}>
                    <span className="font-medium">{entry.group}</span>
                    {' '}<span className="text-muted-foreground">{recoveryText(`sharedFolderReason.${entry.reason}`)}</span>
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground">{recoveryText('sharedFoldersLater')}</p>
            </div>}
            {homesLeft > 0 && <div className={`first-run-box space-y-3 p-4${foldersLeft.length > 0 ? ' mt-3' : ''}`}>
              <p className="font-medium">{recoveryText('homeFoldersNotRestored', { count: homesLeft })}</p>
              <p className="text-muted-foreground">{recoveryText('homeFoldersLater')}</p>
            </div>}
            {aiOff.length > 0 && <div className={`first-run-box space-y-3 p-4${foldersLeft.length > 0 || homesLeft > 0 ? ' mt-3' : ''}`}>
              <p className="font-medium">{recoveryText('appsWithAIOff', { count: aiOff.length })}</p>
              <ul className="space-y-1">{aiOff.map(id => <li key={id}>{id}</li>)}</ul>
              <p className="text-muted-foreground">{recoveryText('appsWithAIOffLater')}</p>
            </div>}
          </div>
          <FirstRunActions>
            <Button className="first-run-primary" onClick={() => { if (!hasCompleted.current) { hasCompleted.current = true; onComplete(); } }}>
              {recoveryText('continue')}
            </Button>
          </FirstRunActions>
        </>
      )}

      {/* Error retry */}
      {error && (
        <FirstRunActions>
          <Button
            onClick={() => {
              if (operationId.current && !checking) void checkRestoreStatus(operationId.current);
            }}
            disabled={checking}
            className="first-run-primary gap-2"
          >
            <RotateCw className="h-4 w-4" />
            {translateInterface("m113bb90da3d4")}
          </Button>
        </FirstRunActions>
      )}
    </div>
  );
}
