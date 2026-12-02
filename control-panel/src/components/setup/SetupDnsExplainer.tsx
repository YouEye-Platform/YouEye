'use client';
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { useState, useEffect, useRef } from 'react';
import {
   ExternalLink, Download, Monitor, Apple, Terminal,
  Copy, Check, ChevronDown, Smartphone, ShieldCheck,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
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
    <div className="rounded-xl border bg-card p-5 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="flex items-start gap-3">
        <div className={`mt-0.5 h-5 w-5 rounded-full flex-shrink-0 transition-colors duration-500 ${
          reachable ? 'bg-green-500' : 'bg-gray-300 animate-pulse'
        }`} />
        <div>
          <p className="font-medium text-sm">{t('statusConnection')}</p>
          <p className="text-xs text-muted-foreground">
            {checking && !reachable
              ? t('statusChecking')
              : reachable
                ? t('statusReachable', { domain })
                : t('statusNotReachable', { domain })}
          </p>
        </div>
      </div>
    </div>
  );
}

// ─── DNS step ────────────────────────────────────────────────

function DnsStep({ serverIp, platform, t }: {
  serverIp: string;
  platform: Platform;
  t: ReturnType<typeof useTranslations>;
}) {
  const [activeTab, setActiveTab] = useState<Platform>(platform);
  const [copied, setCopied] = useState(false);

  const tabs: { key: Platform; label: string; icon: React.ReactNode }[] = [
    { key: 'windows', label: 'Windows', icon: <Monitor className="h-3.5 w-3.5" /> },
    { key: 'macos', label: 'macOS', icon: <Apple className="h-3.5 w-3.5" /> },
    { key: 'linux', label: 'Linux', icon: <Terminal className="h-3.5 w-3.5" /> },
    { key: 'ios', label: 'iOS', icon: <Smartphone className="h-3.5 w-3.5" /> },
    { key: 'android', label: 'Android', icon: <Smartphone className="h-3.5 w-3.5" /> },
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
    <div className="rounded-xl border bg-card p-5 space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-500 delay-75">
      <h3 className="font-semibold text-sm">{t('step1Title')}</h3>
      <p className="text-sm text-muted-foreground">{t('step1Desc', { ip: serverIp })}</p>

      {/* Platform tabs */}
      <div className="flex gap-1 rounded-lg border p-1 bg-muted/50 flex-wrap">
        {tabs.map(tab => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={`flex items-center gap-1 flex-1 min-w-[60px] justify-center rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
              activeTab === tab.key
                ? 'bg-background shadow-sm text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.icon}
            <span className="hidden sm:inline">{tab.label}</span>
          </button>
        ))}
      </div>

      {/* Terminal commands or instructions */}
      {current.steps ? (
        <div className="relative">
          <pre className="rounded-lg bg-gray-950 text-gray-200 p-4 pr-12 text-xs leading-relaxed overflow-x-auto">
            {current.steps}
          </pre>
          <button
            onClick={handleCopy}
            className="absolute top-2 right-2 p-1.5 rounded-md bg-white/10 hover:bg-white/20 transition-colors"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-green-400" /> : <Copy className="h-3.5 w-3.5 text-gray-400" />}
          </button>
        </div>
      ) : null}

      {current.note && (
        <p className="text-xs text-muted-foreground bg-muted/50 rounded-lg p-3">{current.note}</p>
      )}

      {/* Alternative: router DNS */}
      <div className="border-t pt-4">
        <p className="text-xs text-muted-foreground">
          {t('step1Alt', { ip: serverIp })}
        </p>
      </div>
    </div>
  );
}

// ─── Certificate step (self-signed) ─────────────────────────

function CertStep({ serverIp, platform, t }: {
  serverIp: string;
  platform: Platform;
  t: ReturnType<typeof useTranslations>;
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

  return (
    <div className="rounded-xl border bg-card p-5 space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-500 delay-150">
      <h3 className="font-semibold text-sm">{t('step2Title')}</h3>
      <p className="text-sm text-muted-foreground">{t('step2Desc')}</p>

      {isApple && (
        <a
          href={`/api/setup/profile?platform=${profilePlatform}`}
          download
          className="inline-flex items-center gap-2 rounded-lg bg-primary text-white px-5 py-2.5 text-sm font-medium hover:bg-primary/90 transition-colors"
        >
          <Download className="h-4 w-4" />
          {t('downloadProfile')}
        </a>
      )}

      {certPlatform && (
        <a
          href={`/api/setup/profile?platform=${certPlatform}`}
          download
          className="inline-flex items-center gap-2 rounded-lg bg-primary text-white px-5 py-2.5 text-sm font-medium hover:bg-primary/90 transition-colors"
        >
          <Download className="h-4 w-4" />
          {t('downloadCertFile')}
        </a>
      )}

      {platform === 'linux' && (
        <a
          href="/api/setup/ca-cert"
          download="youeye-ca.crt"
          className="inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors"
        >
          <Download className="h-4 w-4" />
          {t('downloadCert')}
        </a>
      )}

      {platform === 'ios' && (
        <p className="text-xs text-amber-700 bg-amber-50 rounded-lg p-3 dark:bg-amber-950/30 dark:text-amber-200">
          {t('iosExtraStep')}
        </p>
      )}

      {(platform === 'windows' || platform === 'macos' || platform === 'linux') && (
        <div className="border-t pt-3">
          <button
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} />
            {t('advancedTerminal')}
          </button>

          {showAdvanced && (
            <div className="mt-3 relative">
              <pre className="rounded-lg bg-gray-950 text-gray-200 p-4 pr-12 text-xs leading-relaxed overflow-x-auto">
                {certCommands[platform as 'windows' | 'macos' | 'linux']}
              </pre>
              <button
                onClick={() => handleCopy(certCommands[platform as 'windows' | 'macos' | 'linux'])}
                className="absolute top-2 right-2 p-1.5 rounded-md bg-white/10 hover:bg-white/20 transition-colors"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-green-400" /> : <Copy className="h-3.5 w-3.5 text-gray-400" />}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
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

  return (
    <div className={`w-full ${standalone ? 'max-w-xl' : 'max-w-lg'} mx-auto space-y-5`}>
      {/* Header */}
      <div className="text-center animate-in fade-in slide-in-from-bottom-4 duration-500">
        <h1 className="text-2xl font-bold mb-2">
          {reachable ? t('allSet') : standalone ? t('accessYourServer') : t('almostThere')}
        </h1>
        <p className="text-muted-foreground text-sm">
          {reachable
            ? t('allSetDesc')
            : isYouEyeNames
              ? t('yenReadyDesc', { domain })
              : t('configureDnsDesc', { domain })}
        </p>
      </div>

      {/* Connection status */}
      <StatusIndicator reachable={reachable} checking={checking} domain={domain} t={t} />

      {/* What the box found when it asked the home network's DNS: a router that drops the private answer, a wrong
          address, and for YouEye Names also "not there yet" or "the network finds it, this device does not". */}
      {!reachable && !checking && (homeDnsShown || (homeDns.loading && !homeDns.summary)) && (
        <div className="animate-in fade-in slide-in-from-bottom-4 duration-500 delay-75">
          <DnsCheckNotice
            summary={homeDns.summary}
            serverIp={serverIp}
            allResults={isYouEyeNames}
            browserUnreachable
            checking={homeDns.loading}
            onCheckAgain={homeDns.checkAgain}
          />
        </div>
      )}

      {/* DNS setup instructions — not shown for YouEye Names (broker handles DNS) */}
      {!reachable && !isYouEyeNames && (
        <DnsStep serverIp={serverIp} platform={platform} t={t} />
      )}

      {/* YouEye Names: the address resolves by itself; the rebinding caveat until the box's own check says more */}
      {!reachable && isYouEyeNames && !homeDnsShown && (
        <div className="rounded-xl border bg-card p-5 flex items-start gap-3 animate-in fade-in slide-in-from-bottom-4 duration-500 delay-75">
          <ShieldCheck className="h-5 w-5 text-primary mt-0.5 shrink-0" />
          <p className="text-xs text-muted-foreground">{t('yenRebindNote')}</p>
        </div>
      )}

      {/* Self-signed cert install (only for self-signed path) */}
      {showCertInstall && !reachable && (
        <CertStep serverIp={serverIp} platform={platform} t={t} />
      )}

      {/* LE/upload: no cert install needed */}
      {!showCertInstall && reachable && (
        <div className="rounded-xl border bg-green-50 border-green-200 dark:bg-green-950/30 dark:border-green-800 p-5 space-y-2 animate-in fade-in slide-in-from-bottom-4 duration-500">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-green-600" />
            <p className="font-medium text-sm text-green-800 dark:text-green-300">{t('acmeNoCertInstall')}</p>
          </div>
          <p className="text-xs text-green-700 dark:text-green-400">{t('acmeNoCertInstallDesc')}</p>
        </div>
      )}

      {/* Go to server */}
      <div className="animate-in fade-in slide-in-from-bottom-4 duration-500 delay-200">
        {onContinue ? (
          <button
            type="button"
            onClick={onContinue}
            disabled={continuing}
            className={`inline-flex w-full items-center justify-center gap-2 rounded-lg px-6 py-3 text-sm font-medium transition-all disabled:opacity-60 ${
              reachable
                ? 'bg-primary text-white hover:bg-primary/90 shadow-lg shadow-primary/25'
                : 'bg-muted text-muted-foreground hover:bg-muted/80'
            }`}
          >
            {continuing ? translateInterface("mafc99407f777") : t('goTo', { name: siteName })}
            <ExternalLink className="h-4 w-4" />
          </button>
        ) : (
          <a
            href={`https://${domain}`}
            className={`inline-flex w-full items-center justify-center gap-2 rounded-lg px-6 py-3 text-sm font-medium transition-all ${
              reachable
                ? 'bg-primary text-white hover:bg-primary/90 shadow-lg shadow-primary/25'
                : 'bg-muted text-muted-foreground hover:bg-muted/80'
            }`}
          >
            {t('goTo', { name: siteName })}
            <ExternalLink className="h-4 w-4" />
          </a>
        )}
        {continueError && <p className="mt-2 text-center text-xs text-destructive">{continueError}</p>}
      </div>
    </div>
  );
}
