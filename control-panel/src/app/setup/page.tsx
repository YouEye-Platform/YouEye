'use client';
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  type SiteNameStyle,
  DEFAULT_STYLE,
  TLD_OPTIONS,
} from '@/lib/wordart-presets';

import { locales } from '@/i18n/config';
import SetupReadiness from '@/components/setup/SetupReadiness';
import SetupChoice from '@/components/setup/SetupChoice';
import SetupRestore from '@/components/setup/SetupRestore';
import SetupServerName, { type TlsChoice } from '@/components/setup/SetupServerName';
import { designSchema } from '@youeye/branding';
import { TitleStudio, initialDesign, renameDesign, starterDesign } from '@youeye/branding/studio';
import { Brand } from '@youeye/branding/brand';
import SetupNamesVerification from '@/components/setup/SetupNamesVerification';
import SetupNamesStatus from '@/components/setup/SetupNamesStatus';
import SetupProvisioning from '@/components/setup/SetupProvisioning';
import SetupAppPicker from '@/components/setup/SetupAppPicker';
import { useSetupAppPicks, ConfirmPicksError } from '@/components/setup/use-setup-app-picks';
import { afterSetupCompletes, continueTarget, pickedNames, reloadAfterSetup } from '@/lib/setup/app-picks-view';
import SetupTls from '@/components/setup/SetupTls';
import SetupDnsExplainer from '@/components/setup/SetupDnsExplainer';
import { type IconConfig, DEFAULT_ICON_CONFIG } from '@/lib/icon-config';
import { followSetupProgress, readSetupProgress, SetupProgressError } from '@/lib/setup/progress.mjs';
import { useLatestRef } from "@/lib/use-latest-ref";
import { setupStartingTitle } from '@/lib/setup/starter-title';
import { Button } from '@/components/ui/button';
import {
  FirstRunActions, FirstRunFrame, FirstRunHeader, FirstRunLoading, RESTORE_JOURNEY, SETUP_JOURNEY, type FirstRunStep,
} from '@/components/first-run/first-run';

// ─── Types ────────────────────────────────────────────────────

interface SetupConfig {
  site_name: string;
  domain: string;
  subdomains: Record<string, string>;
  setup_completed: boolean;
  tls_choice?: TlsChoice;
  extra?: { tls_choice?: TlsChoice };
}

type StepStatus = 'pending' | 'running' | 'done' | 'error';

interface SetupStep {
  id: string;
  label: string;
  status: StepStatus;
  message?: string;
}

const SETUP_COMPLETE_PATH = '/setup-complete';
const SETUP_RESTART_SETTLE_MS = 2_500;
const SETUP_READY_POLL_MS = 1_000;
const SETUP_READY_MIN_WAIT_MS = 8_000;
const SETUP_READY_TIMEOUT_MS = 45_000;
/** Following a run another page started: it may still wait for the YouEye Names certificate (up to 10 minutes). */
const SETUP_FOLLOW_TIMEOUT_MS = 20 * 60_000;

function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Order: -3=automatic readiness, -2=the browser's language (picked by itself, no screen), -1=new/restore, 0=address (name/TLS), 3=YouEye Names human
// check (the Names job starts right after it), 1=title, 2=confirm, 4=provisioning, 5=tls (upload only),
// 6=dns. The title comes after the check so the certificate is issued while the owner designs it.
type WizardStep = -3 | -2 | -1 | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 'restore';

// Where each wizard step sits in the owner's journey (the step indicator): the readiness check belongs to the start,
// the YouEye Names check to the address, and the certificate upload to setting up.
const JOURNEY_STEP: Record<WizardStep, FirstRunStep> = {
  [-2]: 'start', [-3]: 'start', [-1]: 'start', restore: 'restore', 0: 'address', 3: 'address', 1: 'title',
  2: 'review', 4: 'setUp', 5: 'setUp', 6: 'connect',
};

// ─── Main Component ──────────────────────────────────────────

export default function SetupPage() {
  const translateInterface = useInterfaceTranslations("interface");
  const interfaceTranslationRef = useLatestRef(translateInterface);

  const t = useTranslations('setup');
  const firstRunText = useTranslations('firstRun');
  const starterText = useTranslations('starterApps');
  const locale = useLocale();
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>(-2);
  const [loading, setLoading] = useState(true);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => { const heading = contentRef.current?.querySelector('h1'); if (heading) { heading.tabIndex = -1; heading.focus(); } }, [step, loading]);
  const [configError, setConfigError] = useState(false);
  const [languageChecked, setLanguageChecked] = useState(false);

  // Step 0: Server name
  const [siteName, setSiteName] = useState('YouEye');
  const [domainSlug, setDomainSlug] = useState('');
  // Not `.local`: that is mDNS, and youeye.local is the box's setup address.
  const [tld, setTld] = useState('.home');
  const [subdomains, setSubdomains] = useState({
    control: 'control',
    identity: 'id',
    dns: 'dns',
  });
  const [identityName, setIdentityName] = useState('');
  const [customTld, setCustomTld] = useState('');
  const [tlsChoice, setTlsChoice] = useState<TlsChoice>('youeye-names');
  const [acmeCertIssued, setAcmeCertIssued] = useState(false);
  const [yenName, setYenName] = useState('');
  const [yenFqdn, setYenFqdn] = useState('');
  const [yenTermsVersion, setYenTermsVersion] = useState('');
  const [yenCtAccepted, setYenCtAccepted] = useState(false);
  const [yenVerifiedSetup,setYenVerifiedSetup]=useState(false);
  const [yenReusing, setYenReusing] = useState(false);
  // The name is claimed (the Names job started): locked until released on the address step.
  const [yenLeaseHeld, setYenLeaseHeld] = useState(false);
  const [namesClaiming, setNamesClaiming] = useState(false);
  const [namesClaimError, setNamesClaimError] = useState('');
  const [byoDomain, setByoDomain] = useState('');
  const [byoProviderToken, setByoProviderToken] = useState('');

  // Step 1: WordArt
  const [brandingRevision, setBrandingRevision] = useState<string | null>(null);
  const [titleDesign, setTitleDesign] = useState(() => initialDesign('YouEye'));
  const starterApplied = useRef(false);
  const nameStyle: SiteNameStyle = useMemo(() => ({ ...DEFAULT_STYLE, mytitle: renameDesign(titleDesign, siteName) }), [titleDesign, siteName]);

  // Step 2: Icon
  const iconConfig: IconConfig = DEFAULT_ICON_CONFIG;

  // Step 4: Provisioning
  const [setupSteps, setSetupSteps] = useState<SetupStep[]>([]);
  const [setupComplete, setSetupComplete] = useState(false);
  const [setupError, setSetupError] = useState('');
  const [setupRestarting, setSetupRestarting] = useState(false);
  const [setupChecking, setSetupChecking] = useState(false);
  const [setupStatusOnlyRetry, setSetupStatusOnlyRetry] = useState(false);
  // The picker's end of the step: the Control Panel answers again ("Your server is ready." and Continue).
  const [serverReady, setServerReady] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [continueError, setContinueError] = useState('');
  // Setup finished earlier and the picks were never passed on: this screen reopens ready, with no setup run.
  const resumeReadyPicker = useRef(false);
  // Whether this page started (or followed) the setup run; set by the reload above too.
  const provisioningStarted = useRef(false);

  const setupStepsFor = useCallback((choice: TlsChoice): SetupStep[] => [
    { id: 'config', label: t('savingConfig'), status: 'pending' },
    { id: 'caddy', label: t('settingUpProxy'), status: 'pending' },
    ...(choice === 'youeye-names' ? [{ id: 'names', label: t('securingAddress'), status: 'pending' as const }] : []),
    { id: 'dns', label: t('configuringDns'), status: 'pending' },
    { id: 'ai', label: t('configuringAi'), status: 'pending' },
    { id: 'sso_control', label: t('configuringSsoControl'), status: 'pending' },
    { id: 'sso_ui', label: t('enablingSsoUi'), status: 'pending' },
    { id: 'finalize', label: t('finalizingSetup'), status: 'pending' },
  ], [t]);
  const setupRequestInFlight = useRef(false);

  // Selected language
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>(null);

  // Transition state
  const [transitioning, setTransitioning] = useState(false);
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');

  // Check if language was already selected via cookie
  useEffect(() => {
    const hasLanguageCookie = document.cookie.split(';').some(c => c.trim().startsWith('ye-setup-language='));
    if (hasLanguageCookie) {
      const match = document.cookie.match(/ye-setup-language=(\w+)/);
      if (match) setSelectedLanguage(match[1]);
      setStep(-3);
    }
    setLanguageChecked(true);
  }, []);

  /**
   * Provisioning interrupted by a restart (steps recorded, none failed) reopens
   * at provisioning with the saved choices; it re-runs only unfinished steps.
   * A run still executing (the browser was closed mid-run) is followed through
   * its status instead of submitted again.
   * After a failure the wizard starts over so the owner can change choices.
   */
  async function detectInterruptedProvisioning(config: SetupConfig) {
    const choice = config.tls_choice || config.extra?.tls_choice;
    if (!config.domain || !choice) return;
    const response = await fetch('/api/setup/status', { cache: 'no-store' }).catch(() => null);
    if (!response?.ok) return;
    const progress = await response.json().catch(() => null) as { state?: string; steps?: Record<string, string>; running?: boolean } | null;
    const steps = progress?.steps ?? {};
    const running = progress?.state === 'pending' && progress.running === true;
    if (!running) {
      if (progress?.state !== 'pending' || steps.config !== 'done' || Object.values(steps).includes('error')) return;
      // A provider token is needed again unless its step already finished.
      if (choice === 'byo-provider' && steps.caddy !== 'done') return;
    }
    followRunningSetup.current = running;
    setTlsChoice(choice);
    if (choice === 'youeye-names') {
      setYenName(config.domain.split('.')[0]);
      setYenFqdn(config.domain);
      setYenLeaseHeld(true);
    } else if (choice === 'byo-provider') {
      setByoDomain(config.domain);
    }
    resumeProvisioning.current = true;
  }

  async function checkSetupStatus() {
    try {
      const [res, appearance] = await Promise.all([fetch('/api/setup/config', { cache: 'no-store' }), fetch('/api/setup/branding', { cache: 'no-store' })]);
      if (!res.ok) throw new Error(translateInterface("m46a341535604"));
      // After setup the branding is not served here any more (the reload of the ready picker): only the config counts.
      const finished = !appearance.ok && Boolean((await res.clone().json().catch(() => null) as SetupConfig | null)?.setup_completed);
      if (!appearance.ok && !finished) throw new Error(translateInterface("ma5bec319c728"));
      const saved = appearance.ok ? await appearance.json() : {};
      const design = designSchema.safeParse(saved.site_name_style?.mytitle);
      if (saved.site_name_style?.mytitle !== undefined && !design.success) throw new Error(translateInterface("m6e8198402ff4"));
      setBrandingRevision(saved.site_name_style?.mytitleRevision ?? null);
      setConfigError(false);
      if (res.ok) {
        const config: SetupConfig = await res.json();
        if (config.setup_completed) {
          const kept = await fetch('/api/setup/app-picks?list=0', { cache: 'no-store' })
            .then((response) => response.ok ? response.json() : null).catch(() => null);
          if (reloadAfterSetup(kept) === 'setup-complete') {
            router.replace(SETUP_COMPLETE_PATH);
            return;
          }
          const choice = config.tls_choice || config.extra?.tls_choice || 'selfsigned';
          resumeReadyPicker.current = true;
          provisioningStarted.current = true;
          setTlsChoice(choice);
          setSetupSteps(setupStepsFor(choice).map((item) => ({ ...item, status: 'done' })));
          setSetupComplete(true);
          setServerReady(true);
          setStep(4);
          setLoading(false);
          return;
        }
        // A saved design or name, else a new random title and its first icon, once (a retry keeps what was typed).
        const start = setupStartingTitle(
          { saved: design.success ? design.data : null, configName: config.site_name, starterApplied: starterApplied.current },
          starterDesign,
        );
        if (start.design) setTitleDesign(start.design);
        if (start.siteName !== undefined) setSiteName(start.siteName);
        starterApplied.current = true;
        if (config.domain) {
          const lastDot = config.domain.lastIndexOf('.');
          if (lastDot > 0) {
            const slug = config.domain.slice(0, lastDot);
            const tldPart = '.' + config.domain.slice(lastDot + 1);
            setDomainSlug(slug);
            // Check if this TLD is one of the standard options
            if (TLD_OPTIONS.some(opt => opt.value === tldPart)) {
              setTld(tldPart);
            } else {
              // Custom TLD — set the sentinel and populate customTld
              setTld('__custom__');
              setCustomTld(config.domain.slice(lastDot + 1));
            }
          }
        }
        if (config.subdomains) {
          setSubdomains(prev => ({ ...prev, ...config.subdomains }));
        }
        await detectInterruptedProvisioning(config);
      }
    } catch {
      setConfigError(true);
    }
    setLoading(false);
  }

  useEffect(() => {
    if (languageChecked) checkSetupStatus();
  }, [languageChecked]);

  const navigationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (navigationTimer.current) clearTimeout(navigationTimer.current); }, []);

  // Step navigation with animation
  const goToStep = useCallback((nextStep: WizardStep, dir: 'forward' | 'back' = 'forward') => {
    if (navigationTimer.current) clearTimeout(navigationTimer.current);
    setDirection(dir);
    setTransitioning(true);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    navigationTimer.current = setTimeout(() => {
      setStep(nextStep);
      setTransitioning(false);
      navigationTimer.current = null;
    }, reduced ? 0 : 200);
  }, []);

  const resumeProvisioning = useRef(false);
  const followRunningSetup = useRef(false);
  const handleReady = useCallback(() => goToStep(resumeProvisioning.current ? 4 : -1), [goToStep]);

  // Language selection
  const handleLanguageSelect = useCallback(async (code: string) => {
    setSelectedLanguage(code);
    try {
      const response = await fetch('/api/setup/language', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: code }),
      });
      // Reload only when the cookie was set; otherwise carry on in the current language (no reload loop).
      if (response.ok) window.location.reload();
      else goToStep(-3);
    } catch {
      goToStep(-3);
    }
  }, [goToStep]);

  // No language screen: setup takes the browser's first supported language and saves it like the
  // old picker did (a cookie for this setup, then youeye.yaml); Settings changes it later.
  const autoLanguage = useRef(false);
  useEffect(() => {
    if (!languageChecked || step !== -2 || autoLanguage.current) return;
    autoLanguage.current = true;
    const wanted = (navigator.languages?.length ? navigator.languages : [navigator.language]).map((code) => code.toLowerCase());
    const pick = wanted.map((code) => locales.find((l) => l.toLowerCase() === code) ?? locales.find((l) => l.toLowerCase() === code.split('-')[0]))
      .find(Boolean) ?? 'en';
    void handleLanguageSelect(pick);
  }, [languageChecked, step, handleLanguageSelect]);

  // Full domain string — resolve custom TLD sentinel
  const effectiveTld = tld === '__custom__' ? (customTld.startsWith('.') ? customTld : `.${customTld}`) : tld;
  const domain = tlsChoice === 'youeye-names' && yenName
    ? yenFqdn
    : tlsChoice === 'byo-provider'
      ? byoDomain.trim().replace(/^https?:\/\//, '').split('/')[0].replace(/\.+$/, '').toLowerCase()
      : `${domainSlug}${effectiveTld}`;

  // The apps picked on "Setting up your home" (kept by the page, saved as they change, passed on by Continue).
  const appPicks = useSetupAppPicks(step === 4);
  const { confirm: confirmPicks, retryList: retryPickerList } = appPicks;
  const pickedAppNames = pickedNames(appPicks.list, appPicks.picks);
  const pickedLine = pickedAppNames.length > 0
    ? starterText('picked', { count: pickedAppNames.length, names: new Intl.ListFormat(locale, { type: 'conjunction' }).format(pickedAppNames) })
    : appPicks.list.state !== 'ready' ? undefined
      : setupComplete && serverReady ? starterText('nothingPicked') : starterText('nothingPickedYet');

  const waitForControlPanelReady = useCallback(async () => {
    const startedAt = Date.now();
    let sawRestartWindow = false;
    let consecutiveOk = 0;

    await delay(SETUP_RESTART_SETTLE_MS);

    while (Date.now() - startedAt < SETUP_READY_TIMEOUT_MS) {
      try {
        const res = await fetch(`/api/ping?setup-complete-ready=${Date.now()}`, {
          cache: 'no-store',
        });
        if (res.ok) {
          consecutiveOk += 1;
          if (
            consecutiveOk >= 2 &&
            (sawRestartWindow || Date.now() - startedAt >= SETUP_READY_MIN_WAIT_MS)
          ) {
            return;
          }
        } else {
          sawRestartWindow = true;
          consecutiveOk = 0;
        }
      } catch {
        sawRestartWindow = true;
        consecutiveOk = 0;
      }

      await delay(SETUP_READY_POLL_MS);
    }
    throw new Error(interfaceTranslationRef.current("mc71c1a0619bb"));
  }, [interfaceTranslationRef]);

  // After provisioning completes:
  // - LE/self-signed/YouEye Names: wait for CP's SSO restart, then show DNS explainer
  // - Upload: show upload flow in step 5
  // The screen stays either way: the owner may still be picking apps, and Continue moves on (handleContinue).
  const handleProvisioningComplete = useCallback(() => {
    setSetupError('');
    if (resumeReadyPicker.current || afterSetupCompletes(tlsChoice) === 'show-continue') {
      setServerReady(true);
    } else {
      setSetupRestarting(true);
      void waitForControlPanelReady().then(() => {
        setSetupRestarting(false);
        setServerReady(true);
        retryPickerList();
      }).catch((cause) => {
        setSetupRestarting(false);
        setSetupStatusOnlyRetry(true);
        setSetupError(cause instanceof Error ? cause.message : interfaceTranslationRef.current("mc71c1a0619bb"));
      });
    }
  }, [tlsChoice, waitForControlPanelReady, interfaceTranslationRef, retryPickerList]);

  // Continue: pass the picks on (they queue as the owner), then the upload step or the "server is ready" page.
  // After a failed confirm, "Continue anyway" moves on all the same: what is kept is passed on at the hand-off, or
  // added from the Market.
  const handleContinue = useCallback(async (withoutPicks = false) => {
    setContinuing(true);
    setContinueError('');
    if (!withoutPicks) {
      try {
        await confirmPicks();
      } catch (cause) {
        const kind = cause instanceof ConfirmPicksError ? cause.kind : 'unanswered';
        // Only a confirm the server never answered is passed on again at the hand-off; the other two say what to do.
        setContinueError(kind === 'signedOut' ? starterText('confirmSignedOut') : kind === 'refused' ? starterText('confirmRefused')
          : starterText('confirmFailed', { reason: starterText('confirmFailedUnknown') }));
        setContinuing(false);
        return;
      }
    }
    if (continueTarget(tlsChoice) === 'upload-step') {
      setContinuing(false);
      goToStep(5);
    } else {
      router.replace(SETUP_COMPLETE_PATH);
    }
  }, [confirmPicks, starterText, tlsChoice, goToStep, router]);

  const setupProgressOptions = useCallback(() => ({
    messages: {
      failed: interfaceTranslationRef.current("m386238bd5b5a"),
      unknown: t('setupStatusUnknown'),
    },
    onChecking: setSetupChecking,
    onEvent: (event: { step?: string; status?: StepStatus; message?: string }) => {
      const { step, status, message } = event;
      if (step && status) {
        setSetupSteps(prev => prev.map(item => item.id === step
          ? { ...item, status, ...(message ? { message } : {}) } : item));
      }
    },
  }), [interfaceTranslationRef, t]);

  const recordSetupFailure = useCallback((error: unknown) => {
    // A setup sign-in from before a reset (or an expired one): claim or sign in again.
    if (error instanceof SetupProgressError && error.signIn) { window.location.assign('/login'); return; }
    setSetupComplete(false);
    setSetupStatusOnlyRetry(error instanceof SetupProgressError && error.readOnly);
    setSetupError(error instanceof Error ? error.message : interfaceTranslationRef.current("m54d466a16d84"));
  }, [interfaceTranslationRef]);

  const recordSetupCompletion = useCallback(() => {
    setSetupStatusOnlyRetry(false);
    setSetupSteps(prev => prev.map(item => ({ ...item, status: 'done' })));
    setSetupComplete(true);
  }, []);

  const handleCheckSetupStatus = useCallback(async () => {
    if (setupRequestInFlight.current) return;
    setupRequestInFlight.current = true;
    setSetupError('');
    try {
      await readSetupProgress(setupProgressOptions());
      recordSetupCompletion();
    } catch (error) {
      recordSetupFailure(error);
    } finally {
      setupRequestInFlight.current = false;
    }
  }, [setupProgressOptions, recordSetupCompletion, recordSetupFailure]);

  const initialSetupSteps = useCallback(() => setupStepsFor(tlsChoice), [setupStepsFor, tlsChoice]);

  // Submit once. A lost response is reconciled through retained status reads.
  const handleRunSetup = useCallback(async () => {
    if (setupRequestInFlight.current) return;
    setupRequestInFlight.current = true;
    setSetupError('');
    setSetupComplete(false);
    setSetupStatusOnlyRetry(false);
    setSetupSteps(initialSetupSteps());
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();
      await followSetupProgress(() => fetch('/api/setup/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          site_name: siteName,
          domain,
          subdomains: { ...subdomains, ui: '' },
          site_name_style: nameStyle,
          branding_revision: brandingRevision,
          icon_config: iconConfig,
          identity_name: identityName || `${siteName} ID`,
          language: selectedLanguage || 'en',
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          tls_choice: tlsChoice,
          yen_name: tlsChoice === 'youeye-names' ? yenName : undefined,
          byo_dns_provider: tlsChoice === 'byo-provider'
            ? { provider: 'cloudflare', token: byoProviderToken }
            : undefined,
        }),
      }), setupProgressOptions());
      recordSetupCompletion();
    } catch (error) {
      recordSetupFailure(error);
    } finally {
      setupRequestInFlight.current = false;
    }
  }, [siteName, domain, subdomains, nameStyle, brandingRevision, iconConfig, identityName, selectedLanguage, tlsChoice, yenName, byoProviderToken, initialSetupSteps, setupProgressOptions, recordSetupCompletion, recordSetupFailure]);

  // A run that is still executing (started before this page loaded): follow its status, never submit it again.
  // If it stops without finishing (the Control Panel restarted), submit it once to resume the unfinished steps.
  const handleFollowRunningSetup = useCallback(async () => {
    if (setupRequestInFlight.current) return;
    setupRequestInFlight.current = true;
    setSetupError('');
    setSetupComplete(false);
    setSetupStatusOnlyRetry(false);
    setSetupSteps(initialSetupSteps());
    let resubmit = false;
    try {
      const result = await readSetupProgress({ ...setupProgressOptions(), stopWhenIdle: true, timeoutMs: SETUP_FOLLOW_TIMEOUT_MS });
      if (result === 'idle') resubmit = true;
      else recordSetupCompletion();
    } catch (error) {
      recordSetupFailure(error);
    } finally {
      setupRequestInFlight.current = false;
    }
    if (resubmit) await handleRunSetup();
  }, [initialSetupSteps, setupProgressOptions, recordSetupCompletion, recordSetupFailure, handleRunSetup]);

  // Right after the human check (its token is single-use and short-lived):
  // claim the name and request its certificate, then design the title.
  const startNamesJob = useCallback(async (proof: string, kind?: 'verified_setup') => {
    setNamesClaiming(true);
    setNamesClaimError('');
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();
      const res = await fetch('/api/setup/names/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({
          name: yenName,
          fqdn: yenFqdn,
          termsVersion: yenTermsVersion,
          ctAccepted: yenCtAccepted,
          ...(kind === 'verified_setup' ? { verifiedSetupSession: proof } : { humanVerificationProof: proof }),
        }),
      });
      if (res.status === 401) { window.location.assign('/login'); return; }
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) throw new Error(data.error || t('namesStartFailed'));
      setYenLeaseHeld(true);
      goToStep(1);
    } catch (error) {
      setNamesClaimError(error instanceof Error ? error.message : t('namesStartFailed'));
    } finally {
      setNamesClaiming(false);
    }
  }, [yenName, yenFqdn, yenTermsVersion, yenCtAccepted, t, goToStep]);

  // Start provisioning when we enter step 4
  useEffect(() => {
    if (step === 4 && !provisioningStarted.current) {
      provisioningStarted.current = true;
      // Once per page: provisioningStarted guards re-entry, and a retry always submits.
      if (followRunningSetup.current) {
        void handleFollowRunningSetup();
      } else {
        handleRunSetup();
      }
    }
  }, [step, handleRunSetup, handleFollowRunningSetup]);

  if (loading) {
    return <FirstRunFrame><FirstRunLoading /></FirstRunFrame>;
  }

  if (configError) return (
    <FirstRunFrame>
      <FirstRunHeader title={translateInterface("m522b1511b2bd")} />
      <p role="alert" className="first-run-note" data-tone="danger">{translateInterface("mf739af21ccc8")}</p>
      <FirstRunActions>
        <Button type="button" className="first-run-primary" onClick={() => void checkSetupStatus()}>{translateInterface("m942087cc2d41")}</Button>
      </FirstRunActions>
    </FirstRunFrame>
  );

  // Transition wrapper classes
  const getContentClass = () => {
    if (transitioning) {
      return direction === 'forward'
        ? 'opacity-0 -translate-x-4 transition-all duration-200 motion-reduce:transition-none motion-reduce:transform-none'
        : 'opacity-0 translate-x-4 transition-all duration-200 motion-reduce:transition-none motion-reduce:transform-none';
    }
    // Settled: no translate at all, so the title studio's bottom sheet (position: fixed) stays on the screen's edge.
    return 'opacity-100 transition-all duration-300 motion-reduce:transition-none';
  };

  return (
    <FirstRunFrame journey={step === 'restore' ? RESTORE_JOURNEY : SETUP_JOURNEY} current={JOURNEY_STEP[step]} wide={step === 1}>
      {/* Step content */}
      <div ref={contentRef} className={getContentClass()} inert={transitioning}>
        {step === -2 && <FirstRunLoading />}

        {step === -3 && (
          <SetupReadiness onReady={handleReady} />
        )}

        {step === -1 && (
          <SetupChoice
            onNewSetup={() => goToStep(0)}
            onRestore={() => goToStep('restore')}
          />
        )}

        {step === 'restore' && (
          <SetupRestore
            onStart={appPicks.forget}
            onComplete={() => { window.location.assign('/login'); }}
            onBack={() => goToStep(-1, 'back')}
          />
        )}

        {step === 0 && (
          <SetupServerName
            siteName={siteName}
            setSiteName={setSiteName}
            domainSlug={domainSlug}
            setDomainSlug={setDomainSlug}
            tld={tld}
            setTld={(v) => {
              setTld(v);
              if (v !== '__custom__') {
                const isLocal = /^\.(local|test|internal|lan|home|localhost|invalid|example)$/i.test(v);
                if (isLocal && tlsChoice === 'letsencrypt') setTlsChoice('selfsigned');
              }
            }}
            customTld={customTld}
            setCustomTld={setCustomTld}
            subdomains={subdomains}
            setSubdomains={(v) => setSubdomains(prev => ({ ...prev, ...v }))}
            identityName={identityName}
            setIdentityName={setIdentityName}
            tlsChoice={tlsChoice}
            setTlsChoice={setTlsChoice}
            acmeCertIssued={acmeCertIssued}
            setAcmeCertIssued={setAcmeCertIssued}
            yenName={yenName}
            setYenName={setYenName}
            yenFqdn={yenFqdn}
            setYenFqdn={setYenFqdn}
            yenTermsVersion={yenTermsVersion}
            setYenTermsVersion={setYenTermsVersion}
            yenCtAccepted={yenCtAccepted}
            setYenCtAccepted={setYenCtAccepted}
            setYenReusing={setYenReusing}
            setYenLeaseHeld={setYenLeaseHeld}
            setYenVerifiedSetup={setYenVerifiedSetup}
            byoDomain={byoDomain}
            setByoDomain={setByoDomain}
            byoProviderToken={byoProviderToken}
            setByoProviderToken={setByoProviderToken}
            onNext={() => { setNamesClaimError(''); goToStep(tlsChoice === 'youeye-names' && !yenReusing && !yenLeaseHeld ? 3 : 1); }}
            onBack={() => goToStep(-1, 'back')}
          />
        )}

        {step === 1 && (
          <div className="space-y-4">
            {tlsChoice === 'youeye-names' && yenLeaseHeld && <SetupNamesStatus fqdn={yenFqdn} />}
            <TitleStudio
              design={renameDesign(titleDesign, siteName)}
              onChange={(design) => { setTitleDesign(design); setSiteName(design.name); }}
              onContinue={() => goToStep(2)}
              onBack={() => goToStep(0, 'back')}
            />
          </div>
        )}

        {step === 2 && (
          <section>
            <FirstRunHeader title={firstRunText('reviewTitle', { name: siteName })} lead={translateInterface("mbbc34c1751ef")} />
            <div className="first-run-group">
              <div className="flex min-w-0 flex-wrap items-center gap-4 p-5">
                <Brand design={nameStyle.mytitle} view="icon" />
                <Brand design={nameStyle.mytitle} />
              </div>
              <div className="space-y-2 p-5">
                <p className="font-mono text-[15px] break-all">{domain}</p>
                {tlsChoice === 'youeye-names' && yenLeaseHeld && <SetupNamesStatus fqdn={yenFqdn} />}
              </div>
            </div>
            <FirstRunActions>
              <Button type="button" variant="ghost" className="first-run-back" onClick={() => goToStep(1, 'back')}>{translateInterface("m76900f1bfd16")}</Button>
              <Button type="button" className="first-run-primary" onClick={() => goToStep(4)}>{firstRunText('reviewAction', { name: siteName })}</Button>
            </FirstRunActions>
          </section>
        )}

        {step === 3 && (
          <SetupNamesVerification
            name={yenName}
            fqdn={yenFqdn}
            useVerifiedSetup={yenVerifiedSetup}
            claiming={namesClaiming}
            claimError={namesClaimError}
            onVerified={(proof, kind) => { void startNamesJob(proof, kind); }}
            onBack={() => goToStep(0, 'back')}
          />
        )}

        {step === 4 && (
          <SetupProvisioning
            steps={setupSteps}
            isComplete={setupComplete}
            isRestarting={setupRestarting}
            isChecking={setupChecking}
            statusOnlyRetry={setupStatusOnlyRetry}
            error={setupError}
            onRetry={() => {
              if (setupComplete) { handleProvisioningComplete(); return; }
              if (setupStatusOnlyRetry) { void handleCheckSetupStatus(); return; }
              provisioningStarted.current = true;
              setSetupComplete(false);
              setSetupRestarting(false);
              setSetupError('');
              setSetupSteps([]);
              void handleRunSetup();
            }}
            onComplete={handleProvisioningComplete}
            serverReady={serverReady}
            picker={<SetupAppPicker list={appPicks.list} picks={appPicks.picks} readOnly={appPicks.confirmed || appPicks.attempted || continuing} onToggle={appPicks.toggle} />}
            pickedLine={pickedLine}
            onContinue={() => { void handleContinue(); }}
            onContinueAnyway={() => { void handleContinue(true); }}
            continuing={continuing}
            continueError={continueError}
          />
        )}

        {step === 5 && (
          <SetupTls
            domain={domain}
            onComplete={() => router.replace(SETUP_COMPLETE_PATH)}
            onBack={() => goToStep(0, 'back')}
          />
        )}

        {step === 6 && (
          <SetupDnsExplainer
            domain={domain}
            siteName={siteName}
            tlsChoice={tlsChoice}
          />
        )}
      </div>
    </FirstRunFrame>
  );
}
