'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useLocale } from "next-intl";
import { useTranslations as useInterfaceTranslations } from "next-intl";
import {
  ChevronDown, ChevronUp, ChevronRight, ArrowLeft, AlertTriangle,
  Lock, ShieldAlert, Upload, Check, Copy, Loader2, ShieldCheck,
  RotateCcw, RefreshCw, KeyRound, Cloud,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import { SetupNamesCheck, useNamesCheck } from '@/components/setup/SetupNamesCheck';
import { TLD_OPTIONS } from '@/lib/wordart-presets';
import { isReservedSetupDomain } from '@/lib/auth/setup-names';
import { useTranslations } from 'next-intl';
import { acceptRegistrationProof, runNamesEnrollment } from '@/lib/youeye-names/popup';
import { askBox } from '@/lib/setup/ask-box';
import { copyText as copyToClipboard } from '@/lib/copy-text';
import { useLatestRef } from "@/lib/use-latest-ref";

/** What asks the YouEye Names service through this server: the service's own limits, its retries included. */
const NAMES_ANSWER_MS = 60_000;

export type TlsChoice = 'youeye-names' | 'byo-provider' | 'letsencrypt' | 'selfsigned' | 'upload';

type AcmePhase = 'choice' | 'records' | 'verifying' | 'done';

interface DnsChallenge {
  domain: string;
  txtName: string;
  txtValue: string;
}

interface NamePreview {
  name: string;
  fqdn: string;
  wildcardFqdn: string;
  available: boolean;
}

interface NamesDisclosure {
  terms: {
    version: string;
    summary: string;
    certificateTransparencyRequired: true;
  };
  privacy: {
    version: string;
    accountRequired: boolean;
    rawSourceIpStoredByApplication: boolean;
    certificateTransparencyPublic: boolean;
    rotatingAbuseIdentifiers: { individualIpHours: number; subnetDays: number };
  };
  service?: { privacyPolicyUrl?: string };
}

interface NamesReadinessView {
  reachable: boolean;
  service?: { managedZone: string; capabilities?: string[] };
  readiness?: {
    installation: {
      canProceedNow: boolean;
      state: 'ready' | 'challenge' | 'degraded' | 'paused' | 'blocked';
      reasonCodes: string[];
    };
    dns?: { state: string };
    initialCertificate?: {
      primary: { provider: string; state: string };
      fallback: { provider: string; state: string };
    };
  };
  error?: string;
}

interface DomainReuseSummary {
  reuse: boolean;
  domain: string | null;
  provider: { id: string; zoneName: string } | null;
  hasDnsToken: boolean;
  expiresAt: string | null;
  certValid: boolean;
}

interface Props {
  /** The server's name so far (its title comes after this page): what a home address is made from. */
  siteName: string;
  domainSlug: string;
  setDomainSlug: (v: string) => void;
  tld: string;
  setTld: (v: string) => void;
  customTld: string;
  setCustomTld: (v: string) => void;
  subdomains: Record<string, string>;
  setSubdomains: (v: Record<string, string>) => void;
  identityName: string;
  setIdentityName: (v: string) => void;
  tlsChoice: TlsChoice;
  setTlsChoice: (v: TlsChoice) => void;
  acmeCertIssued: boolean;
  setAcmeCertIssued: (v: boolean) => void;
  /** Chosen YouEye Names subdomain (e.g. "quiet-wood-9e"). */
  yenName: string;
  setYenName: (v: string) => void;
  yenFqdn: string;
  setYenFqdn: (v: string) => void;
  yenTermsVersion: string;
  setYenTermsVersion: (v: string) => void;
  /** A name this server already claimed during setup: continue without a new check. */
  yenLeaseHeld: boolean;
  setYenLeaseHeld?: (v: boolean) => void;
  byoDomain: string;
  setByoDomain: (v: string) => void;
  byoProviderToken: string;
  setByoProviderToken: (v: string) => void;
  /** The checked name is being claimed (the YouEye Names job is starting). */
  claiming?: boolean;
  /** The claim ended here, on this page: the name on it is new, not one from an earlier visit. */
  justClaimed?: boolean;
  /** The server does not answer while the claim is followed; the page goes on by itself. */
  serverAway?: boolean;
  /** Why the last claim failed: said here, where a new one starts. */
  claimError?: string;
  onClaimErrorSeen?: () => void;
  /** A claim is still under way (another browser, or before a refresh): the page follows it. */
  onClaiming?: (name: { name: string; fqdn: string }) => void;
  /** The check was passed: claim the name. */
  onVerified: (proof: string, kind?: 'verified_setup') => void;
  onNext: () => void;
  onBack: () => void;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

/** Latin letters that are no plain letter with a mark. */
const PLAIN_LETTERS: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/** An address from the server's name: "The Riveras" → "the-riveras". Empty for a name without Latin letters. */
function addressFrom(name: string): string {
  const plain = Array.from(name.toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''), (letter) => PLAIN_LETTERS[letter] ?? letter);
  return slugify(plain.join('').trim().replace(/\s+/g, '-'));
}

function isLocalDomain(tld: string): boolean {
  return /^\.(local|test|internal|lan|home|localhost|invalid|example)$/i.test(tld);
}

function normalizeHostnameInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return trimmed.replace(/^https?:\/\//, '').split('/')[0].toLowerCase().replace(/\.+$/, '');
  }
}

function isLocalHostname(hostname: string): boolean {
  const normalized = normalizeHostnameInput(hostname);
  if (!normalized) return false;
  if (normalized === 'localhost') return true;
  const labels = normalized.split('.');
  if (labels.length < 2) return true;
  return isLocalDomain(`.${labels[labels.length - 1]}`);
}



export default function SetupServerName({
  siteName,
  domainSlug, setDomainSlug,
  tld, setTld,
  customTld, setCustomTld,
  subdomains, setSubdomains,
  identityName, setIdentityName,
  tlsChoice, setTlsChoice,
  acmeCertIssued, setAcmeCertIssued,
  yenName, setYenName,
  yenFqdn, setYenFqdn,
  yenTermsVersion, setYenTermsVersion,
  yenLeaseHeld,
  setYenLeaseHeld,
  byoDomain, setByoDomain,
  byoProviderToken, setByoProviderToken,
  claiming = false,
  justClaimed = false,
  serverAway = false,
  claimError = '',
  onClaimErrorSeen,
  onClaiming,
  onVerified,
  onNext, onBack,
}: Props) {
  const locale = useLocale();

  const translateInterface = useInterfaceTranslations("interface");
  const interfaceTranslationRef = useLatestRef(translateInterface);
async function readSetupJson(response: Response, fallback: string): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    const text = await response.text().catch(() => '');
    const looksLikeLoginPage = response.redirected || response.url.includes('/login') || text.trim().startsWith('<!DOCTYPE');
    if (looksLikeLoginPage || contentType.toLowerCase().includes('text/html')) {
      throw new Error(translateInterface("mbf329c86cfd7"));
    }
    throw new Error(`${fallback} (${response.status})`);
  }

  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    throw new Error(`${fallback} returned an unreadable response`);
  }
}


  const t = useTranslations('setup');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showNotice, setShowNotice] = useState(false);
  const [slugEdited, setSlugEdited] = useState(false);
  const isCustomTld = tld === '__custom__';

  // ── YouEye Names preview cycle (non-committing — no cert here) ──
  const [yenOptions, setYenOptions] = useState<NamePreview[]>([]);
  const [yenIndex, setYenIndex] = useState(0);
  const [yenLoading, setYenLoading] = useState(false);
  // The human check that registers this installation runs (an older Names service); else only names load.
  const [yenChecking, setYenChecking] = useState(false);
  // Why the last claim failed, when no page was there to say it.
  const [lastClaimError, setLastClaimError] = useState('');
  const onClaimingRef = useLatestRef(onClaiming);
  const claimingRef = useLatestRef(claiming);
  // The service checks in a frame of this page (an older one in a window of its own).
  const [yenVerifiedSetup, setYenVerifiedSetup] = useState(false);
  const [yenError, setYenError] = useState('');
  const currentYen = yenOptions[yenIndex];
  const [yenDisclosure, setYenDisclosure] = useState<NamesDisclosure | null>(null);
  // Kept apart from yenError: another name doesn't bring the notice, only asking for it again does.
  const [noticeError, setNoticeError] = useState('');
  const [yenReadiness, setYenReadiness] = useState<NamesReadinessView | null>(null);
  const [yenRegistered, setYenRegistered] = useState(false);
  // Counts "Try again": the service is asked once more.
  const [serviceAsked, setServiceAsked] = useState(0);
  // The server said whether it holds a name already: only then new ones are asked for.
  const [namesKnown, setNamesKnown] = useState(false);
  const previewRequest = useRef<AbortController | null>(null);
  const enrollment = useRef<AbortController | null>(null);
  useEffect(() => () => {enrollment.current?.abort();previewRequest.current?.abort();}, []);
  useEffect(() => { if (tlsChoice !== 'youeye-names') {enrollment.current?.abort();previewRequest.current?.abort();setYenLoading(false);} }, [tlsChoice]);
  // Reuse: a bundle staged before setup (youeye names import) locks the address.
  const [reusing, setReusing] = useState(false);
  // A name already claimed during this setup: continue with it, or release it.
  const lease = yenLeaseHeld && yenFqdn ? { name: yenName, fqdn: yenFqdn } : null;
  const heldAtFirst = useRef(yenLeaseHeld);
  const [confirmingRelease, setConfirmingRelease] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState('');

  // ACME inline flow state (the "connect your own domain" path)
  const [acmePhase, setAcmePhase] = useState<AcmePhase>('choice');
  const [acmeOrderId, setAcmeOrderId] = useState('');
  const [acmeChallenges, setAcmeChallenges] = useState<DnsChallenge[]>([]);
  const [acmeLoading, setAcmeLoading] = useState(false);
  const [acmeError, setAcmeError] = useState('');
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [includeWildcard, setIncludeWildcard] = useState(true);
  const [providerLoading, setProviderLoading] = useState(false);
  const [providerValid, setProviderValid] = useState(false);
  const [providerError, setProviderError] = useState('');
  const [providerZone, setProviderZone] = useState('');
  const [domainReuse, setDomainReuse] = useState<DomainReuseSummary | null>(null);

  // The home address follows the server's name (the title, designed after this page) until it is typed. A saved
  // address is kept.
  const autoSlug = useRef<string | null>(null);
  useEffect(() => {
    if (slugEdited) return;
    const next = addressFrom(siteName) || 'youeye';
    if (autoSlug.current === null && domainSlug && domainSlug !== next) { setSlugEdited(true); return; }
    autoSlug.current = next;
    setDomainSlug(next);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- domainSlug is read once, to keep a saved address
  }, [siteName, slugEdited, setDomainSlug]);

  // The identity provider name stays empty unless typed: setup names it
  // after the title, which the owner designs after this step.

  const fetchPreviews = useCallback(async () => {
    previewRequest.current?.abort();
    const request=new AbortController();previewRequest.current=request;
    setYenLoading(true);
    setYenError('');
    try {
      const csrfRes = await askBox('/api/auth/csrf',{signal:request.signal});
      const { csrfToken } = await csrfRes.json();
      const res = await fetch('/api/tls/youeye-names/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ count: 3 }),
        signal: AbortSignal.any([request.signal,AbortSignal.timeout(30_000)]),
      });
      const data = await res.json();
      if(request.signal.aborted)return;
      if (!res.ok) throw new Error(data.error || t('yenError'));
      setYenVerifiedSetup(data.verificationMode==='verified_setup');
      const opts: NamePreview[] = (data.previews || []).filter((p: NamePreview) => p.available);
      if (!opts.length) throw new Error(t('yenError'));
      setYenOptions(opts);
      setYenIndex(0);
    } catch (e) {
      if(request.signal.aborted)return;
      setYenError(
        e instanceof Error
          ? (e.name === 'TimeoutError' ? t('yenError') : e.message)
          : t('yenError'),
      );
    } finally {
      if(previewRequest.current===request) {previewRequest.current=null;if(!request.signal.aborted)setYenLoading(false);}
    }
  }, [t]);

  const startNamesEnrollment = useCallback(async () => {
    if (enrollment.current) return;
    if (yenReadiness?.readiness && !yenReadiness.readiness.installation.canProceedNow) {
      setYenError(translateInterface("m4d5af7674ab8"));
      return;
    }
    if(yenReadiness?.service?.capabilities?.includes('verified-setup-v1')) {
      await fetchPreviews();
      return;
    }
    setYenLoading(true);
    setYenChecking(true);
    setYenError('');
    const controller = new AbortController();
    enrollment.current = controller;
    try {
      await runNamesEnrollment('install_register', { signal: controller.signal, accept: acceptRegistrationProof });
      if (controller.signal.aborted) return;
      setYenRegistered(true);
      setYenChecking(false);
      await fetchPreviews();
    } catch (error) {
      setYenError(error instanceof Error ? error.message : translateInterface("m2793272b8f41"));
    } finally {
      enrollment.current = null;
      setYenChecking(false);
      setYenLoading(false);
    }
  }, [fetchPreviews, yenReadiness, translateInterface]);

  useEffect(() => {
    let active = true;
    setYenReadiness(null);
    askBox('/api/tls/youeye-names/readiness', {}, NAMES_ANSWER_MS)
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as NamesReadinessView;
        if (!active) return;
        setYenReadiness(body);
      })
      .catch(() => {
        if (active) setYenReadiness({ reachable: false, error: interfaceTranslationRef.current("m8ef6e612a6a6") });
      });
    return () => { active = false; };
  }, [interfaceTranslationRef, serviceAsked]);

  useEffect(() => {
    let active = true;
    askBox('/api/tls/youeye-names/disclosure', {}, NAMES_ANSWER_MS)
      .catch(() => { throw new Error(interfaceTranslationRef.current("mbf60fae31c6f")); })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || interfaceTranslationRef.current("mbf60fae31c6f"));
        return data as NamesDisclosure;
      })
      .then((data) => {
        if (!active) return;
        setYenDisclosure(data);
        setYenTermsVersion(data.terms.version);
      })
      .catch((error) => {
        if (active) setNoticeError(error instanceof Error ? error.message : interfaceTranslationRef.current("mbf60fae31c6f"));
      });
    return () => { active = false; };
  }, [interfaceTranslationRef, setYenTermsVersion, serviceAsked]);

  // Check once for a staged reuse bundle (youeye names import).
  useEffect(() => {
    let active = true;
    askBox('/api/tls/youeye-names/reuse')
      .then((r) => r.json())
      .then((d) => {
        if (!active) return;
        if (!d?.lease && d?.starting?.name && d.starting.fqdn && onClaimingRef.current) {
          if (!claimingRef.current) onClaimingRef.current({ name: d.starting.name, fqdn: d.starting.fqdn });
          return;
        }
        if (!d?.lease && typeof d?.startError === 'string') setLastClaimError(d.startError);
        // Given back elsewhere meanwhile (another browser).
        if (d?.lease === null && heldAtFirst.current && !claimingRef.current) {
          setYenLeaseHeld?.(false);
          setYenName('');
          setYenFqdn('');
        }
        if (d?.lease?.name && d.lease.fqdn) {
          setYenLeaseHeld?.(true);
          setYenName(d.lease.name);
          setYenFqdn(d.lease.fqdn);
          setTlsChoice('youeye-names');
        } else if (d?.reuse && d.name && d.fqdn) {
          setReusing(true);
          setYenName(d.name);
          setYenFqdn(d.fqdn);
        }
      })
      .catch(() => {})
      .finally(() => { if (active) setNamesKnown(true); });
    return () => { active = false; };
  }, [onClaimingRef, claimingRef, setYenFqdn, setYenName, setYenLeaseHeld, setTlsChoice]);

  // "Choose a different name": release the claimed name, then the normal preview, check and claim.
  const releaseLease = async () => {
    if (!lease) return;
    setReleasing(true);
    setReleaseError('');
    try {
      const csrfRes = await askBox('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();
      const res = await askBox('/api/tls/youeye-names/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ confirmation: lease.fqdn }),
      }, NAMES_ANSWER_MS).catch(() => null);
      // No answer, or nothing left to release: an earlier try may have gone through. The server says whether it holds one.
      const released = res && res.status !== 409 ? res.ok
        : await askBox('/api/tls/youeye-names/reuse').then(async (r) => r.ok && (await r.json()).lease === null);
      if (!released) throw new Error(t('namesLease.releaseFailed'));
      setConfirmingRelease(false);
      setYenOptions([]);
      setYenLeaseHeld?.(false);
      setYenName('');
      setYenFqdn('');
    } catch {
      setReleaseError(t('namesLease.releaseFailed'));
    } finally {
      setReleasing(false);
    }
  };

  // Check once for a staged BYO domain bundle (installer --domain-bundle).
  useEffect(() => {
    let active = true;
    fetch('/api/tls/domain/reuse')
      .then((r) => r.json())
      .then((d: DomainReuseSummary) => {
        if (!active || !d?.reuse || !d.domain) return;
        setDomainReuse(d);
        setByoDomain(d.domain);
        setTlsChoice('byo-provider');
        setProviderZone(d.provider?.zoneName || '');
        setProviderValid(!!d.hasDnsToken);
        setProviderError('');
      })
      .catch((error) => { console.warn('[setup] Could not check staged BYO domain bundle:', error); });
    return () => { active = false; };
  }, [setByoDomain, setTlsChoice]);

  // Keep the lifted name in sync with the shown address.
  useEffect(() => {
    if (currentYen) {
      setYenName(currentYen.name);
      setYenFqdn(currentYen.fqdn);
    }
  }, [currentYen, setYenFqdn, setYenName]);

  const verifiesHere = yenReadiness?.service?.capabilities?.includes('verified-setup-v1') === true;
  const refreshYen = () => {
    if (yenRegistered || verifiesHere) void fetchPreviews();
    else void startNamesEnrollment();
  };
  /** The next of the names the service gave, then new ones. */
  const box = useRef<HTMLDivElement | null>(null);
  const showAnother = () => {
    setLastClaimError('');
    onClaimErrorSeen?.();
    setYenError('');
    if (yenIndex + 1 < yenOptions.length) setYenIndex(yenIndex + 1);
    else refreshYen();
  };
  const askAgain = () => { setYenError(''); setNoticeError(''); setServiceAsked((times) => times + 1); box.current?.focus(); };

  const onYouEyeNames = tlsChoice === 'youeye-names';
  // No new name can be had: no internet, or the service gives none out for now.
  const unavailable = yenReadiness !== null && (!yenReadiness.reachable || yenReadiness.readiness?.installation.canProceedNow !== true);
  // The page shows a name by itself. An older service registers this server first, which takes a press.
  const wantsNames = onYouEyeNames && namesKnown && !lease && !reusing && !claiming && verifiesHere && !unavailable &&
    yenOptions.length === 0 && !yenLoading && !yenError;
  useEffect(() => { if (wantsNames) void fetchPreviews(); }, [wantsNames, fetchPreviews]);

  const check = useNamesCheck({ name: yenName, fqdn: yenFqdn, verified: yenVerifiedSetup, claiming, onVerified });
  const checking = check.state !== 'idle';
  // The line under the address says what happens; the pressed button is gone by then, so the focus moves here.
  const progressLine = useRef<HTMLDivElement | null>(null);
  const getButton = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { if (claiming) progressLine.current?.focus(); }, [claiming]);
  const getAddress = () => {
    setLastClaimError('');
    onClaimErrorSeen?.();
    void check.start();
    requestAnimationFrame(() => progressLine.current?.focus());
  };
  // What was pressed can go away with it (another way to get an address, a name given back). The focus then goes to the
  // address, or to the page's heading, not back to the start.
  const page = useRef<HTMLDivElement | null>(null);
  const focused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!focused.current || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const heading = page.current?.querySelector('h1');
    if (heading) heading.tabIndex = -1;
    (box.current ?? heading)?.focus({ preventScroll: true });
  });
  const closeCheck = () => {
    check.stop();
    requestAnimationFrame(() => getButton.current?.focus());
  };

  const effectiveTld = isCustomTld ? (customTld.startsWith('.') ? customTld : `.${customTld}`) : tld;
  const ownDomain = `${domainSlug}${effectiveTld}`;
  const isRealTld = isCustomTld
    ? !isLocalDomain(effectiveTld)
    : TLD_OPTIONS.find(opt => opt.value === tld)?.group === 'real';
  const isLocal = isCustomTld ? isLocalDomain(effectiveTld) : isLocalDomain(tld);

  const acmeInProgress = tlsChoice === 'letsencrypt' && acmePhase !== 'choice' && !acmeCertIssued;
  const providerDomain = normalizeHostnameInput(byoDomain);
  const manualLetsEncryptIsLocal = tlsChoice === 'byo-provider'
    ? (providerDomain ? isLocalHostname(providerDomain) : false)
    : isLocal;
  const usingStagedDomainToken = !!(
    domainReuse?.reuse &&
    domainReuse.hasDnsToken &&
    domainReuse.domain === providerDomain
  );

  // youeye.local / youeye-<N>.local is the box's setup address, never its domain.
  const reservedDomain = tlsChoice === 'byo-provider' ? isReservedSetupDomain(providerDomain) : isReservedSetupDomain(ownDomain);

  const canProceed = (tlsChoice === 'youeye-names' || !reservedDomain) && (
    tlsChoice === 'youeye-names'
      ? (reusing || lease
          ? !!yenName && !!yenFqdn
          : !!currentYen && !!yenDisclosure && !!yenTermsVersion && !yenLoading &&
            yenReadiness?.readiness?.installation.canProceedNow === true)
      : tlsChoice === 'byo-provider'
        ? providerDomain.length > 0 && (usingStagedDomainToken || byoProviderToken.trim().length > 0)
        : domainSlug.length > 0 && (!isCustomTld || customTld.length > 0)
  );

  const carryProviderDomainToManualCertificate = () => {
    if (!providerDomain) return;
    const lastDot = providerDomain.lastIndexOf('.');
    if (lastDot <= 0) return;

    const slug = providerDomain.slice(0, lastDot);
    const suffix = `.${providerDomain.slice(lastDot + 1)}`;
    setSlugEdited(true);
    setDomainSlug(slug);
    if (TLD_OPTIONS.some(opt => opt.value === suffix)) {
      setTld(suffix);
      setCustomTld('');
    } else {
      setTld('__custom__');
      setCustomTld(providerDomain.slice(lastDot + 1));
    }
  };

  const selectOwn = (choice: Exclude<TlsChoice, 'youeye-names'>) => {
    if (choice === 'letsencrypt' && tlsChoice === 'byo-provider') {
      carryProviderDomainToManualCertificate();
    }
    setAcmePhase('choice');
    setAcmeOrderId('');
    setAcmeChallenges([]);
    setAcmeError('');
    setAcmeCertIssued(false);
    setProviderError('');
    setProviderValid(false);
    setProviderZone('');
    setTlsChoice(choice);
  };

  const backToYouEyeNames = () => {
    setAcmePhase('choice');
    setAcmeCertIssued(false);
    setAcmeError('');
    setTlsChoice('youeye-names');
  };

  const resetAcmeFlow = () => {
    setAcmePhase('choice');
    setAcmeOrderId('');
    setAcmeChallenges([]);
    setAcmeError('');
    setAcmeCertIssued(false);
  };

  const copyText = async (text: string, idx: number) => {
    if (!(await copyToClipboard(text))) return;
    setCopiedIndex(idx);
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  const handleStartAcme = async () => {
    setAcmeLoading(true);
    setAcmeError('');
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();
      const res = await fetch('/api/tls/acme', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ domain: ownDomain, includeWildcard }),
        signal: AbortSignal.timeout(35_000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || translateInterface("m2f673d027cb1"));
      setAcmeOrderId(data.orderId);
      setAcmeChallenges(data.challenges);
      setAcmePhase('records');
    } catch (e) {
      const msg = e instanceof Error
        ? (e.name === 'TimeoutError'
          ? "Request timed out — Let's Encrypt may be rate-limiting this domain. Try again later or use a self-signed certificate."
          : e.message)
        : translateInterface("mc1b00659ebeb");
      setAcmeError(msg);
    } finally {
      setAcmeLoading(false);
    }
  };

  const handleVerifyAcme = async () => {
    setAcmeLoading(true);
    setAcmeError('');
    setAcmePhase('verifying');
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();
      const res = await fetch('/api/tls/acme', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ orderId: acmeOrderId }),
        signal: AbortSignal.timeout(65_000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || translateInterface("mf0f2383f8af8"));
      setAcmePhase('done');
      setAcmeCertIssued(true);
    } catch (e) {
      const msg = e instanceof Error
        ? (e.name === 'TimeoutError'
          ? "Verification timed out — Let's Encrypt may be slow or rate-limiting. Your DNS records are still valid; try again in a few minutes."
          : e.message)
        : translateInterface("m9cb66c320c50");
      setAcmeError(msg);
      setAcmePhase('records');
    } finally {
      setAcmeLoading(false);
    }
  };

  const handleValidateProvider = async (): Promise<boolean> => {
    if (usingStagedDomainToken) {
      setProviderValid(true);
      return true;
    }
    setProviderLoading(true);
    setProviderError('');
    setProviderValid(false);
    setProviderZone('');
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const csrfData = await readSetupJson(csrfRes, translateInterface("m4dcaa28ccba5"));
      const csrfToken = typeof csrfData.csrfToken === 'string' ? csrfData.csrfToken : '';
      if (!csrfToken) throw new Error(translateInterface("mbf329c86cfd7"));
      const res = await fetch('/api/dns-providers/cloudflare/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ domain: providerDomain, token: byoProviderToken }),
        signal: AbortSignal.timeout(30_000),
      });
      const data = await readSetupJson(res, translateInterface("m9216848c8bec"));
      if (!res.ok || data.ok !== true) {
        throw new Error(typeof data.error === 'string' ? data.error : translateInterface("m9216848c8bec"));
      }
      const zone = data.zone && typeof data.zone === 'object'
        ? data.zone as { name?: unknown }
        : null;
      setProviderValid(true);
      setProviderZone(typeof zone?.name === 'string' ? zone.name : '');
      return true;
    } catch (e) {
      const msg = e instanceof Error
        ? (e.name === 'TimeoutError' ? translateInterface("m9e002f0a0e93") : e.message)
        : translateInterface("m9216848c8bec");
      setProviderError(msg);
      return false;
    } finally {
      setProviderLoading(false);
    }
  };

  const handleContinue = async () => {
    if (tlsChoice === 'byo-provider' && !providerValid) {
      const ok = await handleValidateProvider();
      if (!ok) return;
      onNext();
      return;
    }
    if (tlsChoice === 'letsencrypt' && !acmeCertIssued) {
      handleStartAcme();
      return;
    }
    onNext();
  };

  const advancedSettings = (
    <div>
      <button type="button" aria-expanded={showAdvanced} onClick={() => setShowAdvanced(!showAdvanced)} className="first-run-link text-sm text-muted-foreground hover:text-foreground">
        {t('advancedSettings')}
        {showAdvanced ? <ChevronUp aria-hidden="true" className="h-4 w-4" /> : <ChevronDown aria-hidden="true" className="h-4 w-4" />}
      </button>
      {showAdvanced && (
        <div className="first-run-box mt-2 space-y-5 p-4">
          <fieldset className="space-y-3">
            <legend className="mb-3 text-sm font-medium">{t('subdomains')}</legend>
            {[
              { key: 'control', label: t('controlPanel'), placeholder: 'control' },
              { key: 'identity', label: t('identityProvider'), placeholder: 'id' },
              { key: 'dns', label: t('dnsPanel'), placeholder: 'dns' },
            ].map(({ key, label, placeholder }) => {
              const suffix = `.${onYouEyeNames ? (yenFqdn || 'name') : `${domainSlug}${effectiveTld}`}`;
              return (
                <div key={key} className="grid gap-1.5 sm:grid-cols-[8rem_minmax(0,1fr)] sm:items-center sm:gap-3">
                  <label htmlFor={`subdomain-${key}`} className="text-sm text-muted-foreground">{label}</label>
                  <div className="flex min-w-0 items-stretch">
                    <Input
                      id={`subdomain-${key}`}
                      value={subdomains[key] || ''}
                      onChange={e => setSubdomains({ ...subdomains, [key]: e.target.value })}
                      placeholder={placeholder}
                      className="min-w-0 flex-1 rounded-r-none border-r-0 font-mono text-sm"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <span className="flex max-w-[55%] items-center truncate rounded-r-md border bg-muted px-2 font-mono text-xs text-muted-foreground" title={suffix}>
                      {suffix}
                    </span>
                  </div>
                </div>
              );
            })}
          </fieldset>
          <div className="first-run-field">
            <Label htmlFor="identityName">{t('identityProviderName')}</Label>
            <Input id="identityName" value={identityName} onChange={e => setIdentityName(e.target.value)} placeholder={`${siteName || 'YouEye'} ID`} />
            <p className="first-run-hint">{t('identityNameHelper')}</p>
          </div>
        </div>
      )}
    </div>
  );

  const status = (words: string) => (
    <p role="status" className="first-run-status"><Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />{words}</p>
  );
  const address = (fqdn: string) => {
    const dot = fqdn.indexOf('.');
    return <p className="setup-address-name" aria-live="polite" aria-atomic="true"><span>{fqdn.slice(0, dot)}</span><wbr />{fqdn.slice(dot)}</p>;
  };
  const failure = claimError || lastClaimError || (yenOptions.length > 0 ? yenError || noticeError : '');
  /** What the address box says: one thing at a time. */
  const addressBox = lease ? (
    <>
      {address(lease.fqdn)}
      <div ref={progressLine} tabIndex={-1} className="setup-address-under">
        <p role="status" className="setup-address-yours">
          <Check aria-hidden="true" />{justClaimed ? t('address.yours') : t('namesLease.title')}
        </p>
        {justClaimed ? null : confirmingRelease ? (
          <div className="space-y-3">
            <p>{t('namesLease.changeConfirm', { fqdn: lease.fqdn })}</p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button type="button" variant="outline" onClick={() => setConfirmingRelease(false)} disabled={releasing}>{t('namesLease.cancel')}</Button>
              <Button type="button" variant="destructive" onClick={() => void releaseLease()} disabled={releasing} className="gap-2">
                {releasing && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
                {t('namesLease.changeConfirmButton')}
              </Button>
            </div>
          </div>
        ) : (
          <button type="button" className="setup-address-quiet" onClick={() => setConfirmingRelease(true)}>{t('namesLease.change')}</button>
        )}
        {releaseError && <p role="alert" className="text-sm text-destructive">{releaseError}</p>}
      </div>
    </>
  ) : reusing ? (
    <>
      {address(yenFqdn)}
      <p className="text-muted-foreground">{t('yenReuseNote')}</p>
    </>
  ) : claiming ? (
    <>
      {address(yenFqdn)}
      <div ref={progressLine} tabIndex={-1} className="setup-address-under">{status(serverAway ? t('serverAway') : t('namesStarting'))}</div>
    </>
  ) : unavailable ? (
    <>
      <h2 className="first-run-section-title">{yenReadiness?.reachable ? translateInterface("m0090720dbeea") : translateInterface("m67916ee7e215")}</h2>
      <p className="text-muted-foreground">{yenReadiness?.reachable ? translateInterface("m4d5af7674ab8") : t('yenOfflineNote')}</p>
      <button type="button" className="setup-address-quiet" onClick={askAgain}><RefreshCw aria-hidden="true" />{translateInterface("m942087cc2d41")}</button>
    </>
  ) : currentYen ? (
    <>
      {address(currentYen.fqdn)}
      <div ref={progressLine} tabIndex={-1} className="setup-address-under">
        {checking ? <SetupNamesCheck check={check} /> : (
          <button type="button" className="setup-address-quiet" onClick={yenLoading ? undefined : showAnother} aria-disabled={yenLoading || undefined}>
            <RefreshCw aria-hidden="true" className={yenLoading ? 'animate-spin motion-reduce:animate-none' : undefined} />{t('address.another')}
          </button>
        )}
      </div>
    </>
  ) : yenError ? (
    <>
      <p role="alert">{yenError}</p>
      <button type="button" className="setup-address-quiet" onClick={askAgain}><RefreshCw aria-hidden="true" />{translateInterface("m942087cc2d41")}</button>
    </>
  ) : yenChecking ? status(translateInterface("m3d4413724801"))
    : yenReadiness && namesKnown && !verifiesHere ? <p className="text-muted-foreground">{t('address.registerFirst')}</p>
    : status(t('namesFinding'));

  return (
    <div ref={page} onFocus={(event) => { focused.current = event.target; }}>
      <FirstRunHeader title={t('address.title')} lead={onYouEyeNames ? t('address.lead') : t('address.ownLead')} />

      <div className="first-run-body">
        {/* ── PRIMARY: one YouEye Names address ── */}
        {onYouEyeNames && (
          <section className="space-y-4">
            <div ref={box} tabIndex={-1} className="setup-address">{addressBox}</div>

            {!lease && !reusing && !claiming && !checking && failure && (
              <p role="alert" className="first-run-note" data-tone="danger">{failure}</p>
            )}

            {!lease && !reusing && !claiming && !checking && currentYen && yenDisclosure && (
              <div className="text-sm text-muted-foreground">
                <p>
                  {t('address.listed')}{' '}
                  <button type="button" className="setup-address-notice" aria-expanded={showNotice} aria-controls="setup-address-notice" onClick={() => setShowNotice(!showNotice)}>{t('address.notice')}</button>
                </p>
                <div id="setup-address-notice" hidden={!showNotice} className="mt-3 space-y-2">
                  <p>{yenDisclosure.terms.summary}</p>
                  <p>{translateInterface("mca7e3ae1575c", {hours: yenDisclosure.privacy.rotatingAbuseIdentifiers.individualIpHours, days: yenDisclosure.privacy.rotatingAbuseIdentifiers.subnetDays})}</p>
                  <p>{translateInterface("m65659145569b")}{yenDisclosure.privacy.version} {translateInterface("m1b9324bf2f40")}{yenDisclosure.terms.version}</p>
                  {yenDisclosure.service?.privacyPolicyUrl && (
                    <p><a className="first-run-link" href={yenDisclosure.service.privacyPolicyUrl} target="_blank" rel="noreferrer">{translateInterface("mbc0e3417655a")}</a></p>
                  )}
                </div>
              </div>
            )}

            {(reusing || lease) && advancedSettings}

            {/* Folded away while an address can be had; open when it can't. */}
            {!reusing && !lease && !claiming && !checking && (
              <details key={String(unavailable)} className="first-run-disclosure" open={unavailable || undefined}>
                <summary>{t('address.other')}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
                <ul className="first-run-group mb-2">
                  <li><OtherAddress label={t('address.ownDomain')} hint={t('address.ownDomainHint')} onClick={() => selectOwn('byo-provider')} /></li>
                  <li><OtherAddress label={t('address.home')} hint={t('address.homeHint')} onClick={() => selectOwn('selfsigned')} /></li>
                  <li><OtherAddress label={t('address.ownFiles')} hint={t('address.ownFilesHint')} onClick={() => selectOwn('upload')} /></li>
                </ul>
                {advancedSettings}
              </details>
            )}
          </section>
        )}

        {/* ── SECONDARY: own domain / self-signed / upload (expanded inline) ── */}
        {!onYouEyeNames && (
          <div className="space-y-5">
            {!acmeInProgress && !acmeCertIssued && (
              <button
                type="button"
                onClick={backToYouEyeNames}
                className="first-run-link -my-2 text-sm"
              >
                <ArrowLeft aria-hidden="true" className="h-4 w-4" />
                {t('yenBack')}
              </button>
            )}

            {tlsChoice === 'byo-provider' ? (
              <div className="space-y-4">
                <div className="first-run-field">
                  <Label htmlFor="byoDomain">{translateInterface("mb2660f810ea4")}</Label>
                  <Input
                    id="byoDomain"
                    value={byoDomain}
                    onChange={e => { setByoDomain(e.target.value); setProviderValid(false); setProviderError(''); }}
                    placeholder="home.example.com"
                    className="font-mono"
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    disabled={providerLoading || !!domainReuse?.reuse}
                  />
                  <p className="first-run-hint">{translateInterface("m30ad24ff277e")}</p>
                </div>
                {domainReuse?.reuse && domainReuse.domain === providerDomain && (
                  <div className="first-run-note bg-card">
                    <ShieldCheck aria-hidden="true" className="text-primary" />
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{translateInterface("m563d15d1dabf")}</p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {domainReuse.certValid
                          ? translateInterface("m109c95639d60", { value0: String(domainReuse.expiresAt ? translateInterface("m90d814cb0d92", {date: new Date(domainReuse.expiresAt).toLocaleDateString(locale)}) : '') })
                          : translateInterface("m2759f577c720")}
                      </p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {domainReuse.hasDnsToken
                          ? translateInterface("m6a1a176259e5")
                          : translateInterface("m410f9f43c5d4")}
                      </p>
                    </div>
                  </div>
                )}
                <div className="first-run-box space-y-4 p-4">
                  <div>
                    <p className="font-medium">Cloudflare</p>
                    <p className="first-run-hint">{translateInterface("m0f45fa6c8614")}</p>
                  </div>
                  <details className="first-run-disclosure -mt-2 text-sm">
                    <summary>{translateInterface("m21abf05eeb84")}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
                    <div className="pb-1">
                      <p className="font-medium">{translateInterface("m174ebe92dfee")}</p>
                      <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted-foreground">
                        <li>{translateInterface("m0e680c89b968")}</li>
                        <li>{translateInterface("m41d8ec7a260e")}</li>
                        <li>{translateInterface("me367a561a683")}</li>
                        <li>{translateInterface("m19168e8bbcdf")}</li>
                      </ol>
                    </div>
                  </details>
                  {usingStagedDomainToken ? (
                    <p className="first-run-note" data-tone="success">
                      {translateInterface("m6090bbdca7f1")}</p>
                  ) : (
                    <div className="first-run-field">
                      <Label htmlFor="byoProviderToken">{translateInterface("m63a6d0f61144")}</Label>
                      <div className="flex gap-2">
                        <div className="relative min-w-0 flex-1">
                          <KeyRound aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                          <Input
                            id="byoProviderToken"
                            type="password"
                            value={byoProviderToken}
                            onChange={e => { setByoProviderToken(e.target.value); setProviderValid(false); setProviderError(''); }}
                            placeholder={translateInterface("m67fa416afa64")}
                            className="pl-9"
                            autoComplete="off"
                            disabled={providerLoading}
                          />
                        </div>
                        <Button type="button" variant="outline" className="h-11 shrink-0" disabled={!providerDomain || !byoProviderToken.trim() || providerLoading} onClick={handleValidateProvider}>
                          {providerLoading ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Check className="h-4 w-4" />}
                          {translateInterface("m532eaabd9574")}</Button>
                      </div>
                    </div>
                  )}
                  {providerValid && (
                    <p role="status" className="first-run-note" data-tone="success">
                      {translateInterface("m4de25c3c84f4")}{providerZone ? translateInterface("m87e3795ceb75", {zone: providerZone}) : ''}.
                    </p>
                  )}
                  {providerError && (
                    <p role="alert" className="first-run-note" data-tone="danger">{providerError}</p>
                  )}
                </div>
              </div>
            ) : (
              <div className="first-run-field">
                <Label htmlFor="domainSlug">{t('serverAddress')}</Label>
                <div className="flex min-w-0 items-stretch">
                  <Input
                    id="domainSlug"
                    value={domainSlug}
                    onChange={e => { setSlugEdited(true); setDomainSlug(slugify(e.target.value)); }}
                    placeholder="myserver"
                    className="min-w-0 flex-1 rounded-r-none border-r-0 font-mono"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    disabled={acmeInProgress}
                  />
                  <select
                    value={tld}
                    aria-label={t('serverAddress')}
                    onChange={e => { e.stopPropagation(); setTld(e.target.value); }}
                    onMouseDown={e => e.stopPropagation()}
                    disabled={acmeInProgress}
                    className="max-w-[45%] shrink-0 cursor-pointer rounded-l-none border bg-muted pl-3 pr-2 font-mono text-sm disabled:opacity-50"
                    style={{ WebkitAppearance: 'menulist', appearance: 'menulist' }}
                  >
                    <optgroup label={translateInterface("m4fda695d3e86")}>
                      {TLD_OPTIONS.filter(opt => opt.group === 'local').map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </optgroup>
                    <optgroup label={translateInterface("md6f100091fe6")}>
                      {TLD_OPTIONS.filter(opt => opt.group === 'real').map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </optgroup>
                    <optgroup label="─────────">
                      {TLD_OPTIONS.filter(opt => opt.group === 'custom').map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </optgroup>
                  </select>
                </div>

                {isCustomTld && (
                  <div className="flex items-center gap-2">
                    <span aria-hidden="true" className="font-mono text-muted-foreground">.</span>
                    <Input
                      value={customTld}
                      aria-label={t('serverAddress')}
                      onChange={e => setCustomTld(e.target.value.replace(/^\./, '').replace(/[^a-z0-9.-]/gi, '').replace(/\.+$/, '').toLowerCase())}
                      placeholder="example"
                      className="flex-1 font-mono"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      disabled={acmeInProgress}
                    />
                  </div>
                )}

                <p className="first-run-hint">
                  {t('serverAddressPreview')}: <span className="font-mono font-medium text-foreground">{ownDomain || '...'}</span>
                </p>
                {reservedDomain && (
                  <p role="alert" className="first-run-note" data-tone="danger">{t('reservedSetupDomain')}</p>
                )}
                {isRealTld && (
                  <div className="first-run-note" data-tone="warning">
                    <AlertTriangle aria-hidden="true" />
                    <span>{t('realDomainWarning')}</span>
                  </div>
                )}
              </div>
            )}

            {/* Option cards */}
            <section className="space-y-2" aria-labelledby="setup-certificate-label">
              <h2 id="setup-certificate-label" className="first-run-section-title">{t('certificateChoice')}</h2>

              <OptionCard
                active={tlsChoice === 'byo-provider'}
                disabled={acmeInProgress}
                icon={Cloud}
                title={translateInterface("m2a34b1d484b3")}
                desc={translateInterface("md2bd68c5e036")}
                onClick={() => selectOwn('byo-provider')}
              />
              <OptionCard
                active={tlsChoice === 'letsencrypt'}
                disabled={acmeInProgress || manualLetsEncryptIsLocal}
                icon={Lock}
                title={translateInterface("me71397010e36")}
                desc={t('tlsLetsEncryptDesc')}
                note={manualLetsEncryptIsLocal ? t('tlsLetsEncryptLocalWarn') : undefined}
                onClick={() => selectOwn('letsencrypt')}
              />
              <OptionCard
                active={tlsChoice === 'selfsigned'}
                disabled={acmeInProgress}
                icon={ShieldAlert}
                title={t('tlsSelfSigned')}
                desc={t('tlsSelfSignedDesc')}
                onClick={() => selectOwn('selfsigned')}
              />
              <OptionCard
                active={tlsChoice === 'upload'}
                disabled={acmeInProgress}
                icon={Upload}
                title={t('tlsUploadOwn')}
                desc={t('tlsUploadOwnDesc')}
                onClick={() => selectOwn('upload')}
              />
            </section>

            {/* Inline ACME DNS Challenge Flow */}
            {tlsChoice === 'letsencrypt' && acmePhase === 'records' && (
              <section className="space-y-4" aria-labelledby="setup-acme-records">
                <div className="space-y-1">
                  <h2 id="setup-acme-records" className="first-run-section-title">{t('acmeRecordsTitle')}</h2>
                  <p className="first-run-hint">{t('acmeRecordsDesc')}</p>
                </div>
                <div className="space-y-3">
                  {acmeChallenges.map((challenge, i) => (
                    <div key={i} className="first-run-box space-y-2 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium text-muted-foreground">{translateInterface("m793facdfbe40")}{i + 1}</span>
                        <button type="button" onClick={() => copyText(challenge.txtValue, i)} className="-m-2 grid h-11 w-11 place-items-center rounded-md hover:bg-muted" title={translateInterface("mc019c0f81132")} aria-label={translateInterface("mc019c0f81132")}>
                          {copiedIndex === i ? <Check aria-hidden="true" className="h-4 w-4 text-primary" /> : <Copy aria-hidden="true" className="h-4 w-4 text-muted-foreground" />}
                        </button>
                      </div>
                      <dl className="space-y-2 text-sm">
                        <div className="grid gap-1 sm:grid-cols-[4rem_minmax(0,1fr)] sm:items-baseline">
                          <dt className="text-muted-foreground">{translateInterface("m2683cad48a14")}</dt>
                          <dd><code className="block rounded bg-muted px-2 py-1 text-[13px] break-all">{challenge.txtName}</code></dd>
                        </div>
                        <div className="grid gap-1 sm:grid-cols-[4rem_minmax(0,1fr)] sm:items-baseline">
                          <dt className="text-muted-foreground">{translateInterface("m224a3369a5c9")}</dt>
                          <dd><code className="block rounded bg-muted px-2 py-1 text-[13px] break-all">{challenge.txtValue}</code></dd>
                        </div>
                      </dl>
                    </div>
                  ))}
                </div>
                <p className="first-run-note" data-tone="warning">{t('acmeRecordsHint')}</p>
                {acmeError && <p role="alert" className="first-run-note" data-tone="danger">{acmeError}</p>}
                <FirstRunActions>
                  <Button type="button" variant="ghost" onClick={resetAcmeFlow} className="first-run-back gap-2">
                    <RotateCcw className="h-4 w-4" />{t('tlsBackToChoice')}
                  </Button>
                  <Button type="button" onClick={handleVerifyAcme} disabled={acmeLoading} className="first-run-primary gap-2">
                    {acmeLoading ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Check className="h-4 w-4" />}{t('acmeVerify')}
                  </Button>
                </FirstRunActions>
              </section>
            )}

            {tlsChoice === 'letsencrypt' && acmePhase === 'verifying' && (
              <div role="status" className="flex items-start gap-3 py-2">
                <Loader2 aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
                <div>
                  <h2 className="first-run-section-title">{t('acmeVerifying')}</h2>
                  <p className="first-run-hint">{t('acmeVerifyingDesc')}</p>
                </div>
              </div>
            )}

            {tlsChoice === 'letsencrypt' && acmeCertIssued && (
              <div role="status" className="first-run-note" data-tone="success">
                <ShieldCheck aria-hidden="true" />
                <div>
                  <h2 className="font-semibold">{t('acmeDone')}</h2>
                  <p className="mt-1">{t('acmeDoneDesc')}</p>
                </div>
              </div>
            )}

            {tlsChoice === 'letsencrypt' && acmePhase === 'choice' && !acmeCertIssued && (
              <label className="first-run-check-row text-sm">
                <input type="checkbox" checked={includeWildcard} onChange={(e) => setIncludeWildcard(e.target.checked)} />
                <span>{t('acmeWildcard')}</span>
              </label>
            )}

            {tlsChoice === 'letsencrypt' && acmePhase === 'choice' && acmeError && (
              <p role="alert" className="first-run-note" data-tone="danger">{acmeError}</p>
            )}
          </div>
        )}

        {!onYouEyeNames && !acmeInProgress && !acmeCertIssued && advancedSettings}
      </div>

      {/* Next button */}
      {onYouEyeNames && !lease && !reusing ? (
        <FirstRunActions>
          {!claiming && (
            <Button type="button" variant="ghost" onClick={checking ? closeCheck : onBack} className="first-run-back gap-2">
              <ArrowLeft className="h-4 w-4" />
              {translateInterface("m76900f1bfd16")}
            </Button>
          )}
          {claiming || (checking && check.state !== 'failed') ? (
            <Button type="button" disabled className="first-run-primary">{t('continue')}</Button>
          ) : checking ? (
            <Button type="button" onClick={getAddress} className="first-run-primary">{translateInterface("m942087cc2d41")}</Button>
          ) : unavailable ? (
            // With no internet (an offline installer's box, say) the home address is the way on.
            <Button type="button" onClick={() => selectOwn('selfsigned')} className="first-run-primary">{t('yenUseHomeAddress')}</Button>
          ) : currentYen && !yenDisclosure && noticeError ? (
            // The notice did not load, and without it no address is asked for.
            <Button type="button" onClick={askAgain} className="first-run-primary">{translateInterface("m942087cc2d41")}</Button>
          ) : !currentYen && yenReadiness && namesKnown && !verifiesHere && !yenError ? (
            <Button type="button" onClick={() => void startNamesEnrollment()} disabled={yenLoading} className="first-run-primary">{translateInterface("m22ad1156ddcb")}</Button>
          ) : (
            <Button ref={getButton} type="button" onClick={getAddress} disabled={!canProceed} className="first-run-primary">{t('address.get')}</Button>
          )}
        </FirstRunActions>
      ) : acmePhase !== 'records' && acmePhase !== 'verifying' && (
        <FirstRunActions>
          <Button type="button" variant="ghost" onClick={onBack} className="first-run-back gap-2">
            <ArrowLeft className="h-4 w-4" />
            {translateInterface("m76900f1bfd16")}
          </Button>
          <Button
            type="button"
            onClick={handleContinue}
            disabled={!canProceed || acmeLoading || providerLoading}
            className="first-run-primary gap-2"
          >
            {acmeLoading && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {providerLoading && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {tlsChoice === 'letsencrypt' && !acmeCertIssued
              ? t('acmeStartOrder')
              : tlsChoice === 'byo-provider' && !providerValid
                ? translateInterface("m57b8350456ee")
                : t('continue')}
          </Button>
        </FirstRunActions>
      )}
    </div>
  );
}

function OtherAddress({ label, hint, onClick }: { label: string; hint: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="first-run-row">
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-medium">{label}</span>
        <span className="first-run-hint">{hint}</span>
      </span>
      <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function OptionCard({
  active, disabled, icon: Icon, title, desc, note, onClick,
}: {
  active: boolean; disabled?: boolean; icon: typeof Lock;
  title: string; desc: string; note?: string; onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className="first-run-choice"
    >
      <Icon aria-hidden="true" className={`mt-0.5 h-4 w-4 shrink-0 ${active ? 'text-primary' : 'text-muted-foreground'}`} />
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{title}</span>
        <span className="mt-0.5 block text-sm text-muted-foreground">{desc}</span>
        {note && <span className="mt-1 block text-sm text-amber-700 dark:text-amber-300">{note}</span>}
      </span>
    </button>
  );
}
