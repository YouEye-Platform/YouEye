'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useLocale } from "next-intl";
import { useTranslations as useInterfaceTranslations } from "next-intl";
import {
  ChevronDown, ChevronUp, ChevronRight, ArrowLeft, ArrowRight, AlertTriangle,
  Lock, ShieldAlert, Upload, Check, Copy, Loader2, ShieldCheck,
  RotateCcw, Sparkles, RefreshCw, KeyRound, Cloud,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import { TLD_OPTIONS } from '@/lib/wordart-presets';
import { isReservedSetupDomain } from '@/lib/auth/setup-names';
import { useTranslations } from 'next-intl';
import { acceptRegistrationProof, runNamesEnrollment } from '@/lib/youeye-names/popup';
import { copyText as copyToClipboard } from '@/lib/copy-text';
import { useLatestRef } from "@/lib/use-latest-ref";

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
  siteName: string;
  setSiteName: (v: string) => void;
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
  yenCtAccepted: boolean;
  setYenCtAccepted: (v: boolean) => void;
  setYenReusing?: (v: boolean) => void;
  /** A name this server already claimed during setup: continue without a new check. */
  setYenLeaseHeld?: (v: boolean) => void;
  setYenVerifiedSetup?: (v: boolean) => void;
  byoDomain: string;
  setByoDomain: (v: string) => void;
  byoProviderToken: string;
  setByoProviderToken: (v: string) => void;
  onNext: () => void;
  onBack: () => void;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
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
  siteName, setSiteName,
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
  yenCtAccepted, setYenCtAccepted,
  setYenReusing,
  setYenLeaseHeld,
  setYenVerifiedSetup,
  byoDomain, setByoDomain,
  byoProviderToken, setByoProviderToken,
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
  const [slugEdited, setSlugEdited] = useState(false);
  const isCustomTld = tld === '__custom__';

  // ── YouEye Names preview cycle (non-committing — no cert here) ──
  const [yenOptions, setYenOptions] = useState<NamePreview[]>([]);
  const [yenIndex, setYenIndex] = useState(0);
  const [yenLoading, setYenLoading] = useState(false);
  const [yenError, setYenError] = useState('');
  const currentYen = yenOptions[yenIndex];
  const [yenDisclosure, setYenDisclosure] = useState<NamesDisclosure | null>(null);
  const [yenReadiness, setYenReadiness] = useState<NamesReadinessView | null>(null);
  const [yenRegistered, setYenRegistered] = useState(false);
  const previewRequest = useRef<AbortController | null>(null);
  const enrollment = useRef<AbortController | null>(null);
  useEffect(() => () => {enrollment.current?.abort();previewRequest.current?.abort();}, []);
  useEffect(() => { if (tlsChoice !== 'youeye-names') {enrollment.current?.abort();previewRequest.current?.abort();setYenLoading(false);} }, [tlsChoice]);
  // Reuse: a bundle staged before setup (youeye names import) locks the address.
  const [reusing, setReusing] = useState(false);
  // A name already claimed during this setup: continue with it, or release it.
  const [lease, setLease] = useState<{ name: string; fqdn: string } | null>(null);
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

  // Auto-fill the own-domain slug. The title is designed after this step, so the suggestion is the YouEye Names
  // name shown above (unique on the LAN) when there is one, else the default title. A saved address is kept.
  const autoSlug = useRef<string | null>(null);
  const suggestedName = currentYen?.name;
  useEffect(() => {
    if (slugEdited) return;
    if (autoSlug.current === null && domainSlug) { setSlugEdited(true); return; }
    const next = slugify(suggestedName || siteName) || 'youeye';
    autoSlug.current = next;
    setDomainSlug(next);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- domainSlug is read once, to keep a saved address
  }, [suggestedName, siteName, slugEdited, setDomainSlug]);

  // The identity provider name stays empty unless typed: setup names it
  // after the title, which the owner designs after this step.

  const fetchPreviews = useCallback(async () => {
    previewRequest.current?.abort();
    const request=new AbortController();previewRequest.current=request;
    setYenLoading(true);
    setYenError('');
    try {
      const csrfRes = await fetch('/api/auth/csrf',{signal:request.signal});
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
      setYenVerifiedSetup?.(data.verificationMode==='verified_setup');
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
  }, [t,setYenVerifiedSetup]);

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
    setYenError('');
    const controller = new AbortController();
    enrollment.current = controller;
    try {
      await runNamesEnrollment('install_register', { signal: controller.signal, accept: acceptRegistrationProof });
      if (controller.signal.aborted) return;
      setYenRegistered(true);
      await fetchPreviews();
    } catch (error) {
      setYenError(error instanceof Error ? error.message : translateInterface("m2793272b8f41"));
    } finally {
      enrollment.current = null;
      setYenLoading(false);
    }
  }, [fetchPreviews, yenReadiness, translateInterface]);

  useEffect(() => {
    let active = true;
    fetch('/api/tls/youeye-names/readiness', { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as NamesReadinessView;
        if (!active) return;
        setYenReadiness(body);
      })
      .catch(() => {
        if (active) setYenReadiness({ reachable: false, error: interfaceTranslationRef.current("m8ef6e612a6a6") });
      });
    return () => { active = false; };
  }, [interfaceTranslationRef]);

  useEffect(() => {
    let active = true;
    fetch('/api/tls/youeye-names/disclosure', { cache: 'no-store' })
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
        if (active) setYenError(error instanceof Error ? error.message : interfaceTranslationRef.current("mbf60fae31c6f"));
      });
    return () => { active = false; };
  }, [interfaceTranslationRef, setYenTermsVersion]);

  // Check once for a staged reuse bundle (youeye names import).
  useEffect(() => {
    let active = true;
    fetch('/api/tls/youeye-names/reuse')
      .then((r) => r.json())
      .then((d) => {
        if (!active) return;
        if (d?.lease?.name && d.lease.fqdn) {
          setLease({ name: d.lease.name, fqdn: d.lease.fqdn });
          setYenLeaseHeld?.(true);
          setYenName(d.lease.name);
          setYenFqdn(d.lease.fqdn);
          setTlsChoice('youeye-names');
        } else if (d?.reuse && d.name && d.fqdn) {
          setReusing(true);
          setYenReusing?.(true);
          setYenName(d.name);
          setYenFqdn(d.fqdn);
        }
      })
      .catch(() => {})
    return () => { active = false; };
  }, [setYenFqdn, setYenName, setYenReusing, setYenLeaseHeld, setTlsChoice]);

  // "Choose a different name": release the claimed name, then the normal preview, check and claim.
  const releaseLease = async () => {
    if (!lease) return;
    setReleasing(true);
    setReleaseError('');
    try {
      const csrfRes = await fetch('/api/auth/csrf');
      const { csrfToken } = await csrfRes.json();
      const res = await fetch('/api/tls/youeye-names/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ confirmation: lease.fqdn }),
      });
      if (!res.ok) throw new Error(t('namesLease.releaseFailed'));
      setLease(null);
      setConfirmingRelease(false);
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

  const refreshYen = () => {
    if (yenRegistered || yenReadiness?.service?.capabilities?.includes('verified-setup-v1')) void fetchPreviews();
    else void startNamesEnrollment();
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

  const canProceed = siteName.trim().length > 0 && (tlsChoice === 'youeye-names' || !reservedDomain) && (
    tlsChoice === 'youeye-names'
      ? (reusing || lease
          ? !!yenName && !!yenFqdn
          : !!currentYen && !!yenDisclosure && !!yenTermsVersion && yenCtAccepted &&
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

  const onYouEyeNames = tlsChoice === 'youeye-names';

  return (
    <div>
      <FirstRunHeader title={t('nameYourServer')} lead={t('nameYourServerDesc')} />

      <div className="first-run-body">
        {/* Server Name (display) */}
        <div className="first-run-field">
          <Label htmlFor="siteName">{t('serverName')}</Label>
          <Input
            id="siteName"
            value={siteName}
            onChange={e => setSiteName(e.target.value)}
            placeholder={translateInterface("mc2d9a82f6f18")}
            className="h-12 text-base"
            disabled={acmeInProgress}
          />
        </div>

        {/* ── PRIMARY: YouEye Names address ── */}
        {onYouEyeNames && (
          <section className="space-y-3" aria-labelledby="setup-address-label">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="setup-address-label" className="first-run-section-title">{reusing ? t('yenReuseLabel') : t('yenLabel')}</h2>
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {reusing ? t('yenReuseBadge') : t('recommended')}
              </span>
            </div>

            {yenReadiness && (
              <div className="first-run-note bg-card">
                <span className="first-run-dot mt-[7px]" data-tone={
                  !yenReadiness.reachable || !yenReadiness.readiness?.installation.canProceedNow
                    ? 'danger'
                    : yenReadiness.readiness.installation.state === 'degraded'
                      ? 'warning'
                      : 'success'
                } />
                <div className="min-w-0">
                  <p className="font-medium text-foreground">
                    {!yenReadiness.reachable
                      ? translateInterface("m67916ee7e215")
                      : yenReadiness.readiness?.installation.state === 'degraded'
                        ? translateInterface("m9505d66b47f9")
                        : yenReadiness.readiness?.installation.canProceedNow
                          ? translateInterface("m27bb77134d1e", { value0: String(yenReadiness.service?.managedZone || translateInterface("me4f24f46b4a2")) })
                          : translateInterface("m0090720dbeea")}
                  </p>
                  {yenReadiness.readiness?.installation.state === 'degraded' && (
                    <p className="mt-0.5 text-sm text-muted-foreground">{translateInterface("mb85a195f16f0")}</p>
                  )}
                  {!yenReadiness.reachable && <p className="mt-0.5 text-sm text-muted-foreground">{translateInterface("mafc99049b84a")}</p>}
                </div>
              </div>
            )}

            {lease ? (
              <div className="first-run-box space-y-3 p-4">
                <p className="text-sm font-medium">{t('namesLease.title')}</p>
                <div className="flex min-w-0 items-center gap-3">
                  <ShieldCheck aria-hidden="true" className="h-5 w-5 shrink-0 text-primary" />
                  <p className="min-w-0 truncate font-mono text-base font-medium" title={lease.fqdn}>{lease.fqdn}</p>
                </div>
                {confirmingRelease ? (
                  <div className="space-y-3">
                    <p className="text-sm">{t('namesLease.changeConfirm', { fqdn: lease.fqdn })}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" variant="destructive" onClick={() => void releaseLease()} disabled={releasing} className="gap-2">
                        {releasing && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
                        {t('namesLease.changeConfirmButton')}
                      </Button>
                      <Button type="button" variant="outline" onClick={() => setConfirmingRelease(false)} disabled={releasing}>{t('namesLease.cancel')}</Button>
                    </div>
                  </div>
                ) : (
                  <Button type="button" variant="outline" onClick={() => setConfirmingRelease(true)} className="gap-2">
                    <RotateCcw className="h-4 w-4" /> {t('namesLease.change')}
                  </Button>
                )}
                {releaseError && <p role="alert" className="text-sm text-destructive">{releaseError}</p>}
              </div>
            ) : (
            <div className="space-y-3">
              {reusing ? (
                <div className="first-run-box flex min-w-0 items-center gap-3 p-4">
                  <ShieldCheck aria-hidden="true" className="h-5 w-5 shrink-0 text-primary" />
                  <p className="min-w-0 truncate font-mono text-base font-medium" title={yenFqdn}>
                    {yenFqdn}
                  </p>
                </div>
              ) : yenError ? (
                <p role="alert" className="first-run-note" data-tone="warning">{yenError}</p>
              ) : yenOptions.length > 0 ? (
                <div className="space-y-2" role="radiogroup" aria-label={translateInterface("m345621b4e8cf")}>
                  {yenOptions.map((option, index) => (
                    <button
                      key={option.fqdn}
                      type="button"
                      role="radio"
                      aria-checked={yenIndex === index}
                      onClick={() => setYenIndex(index)}
                      className="first-run-choice items-center"
                    >
                      <span aria-hidden="true" className="first-run-radio mt-0" />
                      <span className="min-w-0 truncate font-mono text-[15px] font-medium" title={option.fqdn}>{option.fqdn}</span>
                    </button>
                  ))}
                  <Button type="button" variant="ghost" onClick={refreshYen} disabled={yenLoading} className="w-full gap-2">
                    <RefreshCw className={`h-4 w-4 ${yenLoading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
                    {translateInterface("m33007e7f96ca")}</Button>
                </div>
              ) : yenLoading ? (
                <p role="status" className="first-run-status">
                  <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" /> {translateInterface("m3d4413724801")}</p>
              ) : (
                <Button
                  type="button"
                  onClick={() => void startNamesEnrollment()}
                  disabled={!yenReadiness?.reachable || yenReadiness.readiness?.installation.canProceedNow === false}
                  className="h-11 w-full gap-2"
                >
                  <ShieldCheck className="h-4 w-4" /> {translateInterface("m22ad1156ddcb")}</Button>
              )}
              {reusing && (
                <p className="first-run-hint flex items-start gap-2">
                  <Sparkles aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                  <span>{t('yenReuseNote')}</span>
                </p>
              )}
            </div>
            )}

            {!reusing && !lease && yenDisclosure && (
              <div className="first-run-box px-4 py-1">
                <label className="first-run-check-row text-sm">
                  <input
                    type="checkbox"
                    checked={yenCtAccepted}
                    onChange={(event) => setYenCtAccepted(event.target.checked)}
                  />
                  <span>
                    {translateInterface("m657ed05019d5")}</span>
                </label>
                <details className="first-run-disclosure border-t text-sm">
                  <summary>{translateInterface("ma1a86d8e3724")}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
                  <div className="space-y-2 pb-3 leading-relaxed text-muted-foreground">
                    <p>{yenDisclosure.terms.summary}</p>
                    <p>{translateInterface("mca7e3ae1575c", {hours: yenDisclosure.privacy.rotatingAbuseIdentifiers.individualIpHours, days: yenDisclosure.privacy.rotatingAbuseIdentifiers.subnetDays})}</p>
                    <p>{translateInterface("m65659145569b")}{yenDisclosure.privacy.version} {translateInterface("m1b9324bf2f40")}{yenDisclosure.terms.version}</p>
                    {yenDisclosure.service?.privacyPolicyUrl && (
                      <p><a className="first-run-link" href={yenDisclosure.service.privacyPolicyUrl} target="_blank" rel="noreferrer">{translateInterface("mbc0e3417655a")}</a></p>
                    )}
                  </div>
                </details>
              </div>
            )}

            {/* Secondary options (hidden when reusing or a name is held) */}
            {!reusing && !lease && (
              // Folded away while the recommended address works; open when YouEye Names can't be reached.
              <details className="first-run-disclosure" open={yenReadiness ? !yenReadiness.reachable : undefined}>
                <summary>{t('yenOtherOptions')}<ChevronDown aria-hidden="true" className="text-muted-foreground" /></summary>
                <ul className="first-run-group mb-2">
                  <li><SecondaryOption icon={Cloud} label={t('tlsOwnDomain')} tone="sky" onClick={() => selectOwn('byo-provider')} /></li>
                  <li><SecondaryOption icon={ShieldAlert} label={t('tlsSelfSigned')} tone="amber" onClick={() => selectOwn('selfsigned')} /></li>
                  <li><SecondaryOption icon={Upload} label={t('tlsUploadOwn')} tone="violet" onClick={() => selectOwn('upload')} /></li>
                </ul>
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

        {/* Advanced Settings */}
        {!acmeInProgress && !acmeCertIssued && (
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
        )}
      </div>

      {/* Next button */}
      {acmePhase !== 'records' && acmePhase !== 'verifying' && (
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
                : onYouEyeNames && lease
                  ? t('namesLease.continue', { fqdn: lease.fqdn })
                  : t('continue')}
            {!acmeLoading && (tlsChoice !== 'letsencrypt' || acmeCertIssued) && <ArrowRight className="h-4 w-4" />}
          </Button>
        </FirstRunActions>
      )}
    </div>
  );
}

function SecondaryOption({ icon: Icon, label, onClick, tone }: { icon: typeof Lock; label: string; onClick: () => void; tone: 'sky' | 'amber' | 'violet' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="first-run-row text-[15px]"
    >
      <span className="first-run-row-icon h-8 w-8" data-tone={tone}><Icon aria-hidden="true" className="h-4 w-4" /></span>
      <span className="min-w-0 flex-1">{label}</span>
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
      <span className="first-run-row-icon h-9 w-9">
        <Icon aria-hidden="true" className={`h-4 w-4 ${active ? 'text-primary' : 'text-muted-foreground'}`} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{title}</span>
        <span className="mt-0.5 block text-sm text-muted-foreground">{desc}</span>
        {note && <span className="mt-1 block text-sm text-amber-700 dark:text-amber-300">{note}</span>}
      </span>
    </button>
  );
}
