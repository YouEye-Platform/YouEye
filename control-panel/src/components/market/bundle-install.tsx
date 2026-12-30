'use client';

import { IncompleteData } from './incomplete-data';
import { KeptDataReasonText } from './kept-data-reason';
import type { KeptDataReason } from '@/lib/admission/retained-answer';
import { needsPublisherConsent } from '@/lib/market/kept-entry';
import type { MissingAppData } from '@/lib/market/missing-data';
import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useCallback, useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { authenticatedFetch } from '@/lib/api-client';
import { HouseholdFolderLines, useFolderRefusals } from '@/components/market/household-folder-lines';
import type { BundleMemberFolders } from '@/lib/market/household-folders';
import type { MarketApp, MarketBundle } from '@/lib/market/types';
import { bundleInstalledMembers, bundleProblems, type BundleProblem } from '@/components/market/bundle-outcome';
import { PinToDrawer } from '@/components/market/pin-to-drawer';
import { displayAppVersion } from '@/lib/version';

/** How a bundle's install ended: `problems` lists what it left undone (empty when it is all done or it never ran). */
export interface BundleResult {
  bundleId: string;
  failed: boolean;
  message: string;
  problems: BundleProblem[];
  /** The members this install installed (the dashboard puts them in the bundle's folder); empty when none. */
  installed: string[];
}

/**
 * What a bundle asks before it installs, as the single install's dialog does: the household folders its members would
 * see (`folders`; null when that could not be read, and then nothing is installed), and per member with data kept from
 * an earlier install the adoption question (`members`).
 */
export interface BundleAdoptionQuestion {
  bundleId: string;
  sourceId?: string;
  adopt: string[];
  folders: BundleMemberFolders[] | null;
  members: { id: string; name: string; version?: string; native?: boolean; canAdopt: boolean; missingData?: MissingAppData;
    /** Why its data can't be taken back now. */
    reason?: KeptDataReason;
    /** Its version came from an address or a file, whose publisher a bundle doesn't ask about: it is installed on its own first. */
    onItsOwn?: boolean }[];
}

/**
 * Installing a bundle from the Market (its home and an app's page): POST `/api/market/bundles/<id>/install` and read
 * its progress stream, showing the latest message. A bundle whose members see household folders shows them first, and
 * a member removed with its data kept asks the single install's adoption question (both `bundleAdoption`); the bundle
 * installs once that is answered. `onFinished` runs when the
 * stream ends, failed or not, so the page reads the apps' state again; `bundleResult` says how it ended, with what
 * it left undone (`problems`: a member, a connection, a connection whose setup failed) kept beside the bundle until
 * the next install, never replaced by "Done — wired and ready."
 */
export function useBundleInstall(onFinished: () => Promise<unknown> | void) {
  const translateInterface = useInterfaceTranslations("interface");
  const [installingBundle, setInstallingBundle] = useState<string | null>(null);
  const [bundleMsg, setBundleMsg] = useState<string>('');
  const [bundleAdoption, setBundleAdoption] = useState<BundleAdoptionQuestion | null>(null);
  // How the last install ended, kept after its progress is gone (an app's page leaves a failure on screen).
  const [bundleResult, setBundleResult] = useState<BundleResult | null>(null);

  // Install and wire a bundle: POST and read the progress stream, showing the latest message.
  const handleInstallBundle = useCallback(async (bundleId: string, sourceId?: string, adoptRetainedData: string[] = []) => {
    setBundleAdoption(null);
    setBundleResult(null);
    setInstallingBundle(bundleId);
    setBundleMsg(translateInterface("m530bcc355f0a"));
    try {
      const query = sourceId ? `?source=${encodeURIComponent(sourceId)}` : '';
      const res = await authenticatedFetch(`/api/market/bundles/${encodeURIComponent(bundleId)}/install${query}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adoptRetainedData }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let failed = false;
      let problems: BundleProblem[] = [];
      let installed: string[] = [];
      let message = translateInterface("m530bcc355f0a");
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const part of parts) {
          const line = part.replace(/^data: /, '').trim();
          if (!line) continue;
          let evt: { status?: string; message?: string; detail?: unknown };
          try {
            evt = JSON.parse(line);
          } catch {
            continue; // a partial frame
          }
          if (evt.status === 'error') failed = true;
          // The stream's last event ("done", "done with failures") carries the result, not words to show: what it
          // left undone is listed under the bundle.
          if (evt.message === 'done' || evt.message === 'done with failures') {
            if (evt.detail) problems = bundleProblems(evt.detail);
            installed = bundleInstalledMembers(evt.detail);
            continue;
          }
          if (evt.message) message = evt.message;
          else if (evt.status === 'error') message = translateInterface("m33b4717bdc2f");
          setBundleMsg(message);
        }
      }
      // What it left undone says so; another failure keeps its own words; only a clean finish says it is done.
      if (problems.length > 0) {
        failed = true;
        message = translateInterface("md5afe78ac488");
      } else if (!failed) {
        message = translateInterface("m256c43047177");
      }
      setBundleMsg(message);
      setBundleResult({ bundleId, failed, message, problems, installed });
      await onFinished();
    } catch (err) {
      const message = `${translateInterface("m33b4717bdc2f")}: ${err instanceof Error ? err.message : String(err)}`;
      setBundleMsg(message);
      setBundleResult({ bundleId, failed: true, message, problems: [], installed: [] });
    } finally {
      setTimeout(() => setInstallingBundle(null), 2500);
    }
  }, [onFinished, translateInterface]);

  // Before a bundle installs: the household folders its members would see, and the single install's adoption question
  // for a member removed with its data kept.
  const startBundleInstall = useCallback(async (bundle: MarketBundle, memberApps: MarketApp[]) => {
    setInstallingBundle(bundle.id);
    setBundleMsg('');
    setBundleResult(null);
    const foldersRead = readBundleFolders(bundle);
    const query = bundle.sourceId ? `?source=${encodeURIComponent(bundle.sourceId)}` : '';
    const retained = await Promise.all(bundle.members.map(async (id) => {
      try {
        const response = await fetch(`/api/market/app/${encodeURIComponent(id)}/retained${query}`);
        if (!response.ok) return { id, retained: true, canAdopt: false };
        const data = await response.json();
        const onItsOwn = data.canAdopt === true && !!data.app && needsPublisherConsent(data.app);
        return { id, retained: data.retained === true, canAdopt: data.canAdopt === true && !onItsOwn, missingData: data.missingData,
          version: data.version as string | undefined, reason: data.reason as KeptDataReason | undefined, onItsOwn };
      } catch {
        return { id, retained: true, canAdopt: false };
      }
    }));
    const members = retained.filter((member) => member.retained).map((member) => ({ ...member,
      name: memberApps.find((app) => app.id === member.id)?.name ?? member.id,
      native: memberApps.find((app) => app.id === member.id)?.integration === 'native' }));
    const folders = await foldersRead;
    if (members.length === 0 && folders?.length === 0) return handleInstallBundle(bundle.id, bundle.sourceId);
    setInstallingBundle(null);
    setBundleAdoption({ bundleId: bundle.id, sourceId: bundle.sourceId, adopt: [], folders, members });
  }, [handleInstallBundle]);

  return { installingBundle, bundleMsg, bundleResult, bundleAdoption, setBundleAdoption, startBundleInstall, handleInstallBundle };
}

/** What the members a bundle would install see of the household folders, or null when it could not be read. */
async function readBundleFolders(bundle: MarketBundle): Promise<BundleMemberFolders[] | null> {
  try {
    const query = bundle.sourceId ? `?source=${encodeURIComponent(bundle.sourceId)}` : '';
    const response = await fetch(`/api/market/bundles/${encodeURIComponent(bundle.id)}/folders${query}`);
    const data = response.ok ? await response.json() : null;
    return Array.isArray(data?.apps) ? data.apps : null;
  } catch {
    return null;
  }
}

/** What a bundle asks before it installs (`useBundleInstall().bundleAdoption`), with Install and Cancel. */
export function BundleAdoption({ adoption, onChange, onInstall, onCancel }: {
  adoption: BundleAdoptionQuestion;
  onChange: (next: BundleAdoptionQuestion) => void;
  onInstall: () => void;
  onCancel: () => void;
}) {
  const translateInterface = useInterfaceTranslations("interface");
  const marketStore = useInterfaceTranslations("marketStore");
  const common = useInterfaceTranslations("common");
  const household = useInterfaceTranslations("householdFolders");
  const folderRefusals = useFolderRefusals();
  const foldersStop = adoption.folders === null || adoption.folders.some((entry) => entry.problems.length > 0);
  return (
    <Alert className="basis-full">
      {adoption.folders?.length !== 0 && <>
        <AlertTitle>{household("title")}</AlertTitle>
        <AlertDescription className="mb-3 space-y-1">
          {adoption.folders === null ? <p role="alert" className="text-destructive">{household("bundleUnread")}</p>
            : adoption.folders.map((entry) => entry.problems.length > 0 ? (
              <p key={entry.appId} role="alert" className="text-destructive [overflow-wrap:anywhere]">
                {household("refused", { app: entry.name, reason: folderRefusals(entry.refusals) })}</p>
            ) : (
              <HouseholdFolderLines key={entry.appId} app={entry.name} view={entry.view} internet={entry.internet} tense="install"
                className="space-y-1" />
            ))}
        </AlertDescription>
      </>}
      {adoption.members.length > 0 && <AlertTitle>{translateInterface("m9d7821eaa7d7")}</AlertTitle>}
      <AlertDescription className="space-y-3">
        {adoption.members.map((member) => (
          <div key={member.id}>
            <p className="font-medium text-foreground">{member.name}</p>
            {member.missingData ? <IncompleteData missing={member.missingData} />
              : member.reason ? <KeptDataReasonText reason={member.reason} app={member.name} native={!!member.native} />
              : member.onItsOwn ? <p>{marketStore("keptData.onItsOwn", { app: member.name })}</p> : <>
              <p>{translateInterface("m502211a79754", { version: member.version ? displayAppVersion(member.version, !!member.native) : translateInterface("ma191bf55dd89") })}</p>
              {member.canAdopt ? (
                <label className="mt-2 flex items-center gap-2">
                  <input type="checkbox" checked={adoption.adopt.includes(member.id)}
                    onChange={(event) => onChange({ ...adoption, adopt: event.target.checked
                      ? [...adoption.adopt, member.id]
                      : adoption.adopt.filter((id) => id !== member.id) })} />
                  {translateInterface("mc6c504da789d")}</label>
              ) : <p className="mt-2">{translateInterface("mb6d7676c3f6f")}</p>}
            </>}
          </div>
        ))}
        <div className="flex gap-2">
          <Button className="rounded-full"
            disabled={foldersStop || adoption.members.some((member) => !member.canAdopt || !adoption.adopt.includes(member.id))}
            onClick={onInstall}>
            <Download />{translateInterface("me860b43c8a66")}
          </Button>
          <Button variant="outline" className="rounded-full" onClick={onCancel}>{common("cancel")}</Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

/**
 * What a bundle's install left undone (`bundleResult.problems`), under the bundle: each member that failed, each
 * connection that could not be made, and each connection whose setup failed, with its reason and where to try again.
 */
export function BundleProblems({ problems, appName }: { problems: BundleProblem[]; appName: (id: string) => string }) {
  const translateInterface = useInterfaceTranslations("interface");
  return (
    <Alert variant="destructive" className="basis-full" role="status">
      <AlertTitle>{translateInterface("md5afe78ac488")}</AlertTitle>
      <AlertDescription>
        <ul className="space-y-2">
          {problems.map((problem, index) => (
            <li key={index} className="[overflow-wrap:anywhere]">
              {problem.kind === "member"
                ? translateInterface("mb86b1d2cc7fc", { app: appName(problem.app), error: problem.error })
                : problem.kind === "setup-failed"
                ? <>
                    {problem.reason
                      ? translateInterface("md8a9501945c8", { from: appName(problem.from), to: appName(problem.to), reason: problem.reason })
                      : translateInterface("m504894c7fa38", { from: appName(problem.from), to: appName(problem.to) })}
                    <span className="block text-muted-foreground">{translateInterface("m354f56c0e57a", { from: appName(problem.from) })}</span>
                  </>
                : translateInterface("mf48e11a365e5", { from: appName(problem.from), to: appName(problem.to) })}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/**
 * Once a bundle's install is done: "Pin folder to drawer", for the folder its apps arrived in, when this install
 * installed at least one member with a page to open (`memberApps`: the bundle's apps as the Market lists them).
 */
export function BundlePinToDrawer({ result, memberApps }: { result: BundleResult; memberApps: Pick<MarketApp, 'id' | 'noWebAddress'>[] }) {
  const opensAPage = result.installed.some((id) => !memberApps.find((app) => app.id === id)?.noWebAddress);
  if (!opensAPage) return null;
  return <PinToDrawer target={{ bundleId: result.bundleId }} />;
}
