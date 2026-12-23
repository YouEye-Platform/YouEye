'use client';
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { useState, useEffect, useRef, type ReactNode } from 'react';
import {
  ExternalLink, Download, Copy, Check, ChevronDown, ShieldCheck,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { FirstRunActions, FirstRunHeader } from '@/components/first-run/first-run';
import type { TlsChoice } from '@/components/setup/SetupServerName';
import { copyText } from '@/lib/copy-text';
import DnsCheckNotice from '@/components/setup/DnsCheckNotice';
import { dnsCheckNoticeKind, type DnsCheckSummary } from '@/lib/setup/dns-check';

// ─── Types ───────────────────────────────────────────────────

interface Props {
  domain: string;
  siteName: string;
  standalone?: boolean;
  /** TLS choice from step 0 — determines whether cert install section shows */
  tlsChoice?: TlsChoice;
  onContinue?: () => void;
  continuing?: boolean;
  continueError?: string | null;
  /** Shown first in the body: on /setup-complete, what installs next (SetupInstallNext). */
  notice?: ReactNode;
}

type Platform = 'windows' | 'macos' | 'linux' | 'ios' | 'android';

// ─── Platform detection ──────────────────────────────────────

function detectPlatform(): Platform {
  if (typeof navigator === 'undefined') return 'windows';
  const ua = navigator.userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  if (/mac/.test(ua)) return 'macos';
  if (/linux/.test(ua)) return 'linux';
  return 'windows';
}

// ─── Connectivity hook (iframe + postMessage) ───────────────

function useConnectivityCheck(domain: string) {
  const [reachable, setReachable] = useState(false);
  const [checking, setChecking] = useState(true);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    if (!domain || reachable) return;

    let active = true;

    const onMessage = (event: MessageEvent) => {
      const expectedOrigin = `https://${domain}`;
      if (event.data?.type === 'ye-dns-ok' && active &&
          event.origin === expectedOrigin && event.source === iframeRef.current?.contentWindow) {
        setReachable(true);
        setChecking(false);
      }
    };
    window.addEventListener('message', onMessage);

    const probe = () => {
      if (iframeRef.current?.parentNode) {
        iframeRef.current.parentNode.removeChild(iframeRef.current);
      }
      const iframe = document.createElement('iframe');
      iframe.style.cssText =
        'position:absolute;width:0;height:0;border:0;opacity:0;pointer-events:none';
      iframe.src = `https://${domain}/api/ping?verify=1&_t=${Date.now()}`;
      document.body.appendChild(iframe);
      iframeRef.current = iframe;
    };

    probe();
    const firstTimer = setTimeout(() => {
      if (active) setChecking(false);
    }, 3000);

    const interval = setInterval(probe, 5000);

    return () => {
      active = false;
      window.removeEventListener('message', onMessage);
      clearInterval(interval);
      clearTimeout(firstTimer);
      if (iframeRef.current?.parentNode) {
        iframeRef.current.parentNode.removeChild(iframeRef.current);
      }
    };
  }, [domain, reachable]);

  return { reachable, checking };
}

// ─── The home network's DNS (asked by the box) ──────────────

/**
 * Once the browser's probe has failed, asks the box whether the home network's DNS answers the name (the probe
 * cannot tell a router that drops private answers from other failures), then again every 30 s while it fails.
 */
function useHomeDnsCheck(enabled: boolean) {
  const [summary, setSummary] = useState<DnsCheckSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [round, setRound] = useState(0);
  const fresh = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const load = () => {
      setLoading(true);
      const query = fresh.current ? '?fresh=1' : '';
      fresh.current = false;
      fetch(`/api/setup/home-dns${query}`, { cache: 'no-store' })
        .then(response => (response.ok ? response.json() : null))
        .then((body: { dnsCheck?: DnsCheckSummary | null } | null) => { if (active) setSummary(body?.dnsCheck ?? null); })
        .catch(() => undefined)
        .finally(() => { if (active) setLoading(false); });
    };
    load();
    const interval = setInterval(load, 30_000);
    return () => { active = false; clearInterval(interval); };
  }, [enabled, round]);

  const checkAgain = () => { fresh.current = true; setRound(value => value + 1); };
  return { summary, loading, checkAgain };
}

// ─── Status indicator ────────────────────────────────────────

function StatusIndicator({ reachable, checking, domain, t }: {
  reachable: boolean;
  checking: boolean;
  domain: string;
  t: ReturnType<typeof useTranslations>;
}) {
  return (
    <div className="first-run-box flex items-start gap-3 p-4" role="status" aria-live="polite">
      <span
        aria-hidden="true"
        className={`first-run-dot mt-1.5 ${checking && !reachable ? 'animate-pulse motion-reduce:animate-none' : ''}`}
        data-tone={reachable ? 'success' : checking ? undefined : 'warning'}
      />
      <div className="min-w-0">
        <p className="text-sm font-medium">{t('statusConnection')}</p>
        <p className="break-words text-sm text-muted-foreground">
          {checking && !reachable
            ? t('statusChecking')
            : reachable
              ? t('statusReachable', { domain })
              : t('statusNotReachable', { domain })}
        </p>
      </div>
    </div>
  );
}

// ─── DNS step ────────────────────────────────────────────────

function DnsStep({ serverIp, platform, t, copyLabel }: {
  serverIp: string;
  platform: Platform;
  t: ReturnType<typeof useTranslations>;
  copyLabel: string;
}) {
  const [activeTab, setActiveTab] = useState<Platform>(platform);
  const [copied, setCopied] = useState(false);

  const tabs: { key: Platform; label: string }[] = [
    { key: 'windows', label: 'Windows' },
    { key: 'macos', label: 'macOS' },
    { key: 'linux', label: 'Linux' },
    { key: 'ios', label: 'iOS' },
    { key: 'android', label: 'Android' },
  ];

  const commands: Record<Platform, { steps: string; note?: string }> = {
    windows: {
      steps: `netsh interface ip set dns "Wi-Fi" static ${serverIp}\nipconfig /flushdns`,
      note: t('dnsNoteWindows'),
    },
    macos: {
      steps: `sudo networksetup -setdnsservers Wi-Fi ${serverIp}`,
      note: t('dnsNoteMacos'),
    },
    linux: {
      steps: `sudo resolvectl dns $(ip route show default | awk '{print $5}') ${serverIp}`,
    },
    ios: {
      steps: '',
      note: t('dnsInstructions_ios', { ip: serverIp }),
    },
    android: {
      steps: '',
      note: t('dnsInstructions_android', { ip: serverIp }),
    },
  };

  const current = commands[activeTab];

  const handleCopy = async () => {
    if (!current.steps) return;
    if (!(await copyText(current.steps))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <section className="first-run-box space-y-4 p-4 sm:p-5" aria-labelledby="setup-dns-step">
      <div className="space-y-1">
        <h2 id="setup-dns-step" className="first-run-section-title">{t('step1Title')}</h2>
        <p className="first-run-hint">{t('step1Desc', { ip: serverIp })}</p>
      </div>

      {/* Platform choice: every name shown, the chosen one pressed */}
      <div className="flex flex-wrap gap-1 rounded-lg border bg-muted p-1">
        {tabs.map(tab => (
          <button
            key={tab.key}
            type="button"
            aria-pressed={activeTab === tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={`min-h-11 min-w-[56px] flex-1 rounded-md px-2 text-[13px] font-medium transition-colors ${
              activeTab === tab.key
                ? 'border border-border bg-card text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Terminal commands or instructions */}
      {current.steps ? (
        <div className="first-run-code">
          <pre className="font-mono">{current.steps}</pre>
          <button type="button" onClick={handleCopy} aria-label={copyLabel}>
            {copied ? <Check aria-hidden="true" className="h-4 w-4" /> : <Copy aria-hidden="true" className="h-4 w-4" />}
          </button>
        </div>
      ) : null}

      {current.note && (
        <p className="first-run-note">{current.note}</p>
      )}

      {/* Alternative: router DNS */}
      <p className="first-run-hint border-t pt-4">
        {t('step1Alt', { ip: serverIp })}
      </p>
    </section>
  );
}

// ─── Certificate step (self-signed) ─────────────────────────

function CertStep({ serverIp, platform, t, copyLabel }: {
  serverIp: string;
  platform: Platform;
  t: ReturnType<typeof useTranslations>;
  copyLabel: string;
}) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [copied, setCopied] = useState(false);

  const certCommands: Record<'windows' | 'macos' | 'linux', string> = {
    windows: `curl.exe -k -o youeye-ca.crt https://${serverIp}/api/setup/ca-cert\ncertutil -addstore -f "ROOT" youeye-ca.crt`,
    macos: `curl -k -o youeye-ca.crt https://${serverIp}/api/setup/ca-cert\nsudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain youeye-ca.crt`,
    linux: `curl -k -o youeye-ca.crt https://${serverIp}/api/setup/ca-cert\nsudo cp youeye-ca.crt /usr/local/share/ca-certificates/\nsudo update-ca-certificates`,
  };

  const handleCopy = async (text: string) => {
    if (!(await copyText(text))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const isApple = platform === 'ios' || platform === 'macos';
  const profilePlatform = platform === 'ios' || platform === 'macos' ? platform : null;
  const certPlatform = platform === 'windows' || platform === 'android' ? platform : null;

  const downloadClass = 'inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90';

  return (
    <section className="first-run-box space-y-4 p-4 sm:p-5" aria-labelledby="setup-cert-step">
      <div className="space-y-1">
        <h2 id="setup-cert-step" className="first-run-section-title">{t('step2Title')}</h2>
        <p className="first-run-hint">{t('step2Desc')}</p>
      </div>

      {isApple && (
        <a href={`/api/setup/profile?platform=${profilePlatform}`} download className={downloadClass}>
          <Download aria-hidden="true" className="h-4 w-4" />
          {t('downloadProfile')}
        </a>
      )}

      {certPlatform && (
        <a href={`/api/setup/profile?platform=${certPlatform}`} download className={downloadClass}>
          <Download aria-hidden="true" className="h-4 w-4" />
          {t('downloadCertFile')}
        </a>
      )}

      {platform === 'linux' && (
        <a
          href="/api/setup/ca-cert"
          download="youeye-ca.crt"
          className="inline-flex min-h-11 items-center gap-2 rounded-lg border bg-card px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted"
        >
          <Download aria-hidden="true" className="h-4 w-4" />
          {t('downloadCert')}
        </a>
      )}

      {platform === 'ios' && (
        <p className="first-run-note" data-tone="warning">{t('iosExtraStep')}</p>
      )}

      {(platform === 'windows' || platform === 'macos' || platform === 'linux') && (
        <div className="border-t pt-2">
          <button
            type="button"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="first-run-link text-sm text-muted-foreground hover:text-foreground"
          >
            <ChevronDown aria-hidden="true" className={`h-4 w-4 transition-transform motion-reduce:transition-none ${showAdvanced ? 'rotate-180' : ''}`} />
            {t('advancedTerminal')}
          </button>

          {showAdvanced && (
            <div className="first-run-code mt-2">
              <pre className="font-mono">{certCommands[platform as 'windows' | 'macos' | 'linux']}</pre>
              <button
                type="button"
                onClick={() => handleCopy(certCommands[platform as 'windows' | 'macos' | 'linux'])}
                aria-label={copyLabel}
              >
                {copied ? <Check aria-hidden="true" className="h-4 w-4" /> : <Copy aria-hidden="true" className="h-4 w-4" />}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The box's LAN address for the DNS and certificate steps: the page's own host when it is an IP, else (on
 * `youeye.local`) the address the box reports.
 */
function useServerIp(): string {
  const [ip, setIp] = useState('your-server-ip');
  useEffect(() => {
    const hostname = window.location.hostname;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
      setIp(hostname);
      return;
    }
    let active = true;
    fetch('/api/setup/server-address', { cache: 'no-store' })
      .then(response => (response.ok ? response.json() : null))
      .then((body: { ip?: string | null } | null) => { if (active) setIp(body?.ip || hostname); })
      .catch(() => { if (active) setIp(hostname); });
    return () => { active = false; };
  }, []);
  return ip;
}

// ─── Main component ──────────────────────────────────────────

export default function SetupDnsExplainer({
  domain,
  siteName,
  standalone = false,
  tlsChoice,
  onContinue,
  continuing = false,
  continueError = null,
  notice,
}: Props) {
  const translateInterface = useInterfaceTranslations("interface");

  const t = useTranslations('setup');
  const [platform, setPlatform] = useState<Platform>('windows');
  const { reachable, checking } = useConnectivityCheck(domain);

  const effectivePath = tlsChoice ?? 'selfsigned';
  const showCertInstall = effectivePath === 'selfsigned';
  // YouEye Names manages public DNS + a real cert — the user configures nothing.
  const isYouEyeNames = effectivePath === 'youeye-names';

  useEffect(() => {
    setPlatform(detectPlatform());
  }, []);

  const serverIp = useServerIp();
  const homeDns = useHomeDnsCheck(!reachable && !checking);
  const homeDnsShown = dnsCheckNoticeKind(homeDns.summary, { allResults: isYouEyeNames }) !== null;
  const copyLabel = useTranslations('firstRun')('copyCommands');

  const goToLabel = t('goTo', { name: siteName });

  return (
    <div>
      <FirstRunHeader
        title={reachable ? t('allSet') : standalone ? t('accessYourServer') : t('almostThere')}
        lead={reachable
          ? t('allSetDesc')
          : isYouEyeNames
            ? t('yenReadyDesc', { domain })
            : t('configureDnsDesc', { domain })}
      />

      <div className="first-run-body">
        {notice}
        {/* Connection status */}
        <StatusIndicator reachable={reachable} checking={checking} domain={domain} t={t} />

        {/* What the box found when it asked the home network's DNS: a router that drops the private answer, a wrong
            address, and for YouEye Names also "not there yet" or "the network finds it, this device does not". */}
        {!reachable && !checking && (homeDnsShown || (homeDns.loading && !homeDns.summary)) && (
          <DnsCheckNotice
            summary={homeDns.summary}
            serverIp={serverIp}
            allResults={isYouEyeNames}
            browserUnreachable
            checking={homeDns.loading}
            onCheckAgain={homeDns.checkAgain}
          />
        )}

        {/* DNS setup instructions — not shown for YouEye Names (broker handles DNS) */}
        {!reachable && !isYouEyeNames && (
          <DnsStep serverIp={serverIp} platform={platform} t={t} copyLabel={copyLabel} />
        )}

        {/* YouEye Names: the address resolves by itself; the rebinding caveat until the box's own check says more */}
        {!reachable && isYouEyeNames && !homeDnsShown && (
          <p className="first-run-note">
            <ShieldCheck aria-hidden="true" className="text-primary" />
            <span>{t('yenRebindNote')}</span>
          </p>
        )}

        {/* Self-signed cert install (only for self-signed path) */}
        {showCertInstall && !reachable && (
          <CertStep serverIp={serverIp} platform={platform} t={t} copyLabel={copyLabel} />
        )}

        {/* LE/upload: no cert install needed */}
        {!showCertInstall && reachable && (
          <div className="first-run-note" data-tone="success">
            <ShieldCheck aria-hidden="true" />
            <div>
              <p className="font-medium">{t('acmeNoCertInstall')}</p>
              <p className="mt-1">{t('acmeNoCertInstallDesc')}</p>
            </div>
          </div>
        )}
      </div>

      {/* Go to server: the primary action once the address answers */}
      <FirstRunActions>
        {continueError && <p role="alert" className="first-run-error first-run-note" data-tone="danger">{continueError}</p>}
        {onContinue ? (
          <Button
            type="button"
            variant={reachable ? 'default' : 'outline'}
            onClick={onContinue}
            disabled={continuing}
            className="first-run-primary gap-2"
          >
            {continuing ? translateInterface("mafc99407f777") : goToLabel}
            <ExternalLink aria-hidden="true" className="h-4 w-4" />
          </Button>
        ) : (
          <Button asChild variant={reachable ? 'default' : 'outline'} className="first-run-primary gap-2">
            <a href={`https://${domain}`}>
              {goToLabel}
              <ExternalLink aria-hidden="true" className="h-4 w-4" />
            </a>
          </Button>
        )}
      </FirstRunActions>
    </div>
  );
}
